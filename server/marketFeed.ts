import { EventEmitter } from 'events';
import { WebSocket } from 'ws';
import {
  OANDA_INSTRUMENT_MAP,
  oandaClient,
  type OandaStreamPriceEvent,
} from './oandaClient.ts';
import type {
  BinanceCircuitBreakerStatus,
  CandleBar,
  CandleReconciliationResult,
  FeedStatus,
  FeedTelemetry,
  FeedThresholds,
  InstrumentSpec,
  MarketTick,
  QuoteSnapshot,
  Timeframe,
  TradeSnapshot,
  UpstreamErrorCode,
  UpstreamErrorMetadata,
  UpstreamProviderId,
  VolumeSourceType,
} from '../src/types/cabnexa.ts';

export const EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS = 5_000;
export const DEFAULT_EXNESS_MAX_TICK_AGE_MS = 30_000;
export const EXNESS_REPLAY_CACHE_LIMIT = 512;

export const BINANCE_RESTRICTED_BASE_BACKOFF_MS = 15 * 60 * 1000; // 15 minutes
export const BINANCE_RESTRICTED_MAX_BACKOFF_MS = 60 * 60 * 1000; // 1 hour
export const BINANCE_RATE_LIMIT_DEFAULT_BACKOFF_MS = 60 * 1000; // 60 seconds
export const BINANCE_RATE_LIMIT_MIN_BACKOFF_MS = 5 * 1000; // 5 seconds
export const BINANCE_RATE_LIMIT_MAX_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes
export const UPSTREAM_KLINES_TIMEOUT_MS = 10_000;

export class UpstreamMarketDataError extends Error {
  public readonly code: UpstreamErrorCode;
  public readonly provider: UpstreamProviderId;
  public readonly providerLabel: string;
  public readonly symbol: string | null;
  public readonly httpStatus: number | null;
  public readonly retryable: boolean;
  public readonly circuitOpen: boolean;
  public readonly retryAfterMs: number | null;
  public readonly retryAtIso: string | null;
  public readonly remediation: string;

  constructor(params: {
    code: UpstreamErrorCode;
    provider: UpstreamProviderId;
    providerLabel: string;
    symbol: string | null;
    httpStatus: number | null;
    retryable: boolean;
    circuitOpen?: boolean;
    retryAfterMs?: number | null;
    retryAtIso?: string | null;
    message: string;
    remediation: string;
  }) {
    super(params.message);
    this.name = 'UpstreamMarketDataError';
    this.code = params.code;
    this.provider = params.provider;
    this.providerLabel = params.providerLabel;
    this.symbol = params.symbol;
    this.httpStatus = params.httpStatus;
    this.retryable = params.retryable;
    this.circuitOpen = Boolean(params.circuitOpen);
    this.retryAfterMs = params.retryAfterMs ?? null;
    this.retryAtIso = params.retryAtIso ?? null;
    this.remediation = params.remediation;
  }

  public toHttpStatus(): number {
    if (this.code === 'UPSTREAM_RESTRICTED') return 451;
    if (this.code === 'UPSTREAM_RATE_LIMITED') return 429;
    if (this.code === 'UPSTREAM_TIMEOUT') return 504;
    return 502;
  }

  public toMetadata(): UpstreamErrorMetadata {
    return {
      code: this.code,
      provider: this.provider,
      providerLabel: this.providerLabel,
      symbol: this.symbol,
      httpStatus: this.httpStatus,
      retryable: this.retryable,
      circuitOpen: this.circuitOpen,
      retryAfterMs: this.retryAfterMs,
      retryAtIso: this.retryAtIso,
      message: this.message,
      remediation: this.remediation,
    };
  }
}

export function sanitizeUpstreamErrorMessage(
  rawText: string | null | undefined,
  fallbackMessage: string
): string {
  if (!rawText || typeof rawText !== 'string') return fallbackMessage;
  const trimmed = rawText.trim();
  if (!trimmed) return fallbackMessage;

  // Never expose raw HTML error pages to clients or logs
  const looksLikeHtml =
    /^\s*(?:<!doctype\s+html|<html|<head|<body|<script|<style|<title|<div|<p|<h[1-6])/i.test(
      trimmed
    ) || /<\/(?:html|body|head|div|script)>/i.test(trimmed);
  if (looksLikeHtml) {
    return fallbackMessage;
  }

  let candidate = trimmed;
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.msg === 'string' && parsed.msg.trim()) {
        candidate = parsed.msg.trim();
      } else if (typeof parsed.message === 'string' && parsed.message.trim()) {
        candidate = parsed.message.trim();
      } else if (typeof parsed.errorMessage === 'string' && parsed.errorMessage.trim()) {
        candidate = parsed.errorMessage.trim();
      } else if (typeof parsed.error === 'string' && parsed.error.trim()) {
        candidate = parsed.error.trim();
      } else {
        return fallbackMessage;
      }
    } catch {
      return fallbackMessage;
    }
  }

  // Strip any residual tags, control characters, and credential-like fragments
  let cleaned = candidate
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/authorization\s*[:=]\s*(?:(?:bearer|basic)\s+)?[^\s,;]+/gi, 'authorization=[REDACTED]')
    .replace(/bearer\s+[a-zA-Z0-9._\-+/=]+/gi, 'Bearer [REDACTED]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|secret|password|token|signature|cookie)\s*[:=]\s*)([^\s&;,]+)/gi,
      '$1[REDACTED]'
    )
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!cleaned) return fallbackMessage;
  if (cleaned.length > 220) {
    cleaned = `${cleaned.slice(0, 217)}...`;
  }
  return cleaned;
}

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.round(asSeconds * 1000);
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.max(0, asDate - nowMs);
  }
  return null;
}

export function classifyUpstreamHttpError(params: {
  provider: UpstreamProviderId;
  providerLabel: string;
  symbol: string | null;
  httpStatus: number;
  rawBody?: string | null;
  retryAfterHeader?: string | null;
  nowMs?: number;
}): UpstreamMarketDataError {
  const { provider, providerLabel, symbol, httpStatus, rawBody, retryAfterHeader } = params;
  const nowMs = params.nowMs ?? Date.now();
  const symSuffix = symbol ? ` for ${symbol}` : '';

  if (httpStatus === 451) {
    const detail = sanitizeUpstreamErrorMessage(
      rawBody,
      'Service unavailable from a restricted location.'
    );
    return new UpstreamMarketDataError({
      code: 'UPSTREAM_RESTRICTED',
      provider,
      providerLabel,
      symbol,
      httpStatus: 451,
      retryable: false,
      circuitOpen: false,
      message: `${providerLabel} restricted historical data access (HTTP 451)${symSuffix}. ${detail}`,
      remediation:
        'Configure an authorized market-data provider (such as OANDA v20) or run from a jurisdiction permitted by the provider terms.',
    });
  }

  if (httpStatus === 429 || httpStatus === 418) {
    const parsed = parseRetryAfterMs(retryAfterHeader, nowMs);
    const retryAfterMs = Math.min(
      BINANCE_RATE_LIMIT_MAX_BACKOFF_MS,
      Math.max(
        BINANCE_RATE_LIMIT_MIN_BACKOFF_MS,
        parsed ?? BINANCE_RATE_LIMIT_DEFAULT_BACKOFF_MS
      )
    );
    const detail = sanitizeUpstreamErrorMessage(rawBody, 'Rate limit exceeded.');
    return new UpstreamMarketDataError({
      code: 'UPSTREAM_RATE_LIMITED',
      provider,
      providerLabel,
      symbol,
      httpStatus,
      retryable: true,
      circuitOpen: false,
      retryAfterMs,
      retryAtIso: new Date(nowMs + retryAfterMs).toISOString(),
      message: `${providerLabel} rate-limited historical candle requests (HTTP ${httpStatus})${symSuffix}. ${detail}`,
      remediation: `Wait until ${new Date(nowMs + retryAfterMs).toISOString()} before retrying, or configure an authorized primary feed.`,
    });
  }

  if (httpStatus >= 500 && httpStatus <= 599) {
    const detail = sanitizeUpstreamErrorMessage(rawBody, 'Temporary upstream server failure.');
    return new UpstreamMarketDataError({
      code: 'UPSTREAM_SERVER_ERROR',
      provider,
      providerLabel,
      symbol,
      httpStatus,
      retryable: true,
      circuitOpen: false,
      message: `${providerLabel} returned a server error (HTTP ${httpStatus})${symSuffix}. ${detail}`,
      remediation: 'Temporary provider error. Retry shortly or switch to an authorized data provider.',
    });
  }

  const detail = sanitizeUpstreamErrorMessage(rawBody, `HTTP ${httpStatus} response.`);
  return new UpstreamMarketDataError({
    code: 'UPSTREAM_UNAVAILABLE',
    provider,
    providerLabel,
    symbol,
    httpStatus,
    retryable: false,
    circuitOpen: false,
    message: `${providerLabel} historical data unavailable (HTTP ${httpStatus})${symSuffix}. ${detail}`,
    remediation: 'Verify instrument mapping and provider availability, or configure an authorized data provider.',
  });
}

export function classifyUpstreamException(params: {
  err: unknown;
  provider: UpstreamProviderId;
  providerLabel: string;
  symbol: string | null;
}): UpstreamMarketDataError {
  if (params.err instanceof UpstreamMarketDataError) {
    return params.err;
  }

  const errObj = params.err as { name?: string; message?: string; code?: string } | null;
  const name = errObj?.name ?? '';
  const rawMsg = errObj?.message ?? '';
  const symSuffix = params.symbol ? ` for ${params.symbol}` : '';

  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /timed?\s*out|abort/i.test(rawMsg)
  ) {
    return new UpstreamMarketDataError({
      code: 'UPSTREAM_TIMEOUT',
      provider: params.provider,
      providerLabel: params.providerLabel,
      symbol: params.symbol,
      httpStatus: 504,
      retryable: true,
      circuitOpen: false,
      message: `${params.providerLabel} historical candle request timed out${symSuffix}.`,
      remediation: 'Upstream provider did not respond in time. Retry shortly or configure an authorized data provider.',
    });
  }

  const sanitized = sanitizeUpstreamErrorMessage(
    rawMsg,
    'Unable to reach upstream market data provider.'
  );
  return new UpstreamMarketDataError({
    code: 'UPSTREAM_NETWORK_ERROR',
    provider: params.provider,
    providerLabel: params.providerLabel,
    symbol: params.symbol,
    httpStatus: null,
    retryable: true,
    circuitOpen: false,
    message: `${params.providerLabel} request failed${symSuffix}. ${sanitized}`,
    remediation: 'Check outbound network access or configure an authorized market-data provider.',
  });
}

export function getExnessMaxTickAgeMs(): number {
  const raw = Number(process.env.EXNESS_MAX_TICK_AGE_MS);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(300_000, Math.max(1_000, Math.round(raw)));
  }
  return DEFAULT_EXNESS_MAX_TICK_AGE_MS;
}

function rememberBounded(set: Set<string>, queue: string[], value: string, limit: number): void {
  if (set.has(value)) return;
  set.add(value);
  queue.push(value);
  while (queue.length > limit) {
    const oldest = queue.shift();
    if (oldest !== undefined) set.delete(oldest);
  }
}

export const TIMEFRAME_SECONDS: Record<Timeframe, number> = {
  M1: 60,
  M3: 180,
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
};

const BINANCE_INTERVAL: Record<Timeframe, string> = {
  M1: '1m',
  M3: '3m',
  M5: '5m',
  M15: '15m',
  M30: '30m',
  H1: '1h',
};

export interface SourceMapping {
  sourceSymbol: string;
  proxyDisplayLabel: string;
  sourceName: string;
  volumeBasis: string;
  decimals: number;
}

export const SOURCE_SYMBOL_MAP: Record<string, SourceMapping> = {
  'GOLD/USD': {
    sourceSymbol: 'PAXGUSDT',
    proxyDisplayLabel: 'PAXGUSDT — GOLD PROXY',
    sourceName: 'PAXGUSDT — GOLD PROXY (Binance Spot · PROXY DATA — NOT BROKER DATA)',
    volumeBasis: 'Exchange Trade Volume (PAXGUSDT — GOLD PROXY)',
    decimals: 2,
  },
  'EUR/USD': {
    sourceSymbol: 'EURUSDT',
    proxyDisplayLabel: 'EURUSDT — EUR PROXY',
    sourceName: 'EURUSDT — EUR PROXY (Binance Spot · PROXY DATA — NOT BROKER DATA)',
    volumeBasis: 'Exchange Trade Volume (EURUSDT — EUR PROXY)',
    decimals: 5,
  },
  BitcoinUSD: {
    sourceSymbol: 'BTCUSDT',
    proxyDisplayLabel: 'BTCUSDT — CRYPTO PROXY',
    sourceName: 'BTCUSDT — CRYPTO PROXY (Binance Spot · PROXY DATA — NOT BROKER DATA)',
    volumeBasis: 'Exchange Trade Volume (BTCUSDT — CRYPTO PROXY)',
    decimals: 2,
  },
  EthereumUSD: {
    sourceSymbol: 'ETHUSDT',
    proxyDisplayLabel: 'ETHUSDT — CRYPTO PROXY',
    sourceName: 'ETHUSDT — CRYPTO PROXY (Binance Spot · PROXY DATA — NOT BROKER DATA)',
    volumeBasis: 'Exchange Trade Volume (ETHUSDT — CRYPTO PROXY)',
    decimals: 2,
  },
};

export const PRICE_SEEDS: Record<string, { decimals: number }> = {
  'GOLD/USD': { decimals: 2 },
  'EUR/USD': { decimals: 5 },
  BitcoinUSD: { decimals: 2 },
  EthereumUSD: { decimals: 2 },
  TECUSD: { decimals: 1 },
};

let runtimeThresholds: FeedThresholds = {
  freshMs: Math.max(200, Number(process.env.FEED_FRESH_THRESHOLD_MS || 1000) || 1000),
  delayedMs: Math.max(500, Number(process.env.FEED_DELAYED_THRESHOLD_MS || 3000) || 3000),
  staleMs: Math.max(500, Number(process.env.FEED_DELAYED_THRESHOLD_MS || 3000) || 3000),
  disconnectMs: Math.max(3000, Number(process.env.FEED_HEARTBEAT_TIMEOUT_MS || 12000) || 12000),
};

export function setFeedThresholds(next: Partial<FeedThresholds>): FeedThresholds {
  const freshMs =
    typeof next.freshMs === 'number' && Number.isFinite(next.freshMs) && next.freshMs >= 200
      ? Math.round(next.freshMs)
      : runtimeThresholds.freshMs;
  const rawDelayed =
    typeof next.delayedMs === 'number' && Number.isFinite(next.delayedMs)
      ? Math.round(next.delayedMs)
      : runtimeThresholds.delayedMs;
  const delayedMs = Math.max(freshMs + 100, rawDelayed);
  const rawDisconnect =
    typeof next.disconnectMs === 'number' && Number.isFinite(next.disconnectMs)
      ? Math.round(next.disconnectMs)
      : runtimeThresholds.disconnectMs;
  const disconnectMs = Math.max(delayedMs + 1000, rawDisconnect);

  runtimeThresholds = {
    freshMs,
    delayedMs,
    staleMs: delayedMs,
    disconnectMs,
  };
  return { ...runtimeThresholds };
}

export function getFeedThresholds(): FeedThresholds {
  return { ...runtimeThresholds };
}

export function getFreshThresholdMs(): number {
  return runtimeThresholds.freshMs;
}

export function getDelayedThresholdMs(): number {
  return runtimeThresholds.delayedMs;
}

export function getHeartbeatTimeoutMs(): number {
  return runtimeThresholds.disconnectMs;
}

export function roundTo(val: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

export function isChecklistComplete(inst: InstrumentSpec): boolean {
  const c = inst.checklist;
  return (
    c.brokerSymbolVerified &&
    c.contractSpecsKnown &&
    c.sessionsAndSpreadsKnown &&
    c.marketDataAndVolumeIdentified &&
    c.strategyTimeframeConfigured &&
    c.historicalDataAvailable
  );
}

/**
 * Pure validation helper for incoming market events (tested in automated regression suite).
 */
export function validateIncomingMarketEvent(params: {
  expectedSymbol: string;
  incomingSymbol: string;
  eventType: MarketTick['eventType'];
  price?: number;
  bid?: number;
  ask?: number;
  tradeQty?: number;
  sourceTimestampMs: number | null;
  serverReceiptMs: number;
  lastAcceptedSourceTsMs: number | null;
  eventUniqueId?: number | null;
  lastAcceptedUniqueId?: number | null;
}): { ok: true } | { ok: false; reason: 'SYMBOL_MISMATCH' | 'INVALID_PAYLOAD' | 'DUPLICATE' | 'OUT_OF_ORDER' } {
  if (
    !params.incomingSymbol ||
    params.incomingSymbol.toUpperCase() !== params.expectedSymbol.toUpperCase()
  ) {
    return { ok: false, reason: 'SYMBOL_MISMATCH' };
  }

  if (params.eventType === 'BOOK_TICKER') {
    if (
      typeof params.bid !== 'number' ||
      typeof params.ask !== 'number' ||
      !Number.isFinite(params.bid) ||
      !Number.isFinite(params.ask) ||
      params.bid <= 0 ||
      params.ask <= 0
    ) {
      return { ok: false, reason: 'INVALID_PAYLOAD' };
    }
    if (
      typeof params.eventUniqueId === 'number' &&
      typeof params.lastAcceptedUniqueId === 'number'
    ) {
      if (params.eventUniqueId === params.lastAcceptedUniqueId) {
        return { ok: false, reason: 'DUPLICATE' };
      }
      if (params.eventUniqueId < params.lastAcceptedUniqueId) {
        return { ok: false, reason: 'OUT_OF_ORDER' };
      }
    }
    return { ok: true };
  }

  // Executed trades and broker/OANDA ticks MUST carry a valid positive sourceTimestampMs
  if (
    params.sourceTimestampMs === null ||
    !Number.isFinite(params.sourceTimestampMs) ||
    params.sourceTimestampMs <= 0 ||
    params.sourceTimestampMs > params.serverReceiptMs + 60_000
  ) {
    return { ok: false, reason: 'INVALID_PAYLOAD' };
  }

  if (params.eventType === 'TRADE') {
    if (
      typeof params.price !== 'number' ||
      !Number.isFinite(params.price) ||
      params.price <= 0 ||
      typeof params.tradeQty !== 'number' ||
      !Number.isFinite(params.tradeQty) ||
      params.tradeQty <= 0
    ) {
      return { ok: false, reason: 'INVALID_PAYLOAD' };
    }
  } else {
    if (
      typeof params.bid !== 'number' ||
      typeof params.ask !== 'number' ||
      !Number.isFinite(params.bid) ||
      !Number.isFinite(params.ask) ||
      params.bid <= 0 ||
      params.ask <= 0
    ) {
      return { ok: false, reason: 'INVALID_PAYLOAD' };
    }
  }

  if (
    typeof params.eventUniqueId === 'number' &&
    typeof params.lastAcceptedUniqueId === 'number'
  ) {
    if (params.eventUniqueId === params.lastAcceptedUniqueId) {
      return { ok: false, reason: 'DUPLICATE' };
    }
    if (params.eventUniqueId < params.lastAcceptedUniqueId) {
      return { ok: false, reason: 'OUT_OF_ORDER' };
    }
  }

  if (
    params.lastAcceptedSourceTsMs !== null &&
    params.sourceTimestampMs < params.lastAcceptedSourceTsMs
  ) {
    return { ok: false, reason: 'OUT_OF_ORDER' };
  }

  return { ok: true };
}

/**
 * Pure bar aggregation function for M1/M3/M5/M15/M30/H1 UTC candles.
 * Enforces strict separation:
 * - BOOK_TICKER never updates exchange trade volume or trade counts.
 * - TRADE updates OHLC + exchangeVolume + tradeCount.
 * - OANDA_PRICE / EXNESS_BRIDGE updates OHLC (MID) + brokerTickVolume.
 */
export function aggregateEventIntoBars(params: {
  bars: CandleBar[];
  timeframe: Timeframe;
  eventType: MarketTick['eventType'];
  providerType: MarketTick['providerType'];
  price: number;
  tradeQty: number;
  sourceTimestampMs: number | null;
  barSource: string;
  brokerTickVolume?: number | null;
  isGenuineTrade?: boolean;
}): {
  action: 'UPDATED_EXISTING' | 'OPENED_NEW' | 'IGNORED_QUOTE_ONLY' | 'REJECTED_OUT_OF_ORDER';
  finalizedBar?: CandleBar;
  activeBar?: CandleBar;
  gapDetectedIntervals: number;
} {
  const {
    bars,
    timeframe,
    eventType,
    providerType,
    price,
    tradeQty,
    sourceTimestampMs,
    barSource,
    brokerTickVolume,
    isGenuineTrade,
  } = params;

  // BOOK_TICKER updates bid/ask quotes ONLY — never exchange trade volume or trade counts
  if (eventType === 'BOOK_TICKER') {
    return { action: 'IGNORED_QUOTE_ONLY', gapDetectedIntervals: 0 };
  }

  if (sourceTimestampMs === null || !Number.isFinite(sourceTimestampMs) || sourceTimestampMs <= 0) {
    return { action: 'REJECTED_OUT_OF_ORDER', gapDetectedIntervals: 0 };
  }

  if (!Number.isFinite(price) || price <= 0) {
    return { action: 'REJECTED_OUT_OF_ORDER', gapDetectedIntervals: 0 };
  }

  const tfSec = TIMEFRAME_SECONDS[timeframe];
  const tickSec = Math.floor(sourceTimestampMs / 1000);
  const bucketTime = Math.floor(tickSec / tfSec) * tfSec;
  const startTimestampMs = bucketTime * 1000;
  const endTimestampMs = (bucketTime + tfSec) * 1000;
  const lastBar = bars[bars.length - 1];

  const isExchangeTrade = eventType === 'TRADE' && providerType === 'PUBLIC_PROXY';
  const isExness = providerType === 'EXNESS_BRIDGE' || eventType === 'EXNESS_BRIDGE';
  const hasRealExnessTrade = isExness && Boolean(isGenuineTrade) && tradeQty > 0;
  const hasReliableExnessTickVol =
    isExness &&
    typeof brokerTickVolume === 'number' &&
    Number.isFinite(brokerTickVolume) &&
    brokerTickVolume >= 0;

  let volIncrement = 0;
  let volumeSourceType: VolumeSourceType = 'UNAVAILABLE';
  let volumeAvailable = false;

  if (isExchangeTrade) {
    volIncrement = tradeQty > 0 ? tradeQty : 0;
    volumeSourceType = 'EXCHANGE_TRADE_VOLUME';
    volumeAvailable = true;
  } else if (isExness) {
    if (hasReliableExnessTickVol) {
      volIncrement = brokerTickVolume!;
      volumeSourceType = 'BROKER_TICK_VOLUME';
      volumeAvailable = true;
    } else if (hasRealExnessTrade) {
      volIncrement = tradeQty;
      volumeSourceType = 'EXCHANGE_TRADE_VOLUME';
      volumeAvailable = true;
    } else {
      // Quote-only Exness update: NEVER fabricate traded volume or broker tick volume
      volIncrement = 0;
      volumeSourceType = 'UNAVAILABLE';
      volumeAvailable = false;
    }
  } else {
    // OANDA v20 existing behavior preserved
    volIncrement = 1;
    volumeSourceType = 'BROKER_TICK_VOLUME';
    volumeAvailable = true;
  }

  if (lastBar && bucketTime < lastBar.time) {
    // Reject late out-of-order event belonging to an already closed/prior bucket
    return { action: 'REJECTED_OUT_OF_ORDER', gapDetectedIntervals: 0 };
  }

  if (!lastBar || bucketTime > lastBar.time) {
    let finalizedBar: CandleBar | undefined;
    let gapDetectedIntervals = 0;

    if (lastBar) {
      if (lastBar.completionStatus !== 'COMPLETED') {
        lastBar.completionStatus = 'COMPLETED';
        lastBar.elapsedFraction = 1;
      }
      finalizedBar = { ...lastBar };
      if (bucketTime - lastBar.time > tfSec) {
        gapDetectedIntervals = Math.max(1, Math.round((bucketTime - lastBar.time) / tfSec) - 1);
      }
    }

    const newBar: CandleBar = {
      time: bucketTime,
      startTimestampMs,
      endTimestampMs,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: roundTo(volIncrement, 6),
      volumeSourceType,
      volumeAvailable,
      exchangeVolume: isExchangeTrade || hasRealExnessTrade ? roundTo(isExchangeTrade ? volIncrement : tradeQty, 6) : null,
      brokerTickVolume:
        !isExchangeTrade && !isExness
          ? 1
          : hasReliableExnessTickVol
            ? roundTo(brokerTickVolume!, 6)
            : null,
      quoteCount: eventType === 'OANDA_PRICE' || isExness ? 1 : 0,
      tradeCount: isExchangeTrade || hasRealExnessTrade ? 1 : 0,
      tickCount: 1,
      source: barSource,
      priceComponent: isExchangeTrade || hasRealExnessTrade ? 'TRADE' : 'MID',
      completionStatus: 'FORMING',
      relativeVolume: 1.0,
      spreadRatio: 1.0,
    };
    bars.push(newBar);
    if (bars.length > 220) {
      bars.shift();
    }

    return {
      action: 'OPENED_NEW',
      finalizedBar,
      activeBar: newBar,
      gapDetectedIntervals,
    };
  }

  // bucketTime === lastBar.time -> update current forming bar OHLC & separate quote vs volume metrics
  lastBar.high = Math.max(lastBar.high, price);
  lastBar.low = Math.min(lastBar.low, price);
  lastBar.close = price;
  lastBar.tickCount = (lastBar.tickCount ?? 0) + 1;

  if (isExchangeTrade) {
    lastBar.volumeSourceType = 'EXCHANGE_TRADE_VOLUME';
    lastBar.volumeAvailable = true;
    lastBar.tradeCount = (lastBar.tradeCount ?? 0) + 1;
    if (volIncrement > 0) {
      lastBar.volume = roundTo(lastBar.volume + volIncrement, 6);
      lastBar.exchangeVolume = roundTo((lastBar.exchangeVolume ?? 0) + volIncrement, 6);
    }
    lastBar.priceComponent = 'TRADE';
  } else if (isExness) {
    lastBar.quoteCount = (lastBar.quoteCount ?? 0) + 1;
    if (hasReliableExnessTickVol) {
      lastBar.volumeSourceType = 'BROKER_TICK_VOLUME';
      lastBar.volumeAvailable = true;
      lastBar.brokerTickVolume = roundTo((lastBar.brokerTickVolume ?? 0) + brokerTickVolume!, 6);
      lastBar.volume = roundTo(lastBar.volume + brokerTickVolume!, 6);
    }
    if (hasRealExnessTrade) {
      lastBar.tradeCount = (lastBar.tradeCount ?? 0) + 1;
      lastBar.exchangeVolume = roundTo((lastBar.exchangeVolume ?? 0) + tradeQty, 6);
      if (!hasReliableExnessTickVol) {
        lastBar.volumeSourceType = 'EXCHANGE_TRADE_VOLUME';
        lastBar.volumeAvailable = true;
        lastBar.volume = roundTo(lastBar.volume + tradeQty, 6);
      }
      lastBar.priceComponent = 'TRADE';
    } else if (!lastBar.volumeAvailable) {
      lastBar.volumeSourceType = 'UNAVAILABLE';
      lastBar.volumeAvailable = false;
      lastBar.priceComponent = 'MID';
    }
  } else {
    lastBar.volumeSourceType = 'BROKER_TICK_VOLUME';
    lastBar.volumeAvailable = true;
    lastBar.quoteCount = (lastBar.quoteCount ?? 0) + 1;
    lastBar.volume = roundTo(lastBar.volume + 1, 4);
    lastBar.brokerTickVolume = (lastBar.brokerTickVolume ?? 0) + 1;
    lastBar.priceComponent = 'MID';
  }
  lastBar.startTimestampMs = startTimestampMs;
  lastBar.endTimestampMs = endTimestampMs;
  lastBar.completionStatus = 'FORMING';

  return {
    action: 'UPDATED_EXISTING',
    activeBar: lastBar,
    gapDetectedIntervals: 0,
  };
}

/**
 * Computes Relative Volume ONLY against trailing COMPLETED candles from the same source & timeframe.
 * For partial/FORMING candles, normalizes expected baseline volume by elapsed timeframe fraction
 * and never triggers unconfirmed CAB climax flags on incomplete bars.
 */
export function computeNormalizedRelativeVolume(
  bars: CandleBar[],
  timeframe: Timeframe,
  nowMs = Date.now()
): void {
  const tfMs = TIMEFRAME_SECONDS[timeframe] * 1000;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const startMs = bar.startTimestampMs ?? bar.time * 1000;
    const endMs = bar.endTimestampMs ?? startMs + tfMs;
    const isCompleted = bar.completionStatus === 'COMPLETED' || (nowMs >= endMs && i < bars.length - 1);

    // Filter trailing 20 COMPLETED candles from the SAME source only (never mix sources)
    const comparableWindow: CandleBar[] = [];
    for (let j = i - 1; j >= 0 && comparableWindow.length < 20; j--) {
      const candidate = bars[j];
      if (candidate.completionStatus === 'COMPLETED' && (!bar.source || !candidate.source || candidate.source === bar.source)) {
        comparableWindow.push(candidate);
      }
    }

    if (comparableWindow.length >= 5) {
      const avgVol =
        comparableWindow.reduce((acc, b) => acc + b.volume, 0) / comparableWindow.length;
      const avgSpread =
        comparableWindow.reduce((acc, b) => acc + (b.high - b.low), 0) / comparableWindow.length;

      let elapsedFraction = 1;
      if (!isCompleted) {
        const rawElapsed = Math.max(5000, nowMs - startMs);
        elapsedFraction = Math.min(1, Math.max(0.08, rawElapsed / tfMs));
      }
      bar.elapsedFraction = roundTo(elapsedFraction, 3);

      const expectedBaselineVol = avgVol * elapsedFraction;
      bar.relativeVolume =
        avgVol > 0 ? roundTo(bar.volume / Math.max(expectedBaselineVol, 1e-6), 2) : 1.0;
      bar.spreadRatio =
        avgSpread > 0 ? roundTo((bar.high - bar.low) / Math.max(avgSpread, 1e-6), 2) : 1.0;

      // Only COMPLETED candles can be marked as historical CAB climax candidates
      if (
        isCompleted &&
        bar.close < bar.open &&
        (bar.relativeVolume ?? 1) >= 1.85 &&
        (bar.spreadRatio ?? 1) >= 1.45
      ) {
        bar.isCabCandidate = true;
        bar.cabDirection = 'BULLISH_CLIMAX';
      } else {
        bar.isCabCandidate = false;
      }
    } else {
      bar.elapsedFraction = isCompleted ? 1 : roundTo(Math.min(1, Math.max(0.08, (nowMs - startMs) / tfMs)), 3);
      bar.relativeVolume = 1.0;
      bar.spreadRatio = 1.0;
      bar.isCabCandidate = false;
    }
  }
}

export interface NormalizedBarValidation {
  bars: CandleBar[];
  missingHistoricalIntervals: number;
  candleOrderingValid: boolean;
  duplicateCandlesRemoved: number;
  invalidCandlesRejected: number;
}

export function isValidCandleBar(bar: CandleBar): boolean {
  if (!bar || typeof bar !== 'object') return false;
  if (!Number.isFinite(bar.time) || bar.time <= 0) return false;
  if (
    !Number.isFinite(bar.open) ||
    !Number.isFinite(bar.high) ||
    !Number.isFinite(bar.low) ||
    !Number.isFinite(bar.close)
  ) {
    return false;
  }
  if (bar.open <= 0 || bar.high <= 0 || bar.low <= 0 || bar.close <= 0) {
    return false;
  }
  if (bar.high < bar.low) return false;
  if (bar.high < Math.max(bar.open, bar.close)) return false;
  if (bar.low > Math.min(bar.open, bar.close)) return false;
  if (!Number.isFinite(bar.volume) || bar.volume < 0) return false;
  return true;
}

export function validateAndNormalizeBars(
  rawBars: CandleBar[],
  timeframe: Timeframe,
  is24x7: boolean
): NormalizedBarValidation {
  const tfSec = TIMEFRAME_SECONDS[timeframe];
  const validOnly: CandleBar[] = [];
  let invalidCandlesRejected = 0;

  for (const bar of rawBars) {
    if (!isValidCandleBar(bar)) {
      invalidCandlesRejected += 1;
      continue;
    }
    validOnly.push({
      ...bar,
      time: Math.floor(bar.time),
    });
  }

  const sorted = validOnly.sort((a, b) => a.time - b.time);
  const deduped: CandleBar[] = [];
  let duplicateCandlesRemoved = 0;

  for (const bar of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.time === bar.time) {
      duplicateCandlesRemoved += 1;
      deduped[deduped.length - 1] = bar;
    } else {
      deduped.push(bar);
    }
  }

  let candleOrderingValid = true;
  let missingHistoricalIntervals = 0;
  for (let i = 1; i < deduped.length; i++) {
    const delta = deduped[i].time - deduped[i - 1].time;
    if (delta <= 0) {
      candleOrderingValid = false;
      continue;
    }
    if (delta > tfSec) {
      const maxIntradayGapSec = is24x7 ? Number.POSITIVE_INFINITY : 45 * 60;
      if (delta <= maxIntradayGapSec) {
        missingHistoricalIntervals += Math.max(1, Math.round(delta / tfSec) - 1);
      }
    }
  }

  return {
    bars: deduped,
    missingHistoricalIntervals,
    candleOrderingValid,
    duplicateCandlesRemoved,
    invalidCandlesRejected,
  };
}

interface InstrumentFeedRuntime {
  instrument: InstrumentSpec;
  mapping: SourceMapping | null;
  oandaSymbol: string | null;
  barsByTf: Map<Timeframe, CandleBar[]>;
  validatedMetaByTf: Map<
    Timeframe,
    {
      missingHistoricalIntervals: number;
      candleOrderingValid: boolean;
      duplicateCandlesRemoved: number;
      syncedAtMs: number;
    }
  >;
  seq: number;
  lastEventDedupKey: string | null;
  lastAcceptedQuoteId: number | null;
  lastAcceptedTradeId: number | null;
  lastAcceptedSourceTsMs: number | null;
  lastTick: MarketTick | null;
  lastQuote: QuoteSnapshot | null;
  lastTrade: TradeSnapshot | null;
  lastTickReceivedAtMs: number | null;
  lastQuoteReceiptMs: number | null;
  lastSourceTimestampMs: number | null;
  lastProcessedAtMs: number | null;
  lastProviderToBackendDelayMs: number | null;
  lastBackendProcessingDelayMs: number | null;
  lastBid: number | null;
  lastAsk: number | null;
  tickTimestamps60s: number[];
  quoteTimestamps60s: number[];
  tradeTimestamps60s: number[];
  totalQuoteEvents: number;
  totalTradeEvents: number;
  rejectedDuplicates: number;
  rejectedOutOfOrder: number;
  rejectedInvalid: number;
  recentTicks: MarketTick[];
  lastEmittedStatus: FeedStatus;
  exnessBridgeActive: boolean;
  exnessHeartbeatAtMs: number | null;
  exnessSessionId: string | null;
  lastExnessSourceTsMs: number | null;
  recentExnessTickKeys: Set<string>;
  recentExnessTickKeyQueue: string[];
  recentExnessTickIds: Set<string>;
  recentExnessTickIdQueue: string[];
  reconciliation: CandleReconciliationResult | null;
  lastUpstreamError: UpstreamErrorMetadata | null;
}

export type ExnessTickRejectionReason =
  | 'REAL_DISABLED'
  | 'INACTIVE_SESSION'
  | 'UNKNOWN_INSTRUMENT'
  | 'UNREGISTERED_BROKER_SYMBOL'
  | 'SYMBOL_MISMATCH'
  | 'INVALID_PRICE'
  | 'INVERTED_QUOTE'
  | 'INVALID_TIMESTAMP'
  | 'FUTURE_TIMESTAMP'
  | 'STALE_TICK_AGE'
  | 'OUT_OF_ORDER'
  | 'DUPLICATE';

class MarketDataFeedHub extends EventEmitter {
  private feeds = new Map<string, InstrumentFeedRuntime>();
  private binanceSymbolToInstIds = new Map<string, string[]>();
  private oandaSymbolToInstIds = new Map<string, string[]>();
  private gatewayConnected = false; // Exness execution bridge state (strictly false unless real bridge active)
  private exnessDemoSessionId: string | null = null;
  private exnessDemoHeartbeatAtMs: number | null = null;
  private chartObservationEnabled = true;

  private binanceWs: WebSocket | null = null;
  private binanceConnected = false;
  private binanceLastHeartbeatMs: number | null = null;
  private binancePingTimer: NodeJS.Timeout | null = null;
  private binanceWatchdogTimer: NodeJS.Timeout | null = null;
  private binanceHasConnectedOnce = false;
  private binanceReconnectTimer: NodeJS.Timeout | null = null;
  private binanceReconnectAttempt = 0;

  // Provider-scoped circuit breaker for Binance Spot ONLY (never blocks OANDA or Exness)
  private binanceCircuitState: 'CLOSED' | 'OPEN' = 'CLOSED';
  private binanceCircuitCode: UpstreamErrorCode | null = null;
  private binanceCircuitHttpStatus: number | null = null;
  private binanceCircuitOpenedAtMs: number | null = null;
  private binanceCircuitNextRetryAtMs: number | null = null;
  private binanceRestrictedTripCount = 0;
  private binanceRateLimitTripCount = 0;
  private binanceCircuitLastError: UpstreamErrorMetadata | null = null;
  private binanceWsFactory: (url: string) => WebSocket = (url) => new WebSocket(url);

  private watchdogTimer: NodeJS.Timeout | null = null;
  private boundaryTimer: NodeJS.Timeout | null = null;
  private started = false;
  private oandaListenersBound = false;

  public start(
    instruments: InstrumentSpec[],
    gatewayConnected: boolean,
    chartObservationEnabled = true
  ): void {
    this.gatewayConnected = gatewayConnected;
    this.chartObservationEnabled = chartObservationEnabled;
    this.syncInstruments(instruments, gatewayConnected, chartObservationEnabled);

    if (!this.oandaListenersBound) {
      this.oandaListenersBound = true;
      oandaClient.on('price', (evt: OandaStreamPriceEvent) => this.handleOandaPrice(evt));
      oandaClient.on('streamRecovered', () => this.handleUpstreamRecovered('OANDA_V20'));
      oandaClient.on('statusChanged', () => this.evaluateStaleStates());
      oandaClient.on('heartbeatTimeout', () => this.evaluateStaleStates());
    }

    if (!this.started) {
      this.started = true;
      void this.initializeProviders();
      this.watchdogTimer = setInterval(() => this.evaluateStaleStates(), 500);
      this.boundaryTimer = setInterval(() => this.finalizeExpiredCandles(), 250);
    }
  }

  private async initializeProviders(): Promise<void> {
    // CABNEXA chart policy: never start OANDA or Binance as an implicit fallback.
    // Chart candles must come from the authenticated Exness MT5 DEMO bridge.
    // Until that bridge streams genuine ticks, the chart remains UNAVAILABLE
    // rather than displaying proxy or simulated market prices.
    return;
  }

  private doesAnyActiveInstrumentNeedProxy(): boolean {
    if (!this.chartObservationEnabled) return false;
    if (this.isBinanceCircuitOpen() && this.binanceCircuitCode === 'UPSTREAM_RESTRICTED') {
      return false;
    }
    for (const feed of this.feeds.values()) {
      if (feed.instrument.status !== 'Active' || !isChecklistComplete(feed.instrument)) continue;
      if (this.shouldUseOandaForFeed(feed)) continue;
      if (feed.mapping) return true;
    }
    return false;
  }

  public setBinanceWsFactoryForTest(factory: ((url: string) => WebSocket) | null): void {
    this.binanceWsFactory = factory ?? ((url) => new WebSocket(url));
  }

  public isBinanceCircuitOpen(nowMs = Date.now()): boolean {
    if (this.binanceCircuitState !== 'OPEN') return false;
    if (this.binanceCircuitNextRetryAtMs !== null && nowMs >= this.binanceCircuitNextRetryAtMs) {
      // Cooldown elapsed — allow a single probe request (half-open behavior)
      return false;
    }
    return true;
  }

  public getBinanceCircuitBreakerStatus(nowMs = Date.now()): BinanceCircuitBreakerStatus {
    const open = this.isBinanceCircuitOpen(nowMs);
    const retryAfterMs =
      open && this.binanceCircuitNextRetryAtMs !== null
        ? Math.max(0, this.binanceCircuitNextRetryAtMs - nowMs)
        : null;
    return {
      provider: 'BINANCE_SPOT',
      state: open ? 'OPEN' : 'CLOSED',
      code: this.binanceCircuitCode,
      httpStatus: this.binanceCircuitHttpStatus,
      openedAtMs: this.binanceCircuitOpenedAtMs,
      nextRetryAtMs: this.binanceCircuitNextRetryAtMs,
      retryAtIso:
        this.binanceCircuitNextRetryAtMs !== null
          ? new Date(this.binanceCircuitNextRetryAtMs).toISOString()
          : null,
      retryAfterMs,
      tripCount: this.binanceRestrictedTripCount + this.binanceRateLimitTripCount,
      restrictedTripCount: this.binanceRestrictedTripCount,
      rateLimitTripCount: this.binanceRateLimitTripCount,
      lastError: this.binanceCircuitLastError ? { ...this.binanceCircuitLastError } : null,
    };
  }

  public resetBinanceCircuitBreaker(): void {
    this.binanceCircuitState = 'CLOSED';
    this.binanceCircuitCode = null;
    this.binanceCircuitHttpStatus = null;
    this.binanceCircuitOpenedAtMs = null;
    this.binanceCircuitNextRetryAtMs = null;
    this.binanceRestrictedTripCount = 0;
    this.binanceRateLimitTripCount = 0;
    this.binanceCircuitLastError = null;
    for (const feed of this.feeds.values()) {
      if (feed.lastUpstreamError?.provider === 'BINANCE_SPOT') {
        feed.lastUpstreamError = null;
      }
    }
  }

  private tripBinanceCircuitBreaker(err: UpstreamMarketDataError, nowMs = Date.now()): UpstreamMarketDataError {
    let cooldownMs: number;
    if (err.code === 'UPSTREAM_RESTRICTED') {
      const exponent = Math.min(2, this.binanceRestrictedTripCount);
      cooldownMs = Math.min(
        BINANCE_RESTRICTED_MAX_BACKOFF_MS,
        BINANCE_RESTRICTED_BASE_BACKOFF_MS * Math.pow(2, exponent)
      );
      this.binanceRestrictedTripCount += 1;
      // Stop background WS reconnect spam while Binance access is restricted
      this.pauseBinanceProxyStreamForRestriction();
    } else if (err.code === 'UPSTREAM_RATE_LIMITED') {
      cooldownMs = Math.min(
        BINANCE_RATE_LIMIT_MAX_BACKOFF_MS,
        Math.max(
          BINANCE_RATE_LIMIT_MIN_BACKOFF_MS,
          err.retryAfterMs ?? BINANCE_RATE_LIMIT_DEFAULT_BACKOFF_MS
        )
      );
      this.binanceRateLimitTripCount += 1;
    } else {
      return err;
    }

    const nextRetryAtMs = nowMs + cooldownMs;
    const retryAtIso = new Date(nextRetryAtMs).toISOString();
    const tripped = new UpstreamMarketDataError({
      code: err.code,
      provider: err.provider,
      providerLabel: err.providerLabel,
      symbol: err.symbol,
      httpStatus: err.httpStatus,
      retryable: err.retryable,
      circuitOpen: true,
      retryAfterMs: cooldownMs,
      retryAtIso,
      message: err.message,
      remediation: err.remediation,
    });

    this.binanceCircuitState = 'OPEN';
    this.binanceCircuitCode = tripped.code;
    this.binanceCircuitHttpStatus = tripped.httpStatus;
    this.binanceCircuitOpenedAtMs = nowMs;
    this.binanceCircuitNextRetryAtMs = nextRetryAtMs;
    this.binanceCircuitLastError = tripped.toMetadata();
    return tripped;
  }

  private clearBinanceCircuitBreakerIfClosedOrRecovered(): void {
    const hadCircuitActivity =
      this.binanceCircuitState !== 'CLOSED' ||
      this.binanceCircuitLastError !== null ||
      this.binanceRestrictedTripCount > 0 ||
      this.binanceRateLimitTripCount > 0;
    const hadRestriction = this.binanceCircuitCode === 'UPSTREAM_RESTRICTED';

    if (hadCircuitActivity) {
      this.binanceCircuitState = 'CLOSED';
      this.binanceCircuitCode = null;
      this.binanceCircuitHttpStatus = null;
      this.binanceCircuitOpenedAtMs = null;
      this.binanceCircuitNextRetryAtMs = null;
      this.binanceRestrictedTripCount = 0;
      this.binanceRateLimitTripCount = 0;
      this.binanceCircuitLastError = null;
    }

    // Clear stale Binance errors across ALL Binance-mapped feeds on genuine recovery
    for (const feed of this.feeds.values()) {
      if (feed.lastUpstreamError?.provider === 'BINANCE_SPOT') {
        feed.lastUpstreamError = null;
      }
    }

    // Restart Binance WS stream once on genuine half-open recovery when needed
    if (
      (hadCircuitActivity || hadRestriction) &&
      this.doesAnyActiveInstrumentNeedProxy() &&
      !this.binanceWs &&
      !this.binanceReconnectTimer
    ) {
      this.connectBinanceProxyStream();
    }
  }

  private pauseBinanceProxyStreamForRestriction(): void {
    if (this.binanceReconnectTimer) {
      clearTimeout(this.binanceReconnectTimer);
      this.binanceReconnectTimer = null;
    }
    if (this.binancePingTimer) {
      clearInterval(this.binancePingTimer);
      this.binancePingTimer = null;
    }
    if (this.binanceWatchdogTimer) {
      clearInterval(this.binanceWatchdogTimer);
      this.binanceWatchdogTimer = null;
    }
    if (this.binanceWs) {
      const socket = this.binanceWs;
      this.binanceWs = null;
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    this.binanceConnected = false;
  }

  private shouldUseOandaForFeed(feed: InstrumentFeedRuntime): boolean {
    if (feed.exnessBridgeActive) return false;
    if (!feed.oandaSymbol) return false;
    if (!oandaClient.isConfigured()) return false;

    const status = oandaClient.getStatusSummary();
    if (status.authenticated) {
      return oandaClient.isInstrumentEligible(feed.oandaSymbol);
    }
    return true;
  }

  public setChartObservationEnabled(enabled: boolean): void {
    this.chartObservationEnabled = enabled;
    if (enabled && this.doesAnyActiveInstrumentNeedProxy() && !this.binanceWs) {
      this.connectBinanceProxyStream();
    }
    this.evaluateStaleStates();
  }

  public isChartObservationEnabled(): boolean {
    return this.chartObservationEnabled;
  }

  public async reconnectOanda(): Promise<ReturnType<typeof oandaClient.getStatusSummary>> {
    for (const feed of this.feeds.values()) {
      if (feed.oandaSymbol) {
        feed.barsByTf.clear();
        feed.validatedMetaByTf.clear();
        feed.lastUpstreamError = null;
      }
    }
    const requestedOandaSymbols = Array.from(this.oandaSymbolToInstIds.keys());
    const summary = await oandaClient.initializeAndConnect(requestedOandaSymbols);
    if (this.doesAnyActiveInstrumentNeedProxy() && !this.binanceWs) {
      this.connectBinanceProxyStream();
    }
    this.evaluateStaleStates();
    return summary;
  }

  public syncInstruments(
    instruments: InstrumentSpec[],
    gatewayConnected: boolean,
    chartObservationEnabled = this.chartObservationEnabled
  ): void {
    const prevConnected = this.gatewayConnected;
    this.gatewayConnected = gatewayConnected;
    this.chartObservationEnabled = chartObservationEnabled;
    this.binanceSymbolToInstIds.clear();
    this.oandaSymbolToInstIds.clear();

    for (const inst of instruments) {
      const mapping = SOURCE_SYMBOL_MAP[inst.requestedLabel] ?? null;
      const oandaSymbol = OANDA_INSTRUMENT_MAP[inst.requestedLabel] ?? null;
      const existing = this.feeds.get(inst.id);
      if (existing) {
        existing.instrument = inst;
        existing.mapping = mapping;
        existing.oandaSymbol = oandaSymbol;
      } else {
        this.feeds.set(inst.id, {
          instrument: inst,
          mapping,
          oandaSymbol,
          barsByTf: new Map(),
          validatedMetaByTf: new Map(),
          seq: 0,
          lastEventDedupKey: null,
          lastAcceptedQuoteId: null,
          lastAcceptedTradeId: null,
          lastAcceptedSourceTsMs: null,
          lastTick: null,
          lastQuote: null,
          lastTrade: null,
          lastTickReceivedAtMs: null,
          lastQuoteReceiptMs: null,
          lastSourceTimestampMs: null,
          lastProcessedAtMs: null,
          lastProviderToBackendDelayMs: null,
          lastBackendProcessingDelayMs: null,
          lastBid: null,
          lastAsk: null,
          tickTimestamps60s: [],
          quoteTimestamps60s: [],
          tradeTimestamps60s: [],
          totalQuoteEvents: 0,
          totalTradeEvents: 0,
          rejectedDuplicates: 0,
          rejectedOutOfOrder: 0,
          rejectedInvalid: 0,
          recentTicks: [],
          lastEmittedStatus: 'DISCONNECTED',
          exnessBridgeActive: false,
          exnessHeartbeatAtMs: null,
          exnessSessionId: null,
          lastExnessSourceTsMs: null,
          recentExnessTickKeys: new Set<string>(),
          recentExnessTickKeyQueue: [],
          recentExnessTickIds: new Set<string>(),
          recentExnessTickIdQueue: [],
          reconciliation: null,
          lastUpstreamError: null,
        });
      }

      if (inst.status === 'Active' && isChecklistComplete(inst)) {
        if (mapping) {
          const key = mapping.sourceSymbol.toUpperCase();
          const arr = this.binanceSymbolToInstIds.get(key) ?? [];
          arr.push(inst.id);
          this.binanceSymbolToInstIds.set(key, arr);
        }
        if (oandaSymbol) {
          const arr = this.oandaSymbolToInstIds.get(oandaSymbol) ?? [];
          arr.push(inst.id);
          this.oandaSymbolToInstIds.set(oandaSymbol, arr);
        }
      }
    }

    if (prevConnected !== gatewayConnected) {
      this.emit('gatewayStatus', {
        connected: gatewayConnected,
        serverTimeMs: Date.now(),
      });
    }
  }

  public isGatewayConnected(): boolean {
    return this.gatewayConnected;
  }

  public isUpstreamConnected(): boolean {
    return oandaClient.isStreamConnected() || this.binanceConnected;
  }

  private handleUpstreamRecovered(provider: 'OANDA_V20' | 'PUBLIC_PROXY'): void {
    for (const feed of this.feeds.values()) {
      const isOanda = this.shouldUseOandaForFeed(feed);
      if ((provider === 'OANDA_V20' && isOanda) || (provider === 'PUBLIC_PROXY' && !isOanda)) {
        feed.validatedMetaByTf.clear();
        for (const tf of ['M1', 'M5'] as Timeframe[]) {
          if (feed.barsByTf.has(tf)) {
            void this.ensureHistoricalBars(feed.instrument, tf, 140, true).catch(() => {});
          }
        }
      }
    }
  }

  private handleOandaPrice(evt: OandaStreamPriceEvent): void {
    if (!this.chartObservationEnabled) return;
    const instIds = this.oandaSymbolToInstIds.get(evt.instrument);
    if (!instIds || instIds.length === 0) return;

    for (const instId of instIds) {
      const feed = this.feeds.get(instId);
      if (!feed || feed.exnessBridgeActive) continue;
      if (feed.lastUpstreamError && feed.lastUpstreamError.provider !== 'OANDA_V20') {
        feed.lastUpstreamError = null;
      }

      const validation = validateIncomingMarketEvent({
        expectedSymbol: feed.oandaSymbol ?? evt.instrument,
        incomingSymbol: evt.instrument,
        eventType: 'OANDA_PRICE',
        bid: evt.bid,
        ask: evt.ask,
        sourceTimestampMs: evt.sourceTimestampMs,
        serverReceiptMs: evt.serverReceiptMs,
        lastAcceptedSourceTsMs: feed.lastAcceptedSourceTsMs,
      });

      if (!validation.ok) {
        if (validation.reason === 'DUPLICATE') feed.rejectedDuplicates += 1;
        else if (validation.reason === 'OUT_OF_ORDER') feed.rejectedOutOfOrder += 1;
        else feed.rejectedInvalid += 1;
        continue;
      }

      const dedupKey = `OANDA|${evt.sourceTimestampMs}|${evt.bid}|${evt.ask}`;
      if (feed.lastEventDedupKey === dedupKey) {
        feed.rejectedDuplicates += 1;
        continue;
      }
      feed.lastEventDedupKey = dedupKey;
      feed.lastAcceptedSourceTsMs = evt.sourceTimestampMs;

      feed.lastBid = evt.bid;
      feed.lastAsk = evt.ask;

      const spreadPoints =
        feed.instrument.tickSize > 0
          ? Math.max(0, Math.round((evt.ask - evt.bid) / feed.instrument.tickSize))
          : 0;

      const envLabel = oandaClient.getEnvironment() === 'live' ? 'Live' : 'Practice';
      const srcName = `OANDA v20 ${envLabel} Official Stream (${evt.instrument})`;

      feed.lastQuote = {
        bid: evt.bid,
        ask: evt.ask,
        mid: evt.mid,
        spreadPoints,
        sourceSymbol: evt.instrument,
        sourceName: srcName,
        hasSourceTimestamp: true,
        sourceTimestampMs: evt.sourceTimestampMs,
        serverReceiptMs: evt.serverReceiptMs,
        eventType: 'OANDA_PRICE',
      };

      this.recordAndBroadcastTick(feed, {
        providerType: 'OANDA_V20',
        eventType: 'OANDA_PRICE',
        sourceSymbol: evt.instrument,
        sourceName: srcName,
        providerEventTimeIso: evt.providerEventTimeIso,
        hasSourceTimestamp: true,
        sourceTimestampMs: evt.sourceTimestampMs,
        serverTimeMs: evt.serverReceiptMs,
        bid: evt.bid,
        ask: evt.ask,
        mid: evt.mid,
        spreadPoints,
        tradeQty: 0, // OANDA provides tick-volume count only, never centralized exchange trade volume
        volumeBasis: `Broker Tick Volume (OANDA v20 ${envLabel})`,
        tradeable: evt.tradeable,
      });
    }
  }

  private connectBinanceProxyStream(): void {
    if (this.isBinanceCircuitOpen() && this.binanceCircuitCode === 'UPSTREAM_RESTRICTED') {
      return;
    }
    if (this.binanceWs) {
      return;
    }
    if (this.binancePingTimer) {
      clearInterval(this.binancePingTimer);
      this.binancePingTimer = null;
    }
    if (this.binanceWatchdogTimer) {
      clearInterval(this.binanceWatchdogTimer);
      this.binanceWatchdogTimer = null;
    }

    const streams = ['btcusdt', 'ethusdt', 'eurusdt', 'paxgusdt']
      .flatMap((s) => [`${s}@bookTicker`, `${s}@trade`])
      .join('/');

    const url = `wss://stream.binance.com:9443/stream?streams=${streams}`;
    const ws = this.binanceWsFactory(url);
    this.binanceWs = ws;

    ws.on('open', () => {
      if (this.binanceWs !== ws) return;
      const wasReconnect = this.binanceHasConnectedOnce;
      this.binanceHasConnectedOnce = true;
      this.binanceConnected = true;
      this.binanceLastHeartbeatMs = Date.now();
      this.binanceReconnectAttempt = 0;

      if (this.binancePingTimer) clearInterval(this.binancePingTimer);
      this.binancePingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 5000);

      if (this.binanceWatchdogTimer) clearInterval(this.binanceWatchdogTimer);
      this.binanceWatchdogTimer = setInterval(() => {
        if (this.binanceWs !== ws || ws.readyState !== WebSocket.OPEN) return;
        const lastHb = this.binanceLastHeartbeatMs;
        if (lastHb !== null && Date.now() - lastHb > getHeartbeatTimeoutMs()) {
          // Half-open/silent socket: force terminate so close handler triggers bounded exponential backoff reconnect
          this.binanceConnected = false;
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }, 1000);

      if (wasReconnect) {
        this.handleUpstreamRecovered('PUBLIC_PROXY');
      }
    });

    ws.on('pong', () => {
      if (this.binanceWs !== ws) return;
      this.binanceLastHeartbeatMs = Date.now();
    });

    ws.on('message', (raw) => {
      if (this.binanceWs !== ws) return;
      this.binanceLastHeartbeatMs = Date.now();
      if (!this.chartObservationEnabled) return;
      try {
        const payload = JSON.parse(raw.toString()) as {
          stream?: string;
          data?: Record<string, unknown>;
        };
        if (!payload?.data) return;
        this.handleBinanceMessage(payload.data);
      } catch {
        // Ignore malformed upstream frame
      }
    });

    const handleWsHandshakeHttpFailure = (
      httpStatus: number,
      rawBody: string | null,
      retryAfterHeader: string | null
    ): void => {
      const classified = classifyUpstreamHttpError({
        provider: 'BINANCE_SPOT',
        providerLabel: 'Binance Spot (Public Proxy)',
        symbol: 'PUBLIC_STREAM',
        httpStatus,
        rawBody,
        retryAfterHeader,
      });
      const finalErr =
        classified.code === 'UPSTREAM_RESTRICTED' || classified.code === 'UPSTREAM_RATE_LIMITED'
          ? this.tripBinanceCircuitBreaker(classified)
          : classified;
      const meta = finalErr.toMetadata();
      for (const feed of this.feeds.values()) {
        if (!feed.exnessBridgeActive && !this.shouldUseOandaForFeed(feed) && feed.mapping) {
          feed.lastUpstreamError = { ...meta, symbol: feed.mapping.sourceSymbol };
        }
      }
      this.binanceConnected = false;
      this.evaluateStaleStates();
    };

    ws.on('unexpected-response', (_req, res) => {
      if (this.binanceWs !== ws) return;
      const statusCode = res.statusCode ?? 502;
      const retryAfterHeader =
        typeof res.headers['retry-after'] === 'string' ? res.headers['retry-after'] : null;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let handled = false;
      const finalize = () => {
        if (handled) return;
        handled = true;
        const bodyText =
          chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : null;
        handleWsHandshakeHttpFailure(statusCode, bodyText, retryAfterHeader);
        try {
          ws.close();
        } catch {
          // ignore
        }
      };
      res.on('data', (chunk: Buffer) => {
        if (totalBytes < 4096) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(buf.subarray(0, 4096 - totalBytes));
          totalBytes += buf.length;
        }
      });
      res.on('end', finalize);
      res.on('error', finalize);
      // Ensure response drains promptly even if server keeps socket open briefly
      setTimeout(finalize, 250).unref?.();
    });

    ws.on('error', (err) => {
      if (this.binanceWs !== ws) return;
      this.binanceConnected = false;
      const match = err instanceof Error ? err.message.match(/Unexpected server response:\s*(\d{3})/) : null;
      if (match) {
        const statusCode = Number(match[1]);
        if (statusCode === 451 || statusCode === 429 || statusCode === 418) {
          handleWsHandshakeHttpFailure(statusCode, null, null);
        }
      }
    });

    ws.on('close', () => {
      if (this.binanceWs !== ws) return;
      if (this.binancePingTimer) {
        clearInterval(this.binancePingTimer);
        this.binancePingTimer = null;
      }
      if (this.binanceWatchdogTimer) {
        clearInterval(this.binanceWatchdogTimer);
        this.binanceWatchdogTimer = null;
      }
      this.binanceConnected = false;
      this.binanceWs = null;
      this.evaluateStaleStates();
      if (this.isBinanceCircuitOpen() && this.binanceCircuitCode === 'UPSTREAM_RESTRICTED') {
        return;
      }
      if (!this.doesAnyActiveInstrumentNeedProxy()) return;
      const baseDelay = Math.min(15000, 1000 * Math.pow(2, this.binanceReconnectAttempt));
      const remainingCooldownMs =
        this.isBinanceCircuitOpen() && this.binanceCircuitNextRetryAtMs !== null
          ? Math.max(0, this.binanceCircuitNextRetryAtMs - Date.now())
          : 0;
      const delay = Math.max(baseDelay, remainingCooldownMs);
      this.binanceReconnectAttempt = Math.min(this.binanceReconnectAttempt + 1, 5);
      if (this.binanceReconnectTimer) clearTimeout(this.binanceReconnectTimer);
      this.binanceReconnectTimer = setTimeout(() => this.connectBinanceProxyStream(), delay);
    });
  }

  private handleBinanceMessage(data: Record<string, unknown>): void {
    const receivedAtMs = Date.now();
    const symbol = typeof data.s === 'string' ? data.s.toUpperCase() : '';
    if (!symbol) return;
    const instIds = this.binanceSymbolToInstIds.get(symbol);
    if (!instIds || instIds.length === 0) return;

    const eventTypeStr = typeof data.e === 'string' ? data.e : 'bookTicker';

    for (const instId of instIds) {
      const feed = this.feeds.get(instId);
      if (!feed || !feed.mapping) continue;
      if (feed.exnessBridgeActive || this.shouldUseOandaForFeed(feed)) continue;

      const decimals = feed.mapping.decimals;
      const srcName =
        oandaClient.isConfigured() && oandaClient.isAuthenticated() && feed.oandaSymbol
          ? `${feed.mapping.proxyDisplayLabel} (${feed.oandaSymbol} Ineligible on OANDA · PROXY DATA — NOT BROKER DATA)`
          : feed.mapping.sourceName;

      if (eventTypeStr === 'trade') {
        const price = Number(data.p);
        const qty = Number(data.q);
        const rawTradeTime = Number(data.T || data.E);
        const rawTradeId = Number(data.t);
        const sourceTimestampMs = Number.isFinite(rawTradeTime) && rawTradeTime > 0 ? rawTradeTime : null;
        const tradeId = Number.isFinite(rawTradeId) ? rawTradeId : null;

        const validation = validateIncomingMarketEvent({
          expectedSymbol: feed.mapping.sourceSymbol,
          incomingSymbol: symbol,
          eventType: 'TRADE',
          price: roundTo(price, decimals),
          tradeQty: qty,
          sourceTimestampMs,
          serverReceiptMs: receivedAtMs,
          lastAcceptedSourceTsMs: feed.lastAcceptedSourceTsMs,
          eventUniqueId: tradeId,
          lastAcceptedUniqueId: feed.lastAcceptedTradeId,
        });

        if (!validation.ok) {
          if (validation.reason === 'DUPLICATE') feed.rejectedDuplicates += 1;
          else if (validation.reason === 'OUT_OF_ORDER') feed.rejectedOutOfOrder += 1;
          else feed.rejectedInvalid += 1;
          continue;
        }

        const roundedPrice = roundTo(price, decimals);
        if (tradeId !== null) feed.lastAcceptedTradeId = tradeId;
        if (sourceTimestampMs !== null) feed.lastAcceptedSourceTsMs = sourceTimestampMs;

        // Preserve genuine BBO quotes if available; do NOT overwrite quote BBO with synthetic trade spreads unless no quote yet
        const bid = feed.lastBid ?? roundedPrice;
        const ask = feed.lastAsk ?? roundedPrice;
        const minSourceTick = Math.pow(10, -decimals);
        const spreadPoints =
          minSourceTick > 0
            ? Math.max(0, Math.round((ask - bid) / minSourceTick))
            : 0;

        feed.lastTrade = {
          price: roundedPrice,
          qty,
          sourceSymbol: feed.mapping.sourceSymbol,
          sourceName: srcName,
          sourceTimestampMs: sourceTimestampMs!,
          serverReceiptMs: receivedAtMs,
          eventType: 'TRADE',
          tradeId: tradeId ?? undefined,
        };

        this.recordAndBroadcastTick(feed, {
          providerType: 'PUBLIC_PROXY',
          eventType: 'TRADE',
          sourceSymbol: feed.mapping.sourceSymbol,
          sourceName: srcName,
          providerEventTimeIso: new Date(sourceTimestampMs!).toISOString(),
          hasSourceTimestamp: true,
          sourceTimestampMs,
          serverTimeMs: receivedAtMs,
          bid,
          ask,
          mid: roundedPrice,
          spreadPoints,
          tradeQty: qty,
          volumeBasis: feed.mapping.volumeBasis,
          tradeable: false, // Proxy data is NEVER broker-executable
          tradeId: tradeId ?? undefined,
        });
      } else {
        // BOOK_TICKER: updates bid/ask quotes ONLY, never trade counts or exchange volume
        const b = Number(data.b);
        const a = Number(data.a);
        const rawUpdateId = Number(data.u);
        const quoteId = Number.isFinite(rawUpdateId) ? rawUpdateId : null;
        // Binance Spot bookTicker does not include E/T event timestamp; never forge one from receivedAtMs
        const evtTime = Number(data.E);
        const sourceTimestampMs = Number.isFinite(evtTime) && evtTime > 0 ? evtTime : null;

        const validation = validateIncomingMarketEvent({
          expectedSymbol: feed.mapping.sourceSymbol,
          incomingSymbol: symbol,
          eventType: 'BOOK_TICKER',
          bid: b,
          ask: a,
          sourceTimestampMs,
          serverReceiptMs: receivedAtMs,
          lastAcceptedSourceTsMs: null,
          eventUniqueId: quoteId,
          lastAcceptedUniqueId: feed.lastAcceptedQuoteId,
        });

        if (!validation.ok) {
          if (validation.reason === 'DUPLICATE') feed.rejectedDuplicates += 1;
          else if (validation.reason === 'OUT_OF_ORDER') feed.rejectedOutOfOrder += 1;
          else feed.rejectedInvalid += 1;
          continue;
        }

        const bid = roundTo(b, decimals);
        const ask = roundTo(a, decimals);
        const mid = roundTo((bid + ask) / 2, decimals);
        const dedupKey = `BOOK|${quoteId ?? ''}|${bid}|${ask}`;
        if (feed.lastEventDedupKey === dedupKey) {
          feed.rejectedDuplicates += 1;
          continue;
        }
        feed.lastEventDedupKey = dedupKey;
        if (quoteId !== null) feed.lastAcceptedQuoteId = quoteId;

        feed.lastBid = bid;
        feed.lastAsk = ask;

        const minSourceTick = Math.pow(10, -decimals);
        const spreadPoints =
          minSourceTick > 0
            ? Math.max(0, Math.round((ask - bid) / minSourceTick))
            : 0;

        feed.lastQuote = {
          bid,
          ask,
          mid,
          spreadPoints,
          sourceSymbol: feed.mapping.sourceSymbol,
          sourceName: srcName,
          hasSourceTimestamp: sourceTimestampMs !== null,
          sourceTimestampMs,
          serverReceiptMs: receivedAtMs,
          eventType: 'BOOK_TICKER',
          quoteId: quoteId ?? undefined,
        };

        this.recordAndBroadcastTick(feed, {
          providerType: 'PUBLIC_PROXY',
          eventType: 'BOOK_TICKER',
          sourceSymbol: feed.mapping.sourceSymbol,
          sourceName: srcName,
          providerEventTimeIso: sourceTimestampMs !== null ? new Date(sourceTimestampMs).toISOString() : null,
          hasSourceTimestamp: sourceTimestampMs !== null,
          sourceTimestampMs,
          serverTimeMs: receivedAtMs,
          bid,
          ask,
          mid,
          spreadPoints,
          tradeQty: 0, // Zero-quantity quote event NEVER added to exchange volume
          volumeBasis: feed.mapping.volumeBasis,
          tradeable: false,
          quoteId: quoteId ?? undefined,
        });
      }
    }
  }

  /**
   * Starts/resets an active DEMO Exness bridge session without fabricating ticks.
   * Clears stale per-instrument Exness dedup/timestamp watermarks so reconnects succeed cleanly.
   */
  public activateExnessBridgeSession(sessionId: string, connectedAtMs = Date.now()): void {
    this.exnessDemoSessionId = sessionId;
    this.exnessDemoHeartbeatAtMs = connectedAtMs;
    this.gatewayConnected = true;
    for (const feed of this.feeds.values()) {
      feed.exnessBridgeActive = false;
      feed.exnessSessionId = sessionId;
      feed.exnessHeartbeatAtMs = connectedAtMs;
      feed.lastExnessSourceTsMs = null;
      feed.recentExnessTickKeys.clear();
      feed.recentExnessTickKeyQueue.length = 0;
      feed.recentExnessTickIds.clear();
      feed.recentExnessTickIdQueue.length = 0;
    }
    this.evaluateStaleStates();
  }

  /**
   * Safely cleans up all active Exness DEMO bridge session state on disconnect/timeout.
   */
  public deactivateExnessBridge(): void {
    const prevConnected = this.gatewayConnected;
    this.gatewayConnected = false;
    this.exnessDemoSessionId = null;
    this.exnessDemoHeartbeatAtMs = null;
    for (const feed of this.feeds.values()) {
      feed.exnessBridgeActive = false;
      feed.exnessSessionId = null;
      feed.exnessHeartbeatAtMs = null;
      feed.lastExnessSourceTsMs = null;
      feed.recentExnessTickKeys.clear();
      feed.recentExnessTickKeyQueue.length = 0;
      feed.recentExnessTickIds.clear();
      feed.recentExnessTickIdQueue.length = 0;
    }
    if (prevConnected) {
      this.emit('gatewayStatus', { connected: false, serverTimeMs: Date.now() });
    }
    this.evaluateStaleStates();
  }

  /**
   * Records an independent Exness DEMO bridge heartbeat.
   * NEVER updates genuine tick timestamps, quotes, candles, or feed FRESHness.
   */
  public recordExnessHeartbeat(
    timestampMs: number,
    sessionId: string,
    mt5Connected = true
  ): void {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return;
    if (!mt5Connected) {
      // Bridge is reachable but reports MT5 terminal disconnected: deactivate affected DEMO feeds cleanly
      const prevConnected = this.gatewayConnected;
      this.exnessDemoHeartbeatAtMs = null;
      for (const feed of this.feeds.values()) {
        if (feed.exnessSessionId === sessionId || feed.exnessBridgeActive) {
          feed.exnessBridgeActive = false;
          feed.exnessHeartbeatAtMs = null;
          feed.lastExnessSourceTsMs = null;
          feed.recentExnessTickKeys.clear();
          feed.recentExnessTickKeyQueue.length = 0;
          feed.recentExnessTickIds.clear();
          feed.recentExnessTickIdQueue.length = 0;
        }
      }
      this.gatewayConnected = Array.from(this.feeds.values()).some((f) => f.exnessBridgeActive);
      if (prevConnected && !this.gatewayConnected) {
        this.emit('gatewayStatus', { connected: false, serverTimeMs: Date.now() });
      }
      this.evaluateStaleStates();
      return;
    }
    this.exnessDemoHeartbeatAtMs = timestampMs;
    this.exnessDemoSessionId = sessionId;
    for (const feed of this.feeds.values()) {
      if (feed.exnessSessionId === sessionId || feed.exnessBridgeActive) {
        feed.exnessHeartbeatAtMs = timestampMs;
      }
    }
    this.evaluateStaleStates();
  }

  public getExnessDemoHeartbeatMs(): number | null {
    return this.exnessDemoHeartbeatAtMs;
  }

  /**
   * Detailed push ingestion for an authenticated Exness MT5/MT4 DEMO bridge.
   * Enforces strict price, symbol, timestamp, future-skew, out-of-order, duplicate,
   * environment, and session validation before touching any chart/feed state.
   */
  public ingestExternalExnessTickDetailed(params: {
    instrumentId: string;
    brokerSymbol?: string;
    environment?: 'DEMO' | 'REAL';
    sessionId?: string;
    requireActiveSession?: boolean;
    bid: number;
    ask: number;
    sourceTimestampMs?: number;
    tradePrice?: number | null;
    tradeQty?: number | null;
    brokerTickVolume?: number | null;
    tickId?: string | number | null;
  }): { ok: true; tick: MarketTick } | { ok: false; reason: ExnessTickRejectionReason; error: string } {
    if (params.environment === 'REAL') {
      return {
        ok: false,
        reason: 'REAL_DISABLED',
        error: 'REAL Exness tick ingestion is disabled while REAL environment is locked.',
      };
    }

    const feed = this.feeds.get(params.instrumentId);
    if (!feed) {
      return {
        ok: false,
        reason: 'UNKNOWN_INSTRUMENT',
        error: `Instrument ${params.instrumentId} is not registered.`,
      };
    }

    if (params.requireActiveSession) {
      if (!this.exnessDemoSessionId || !params.sessionId || params.sessionId !== this.exnessDemoSessionId) {
        feed.rejectedInvalid += 1;
        return {
          ok: false,
          reason: 'INACTIVE_SESSION',
          error: 'Tick rejected: no matching active DEMO bridge session.',
        };
      }
    }

    const configuredBrokerSym = (feed.instrument.brokerSymbol || '').trim();
    if (!configuredBrokerSym || configuredBrokerSym.toUpperCase() === 'UNCONFIRMED') {
      feed.rejectedInvalid += 1;
      return {
        ok: false,
        reason: 'UNREGISTERED_BROKER_SYMBOL',
        error: `Instrument ${params.instrumentId} has no confirmed broker symbol mapping.`,
      };
    }

    if (typeof params.brokerSymbol === 'string' && params.brokerSymbol.trim()) {
      if (params.brokerSymbol.trim().toUpperCase() !== configuredBrokerSym.toUpperCase()) {
        feed.rejectedInvalid += 1;
        return {
          ok: false,
          reason: 'SYMBOL_MISMATCH',
          error: `Broker symbol mismatch: expected ${configuredBrokerSym}, got ${params.brokerSymbol.trim()}.`,
        };
      }
    }

    if (
      typeof params.bid !== 'number' ||
      typeof params.ask !== 'number' ||
      !Number.isFinite(params.bid) ||
      !Number.isFinite(params.ask) ||
      params.bid <= 0 ||
      params.ask <= 0
    ) {
      feed.rejectedInvalid += 1;
      return {
        ok: false,
        reason: 'INVALID_PRICE',
        error: 'bid and ask must be finite positive numbers.',
      };
    }

    if (params.ask < params.bid) {
      feed.rejectedInvalid += 1;
      return {
        ok: false,
        reason: 'INVERTED_QUOTE',
        error: 'ask price cannot be lower than bid price.',
      };
    }

    const nowMs = Date.now();
    const srcMs = params.sourceTimestampMs ?? null;
    if (srcMs === null || typeof srcMs !== 'number' || !Number.isFinite(srcMs) || srcMs <= 0) {
      feed.rejectedInvalid += 1;
      return {
        ok: false,
        reason: 'INVALID_TIMESTAMP',
        error: 'Valid positive UTC Unix epoch millisecond sourceTimestampMs is required.',
      };
    }

    if (srcMs > nowMs + EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS) {
      feed.rejectedInvalid += 1;
      return {
        ok: false,
        reason: 'FUTURE_TIMESTAMP',
        error: `sourceTimestampMs exceeds allowed future skew tolerance (${EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS}ms).`,
      };
    }

    const maxTickAgeMs = getExnessMaxTickAgeMs();
    if (nowMs - srcMs > maxTickAgeMs) {
      feed.rejectedInvalid += 1;
      return {
        ok: false,
        reason: 'STALE_TICK_AGE',
        error: `Tick rejected: sourceTimestampMs exceeds maximum acceptable age (${maxTickAgeMs}ms).`,
      };
    }

    // Per-instrument out-of-order & duplicate protection (never affects other instruments)
    if (feed.lastExnessSourceTsMs !== null && srcMs < feed.lastExnessSourceTsMs) {
      feed.rejectedOutOfOrder += 1;
      return {
        ok: false,
        reason: 'OUT_OF_ORDER',
        error: 'Tick rejected: out-of-order sourceTimestampMs for this instrument.',
      };
    }

    const normalizedTickId =
      params.tickId !== null && params.tickId !== undefined && String(params.tickId).trim()
        ? String(params.tickId).trim()
        : null;
    if (normalizedTickId && feed.recentExnessTickIds.has(normalizedTickId)) {
      feed.rejectedDuplicates += 1;
      return {
        ok: false,
        reason: 'DUPLICATE',
        error: 'Tick rejected: duplicate tickId detected in bounded session replay cache.',
      };
    }

    const decimals = PRICE_SEEDS[feed.instrument.requestedLabel]?.decimals ?? 2;
    const bid = roundTo(params.bid, decimals);
    const ask = roundTo(params.ask, decimals);
    const mid = roundTo((bid + ask) / 2, decimals);
    const hasGenuineTrade =
      typeof params.tradePrice === 'number' &&
      Number.isFinite(params.tradePrice) &&
      params.tradePrice > 0 &&
      typeof params.tradeQty === 'number' &&
      Number.isFinite(params.tradeQty) &&
      params.tradeQty > 0;
    const tradeQty = hasGenuineTrade ? params.tradeQty! : 0;
    const reliableBrokerTickVol =
      typeof params.brokerTickVolume === 'number' &&
      Number.isFinite(params.brokerTickVolume) &&
      params.brokerTickVolume >= 0
        ? params.brokerTickVolume
        : null;

    const dedupKey = `EXNESS|${srcMs}|${bid}|${ask}|${hasGenuineTrade ? params.tradePrice : ''}|${reliableBrokerTickVol ?? ''}`;
    if (feed.recentExnessTickKeys.has(dedupKey)) {
      feed.rejectedDuplicates += 1;
      return {
        ok: false,
        reason: 'DUPLICATE',
        error: 'Tick rejected: duplicate timestamp/quote payload detected in bounded session replay cache.',
      };
    }

    // All validations passed — now safely update per-instrument runtime & state
    const spreadPoints =
      feed.instrument.tickSize > 0
        ? Math.max(0, Math.round((ask - bid) / feed.instrument.tickSize))
        : 0;

    this.gatewayConnected = true;
    feed.exnessBridgeActive = true;
    if (feed.lastUpstreamError && feed.lastUpstreamError.provider !== 'EXNESS_BRIDGE') {
      feed.lastUpstreamError = null;
    }
    if (params.sessionId) {
      feed.exnessSessionId = params.sessionId;
    }
    if (feed.exnessHeartbeatAtMs === null) {
      feed.exnessHeartbeatAtMs = nowMs;
    }
    feed.lastExnessSourceTsMs = srcMs;
    rememberBounded(feed.recentExnessTickKeys, feed.recentExnessTickKeyQueue, dedupKey, EXNESS_REPLAY_CACHE_LIMIT);
    if (normalizedTickId) {
      rememberBounded(feed.recentExnessTickIds, feed.recentExnessTickIdQueue, normalizedTickId, EXNESS_REPLAY_CACHE_LIMIT);
    }
    feed.lastAcceptedSourceTsMs = srcMs;
    feed.lastBid = bid;
    feed.lastAsk = ask;

    const srcName = `Exness Demo Bridge (${feed.instrument.brokerSymbol})`;
    feed.lastQuote = {
      bid,
      ask,
      mid,
      spreadPoints,
      sourceSymbol: feed.instrument.brokerSymbol,
      sourceName: srcName,
      hasSourceTimestamp: true,
      sourceTimestampMs: srcMs,
      serverReceiptMs: nowMs,
      eventType: 'EXNESS_BRIDGE',
    };

    const volumeBasis =
      reliableBrokerTickVol !== null
        ? 'Broker Tick Volume (Exness Demo Bridge)'
        : hasGenuineTrade
          ? 'Broker Trade Volume (Exness Demo Bridge)'
          : 'Quote Update Only (Volume Unavailable — Exness Demo Bridge)';

    const tick = this.recordAndBroadcastTick(feed, {
      providerType: 'EXNESS_BRIDGE',
      eventType: 'EXNESS_BRIDGE',
      sourceSymbol: feed.instrument.brokerSymbol,
      sourceName: srcName,
      providerEventTimeIso: new Date(srcMs).toISOString(),
      hasSourceTimestamp: true,
      sourceTimestampMs: srcMs,
      serverTimeMs: nowMs,
      bid,
      ask,
      mid: hasGenuineTrade ? roundTo(params.tradePrice!, decimals) : mid,
      spreadPoints,
      tradeQty,
      brokerTickVolume: reliableBrokerTickVol,
      quoteOnly: !hasGenuineTrade && reliableBrokerTickVol === null,
      isGenuineTrade: hasGenuineTrade,
      volumeBasis,
      tradeable: true,
      tickId: normalizedTickId ?? undefined,
    });

    return { ok: true, tick };
  }

  /**
   * Backward-compatible wrapper returning MarketTick | null.
   */
  public ingestExternalExnessTick(params: {
    instrumentId: string;
    brokerSymbol?: string;
    environment?: 'DEMO' | 'REAL';
    sessionId?: string;
    requireActiveSession?: boolean;
    bid: number;
    ask: number;
    sourceTimestampMs?: number;
    tradePrice?: number | null;
    tradeQty?: number | null;
    brokerTickVolume?: number | null;
    tickId?: string | number | null;
  }): MarketTick | null {
    const res = this.ingestExternalExnessTickDetailed(params);
    return res.ok ? res.tick : null;
  }

  private recordAndBroadcastTick(
    feed: InstrumentFeedRuntime,
    data: Omit<
      MarketTick,
      | 'seq'
      | 'instrumentId'
      | 'brokerSymbol'
      | 'backendProcessedAtMs'
      | 'providerToBackendDelayMs'
      | 'backendProcessingDelayMs'
    >
  ): MarketTick {
    feed.seq += 1;

    const barSource =
      data.providerType === 'OANDA_V20'
        ? 'OANDA_V20_MID'
        : data.providerType === 'EXNESS_BRIDGE'
          ? 'EXNESS_BRIDGE'
          : 'PUBLIC_PROXY_TRADE';

    // Aggregate genuine price/trade events into cached UTC timeframe series (BOOK_TICKER skipped automatically)
    const gapTimeframes: Timeframe[] = [];
    for (const [tf, bars] of feed.barsByTf.entries()) {
      const agg = aggregateEventIntoBars({
        bars,
        timeframe: tf,
        eventType: data.eventType,
        providerType: data.providerType,
        price: data.mid,
        tradeQty: data.tradeQty,
        sourceTimestampMs: data.sourceTimestampMs,
        barSource,
        brokerTickVolume: data.brokerTickVolume ?? null,
        isGenuineTrade: data.isGenuineTrade ?? false,
      });

      if (agg.finalizedBar) {
        this.emit('candleFinalized', {
          instrumentId: feed.instrument.id,
          timeframe: tf,
          bar: agg.finalizedBar,
          serverTimeMs: data.serverTimeMs,
        });
        if (tf === 'M1' && data.providerType === 'OANDA_V20' && feed.oandaSymbol) {
          this.scheduleM1Reconciliation(feed, agg.finalizedBar);
        }
      }

      if (agg.gapDetectedIntervals > 0) {
        const meta = feed.validatedMetaByTf.get(tf);
        if (meta) {
          meta.missingHistoricalIntervals += agg.gapDetectedIntervals;
        }
        gapTimeframes.push(tf);
      }

      if (agg.action === 'OPENED_NEW' || agg.action === 'UPDATED_EXISTING') {
        computeNormalizedRelativeVolume(bars, tf, data.serverTimeMs);
      }
    }

    // Reconcile gaps from the exact same provider's historical REST endpoint without fabricating bars
    for (const tf of gapTimeframes) {
      void this.ensureHistoricalBars(feed.instrument, tf, 140, true).catch(() => {});
    }

    const backendProcessedAtMs = Date.now();
    // Measure provider-to-backend latency ONLY when provider sent a genuine source timestamp
    const providerToBackendDelayMs =
      data.hasSourceTimestamp && data.sourceTimestampMs !== null
        ? Math.max(0, data.serverTimeMs - data.sourceTimestampMs)
        : null;
    const backendProcessingDelayMs = Math.max(0, backendProcessedAtMs - data.serverTimeMs);

    const tick: MarketTick = {
      seq: feed.seq,
      instrumentId: feed.instrument.id,
      brokerSymbol: feed.instrument.brokerSymbol,
      backendProcessedAtMs,
      providerToBackendDelayMs,
      backendProcessingDelayMs,
      ...data,
    };

    feed.lastTick = tick;
    feed.lastTickReceivedAtMs = tick.serverTimeMs;
    feed.lastProcessedAtMs = backendProcessedAtMs;
    feed.lastBackendProcessingDelayMs = backendProcessingDelayMs;

    if (tick.eventType === 'BOOK_TICKER' || tick.eventType === 'OANDA_PRICE' || tick.eventType === 'EXNESS_BRIDGE') {
      feed.lastQuoteReceiptMs = tick.serverTimeMs;
      feed.totalQuoteEvents += 1;
      feed.quoteTimestamps60s.push(tick.serverTimeMs);
    }

    if (tick.eventType === 'TRADE' || (tick.eventType === 'EXNESS_BRIDGE' && tick.isGenuineTrade)) {
      feed.totalTradeEvents += 1;
      feed.tradeTimestamps60s.push(tick.serverTimeMs);
    }

    if (tick.hasSourceTimestamp && tick.sourceTimestampMs !== null) {
      feed.lastSourceTimestampMs = tick.sourceTimestampMs;
      feed.lastProviderToBackendDelayMs = providerToBackendDelayMs;
    }

    feed.tickTimestamps60s.push(tick.serverTimeMs);
    const cutoff = tick.serverTimeMs - 60000;
    while (feed.tickTimestamps60s.length > 0 && feed.tickTimestamps60s[0] < cutoff) {
      feed.tickTimestamps60s.shift();
    }
    while (feed.quoteTimestamps60s.length > 0 && feed.quoteTimestamps60s[0] < cutoff) {
      feed.quoteTimestamps60s.shift();
    }
    while (feed.tradeTimestamps60s.length > 0 && feed.tradeTimestamps60s[0] < cutoff) {
      feed.tradeTimestamps60s.shift();
    }

    feed.recentTicks.unshift(tick);
    if (feed.recentTicks.length > 40) {
      feed.recentTicks.pop();
    }

    const nextStatus = this.computeInstrumentStatus(feed);
    const prevStatus = feed.lastEmittedStatus;
    feed.lastEmittedStatus = nextStatus;
    if (prevStatus !== nextStatus) {
      this.emit('feedStatus', {
        instrumentId: feed.instrument.id,
        status: nextStatus,
        reason: this.describeStatusReason(feed, nextStatus, backendProcessedAtMs),
        serverTimeMs: backendProcessedAtMs,
        lastTickReceivedAtMs: feed.lastTickReceivedAtMs,
        lastQuoteReceiptMs: feed.lastQuoteReceiptMs,
        lastSourceTimestampMs: feed.lastSourceTimestampMs,
        heartbeatAtMs: this.getHeartbeatAtMs(feed),
        ticksLast60s: feed.tickTimestamps60s.length,
        quoteCount60s: feed.quoteTimestamps60s.length,
        tradeCount60s: feed.tradeTimestamps60s.length,
        oandaStatus: oandaClient.getStatusSummary(),
        thresholds: getFeedThresholds(),
      });
    }

    this.emit('tick', {
      tick,
      ticksLast60s: feed.tickTimestamps60s.length,
      quoteCount60s: feed.quoteTimestamps60s.length,
      tradeCount60s: feed.tradeTimestamps60s.length,
      totalQuoteEvents: feed.totalQuoteEvents,
      totalTradeEvents: feed.totalTradeEvents,
      lastQuote: feed.lastQuote,
      lastTrade: feed.lastTrade,
      heartbeatAtMs: this.getHeartbeatAtMs(feed),
      serverBroadcastAtMs: Date.now(),
    });

    return tick;
  }

  private finalizeExpiredCandles(): void {
    const nowMs = Date.now();
    for (const feed of this.feeds.values()) {
      for (const [tf, bars] of feed.barsByTf.entries()) {
        if (bars.length === 0) continue;
        const lastBar = bars[bars.length - 1];
        const endMs = lastBar.endTimestampMs ?? (lastBar.time + TIMEFRAME_SECONDS[tf]) * 1000;
        if (lastBar.completionStatus !== 'COMPLETED' && nowMs >= endMs) {
          lastBar.completionStatus = 'COMPLETED';
          lastBar.elapsedFraction = 1;
          computeNormalizedRelativeVolume(bars, tf, nowMs);
          this.emit('candleFinalized', {
            instrumentId: feed.instrument.id,
            timeframe: tf,
            bar: { ...lastBar },
            serverTimeMs: nowMs,
          });
          if (tf === 'M1' && this.shouldUseOandaForFeed(feed) && oandaClient.isAuthenticated()) {
            this.scheduleM1Reconciliation(feed, { ...lastBar });
          }
        }
      }
    }
  }

  private scheduleM1Reconciliation(feed: InstrumentFeedRuntime, closedBar: CandleBar): void {
    setTimeout(() => {
      void this.reconcileCandleWithOanda(feed.instrument, 'M1', closedBar).catch(() => {
        // Non-fatal reconciliation check
      });
    }, 2000);
  }

  public async reconcileCandleWithOanda(
    instrument: InstrumentSpec,
    timeframe: Timeframe = 'M1',
    targetLocalBar?: CandleBar
  ): Promise<CandleReconciliationResult | null> {
    const feed = this.feeds.get(instrument.id);
    if (!feed || !feed.oandaSymbol || !oandaClient.isInstrumentEligible(feed.oandaSymbol)) {
      return null;
    }

    const nativeBars = await oandaClient.fetchHistoricalCandles(feed.oandaSymbol, timeframe, 5);
    const localBars = feed.barsByTf.get(timeframe) ?? [];

    const candidateLocal =
      targetLocalBar ??
      [...localBars].reverse().find((b) => b.completionStatus === 'COMPLETED') ??
      localBars[localBars.length - 1];

    if (!candidateLocal) return null;

    const nativeMatch = nativeBars.find((nb) => nb.time === candidateLocal.time);
    if (!nativeMatch) {
      const result: CandleReconciliationResult = {
        checkedAtMs: Date.now(),
        timeframe,
        source: `OANDA v20 (${feed.oandaSymbol})`,
        candleTimeSec: candidateLocal.time,
        localBar: {
          open: candidateLocal.open,
          high: candidateLocal.high,
          low: candidateLocal.low,
          close: candidateLocal.close,
          volume: candidateLocal.volume,
        },
        maxPriceDiff: 0,
        matched: false,
        note: 'Native OANDA bar for this minute is not yet returned by REST endpoint.',
      };
      feed.reconciliation = result;
      return result;
    }

    const diffO = Math.abs(candidateLocal.open - nativeMatch.open);
    const diffH = Math.abs(candidateLocal.high - nativeMatch.high);
    const diffL = Math.abs(candidateLocal.low - nativeMatch.low);
    const diffC = Math.abs(candidateLocal.close - nativeMatch.close);
    const maxDiff = Math.max(diffO, diffH, diffL, diffC);
    const tol = instrument.tickSize * 2;
    const matched = maxDiff <= tol;

    const result: CandleReconciliationResult = {
      checkedAtMs: Date.now(),
      timeframe,
      source: `OANDA v20 (${feed.oandaSymbol})`,
      candleTimeSec: candidateLocal.time,
      localBar: {
        open: candidateLocal.open,
        high: candidateLocal.high,
        low: candidateLocal.low,
        close: candidateLocal.close,
        volume: candidateLocal.volume,
      },
      nativeBar: {
        open: nativeMatch.open,
        high: nativeMatch.high,
        low: nativeMatch.low,
        close: nativeMatch.close,
        volume: nativeMatch.volume,
      },
      maxPriceDiff: roundTo(maxDiff, PRICE_SEEDS[instrument.requestedLabel]?.decimals ?? 5),
      matched,
      note: matched
        ? `Local ${timeframe} midpoint candle matches OANDA native endpoint within ${tol} tolerance.`
        : `Max OHLC variance ${maxDiff.toFixed(5)} vs OANDA native midpoint candle (stream cadence <= 4/sec).`,
    };
    feed.reconciliation = result;
    return result;
  }

  private getHeartbeatAtMs(feed: InstrumentFeedRuntime): number | null {
    if (feed.exnessBridgeActive) {
      // Strictly independent of OANDA and Binance heartbeats
      return feed.exnessHeartbeatAtMs ?? this.exnessDemoHeartbeatAtMs;
    }
    if (this.shouldUseOandaForFeed(feed)) {
      return oandaClient.getStatusSummary().lastHeartbeatAtMs;
    }
    return this.binanceLastHeartbeatMs;
  }

  public computeInstrumentStatus(feed: InstrumentFeedRuntime): FeedStatus {
    if (feed.instrument.status !== 'Active' || !isChecklistComplete(feed.instrument)) {
      return 'DISCONNECTED';
    }

    const nowMs = Date.now();
    const freshMs = getFreshThresholdMs();
    const delayedMs = getDelayedThresholdMs();
    const timeoutMs = getHeartbeatTimeoutMs();

    // Independent Exness MT5 bridge feed health evaluation (never depends on Binance/OANDA)
    if (feed.exnessBridgeActive) {
      const hb = feed.exnessHeartbeatAtMs ?? this.exnessDemoHeartbeatAtMs;
      if (hb === null || nowMs - hb > timeoutMs) {
        return 'DISCONNECTED';
      }
      // Heartbeat alone NEVER makes feed FRESH — genuine tick age decides health
      if (feed.lastExnessSourceTsMs === null) {
        return 'DELAYED';
      }
      const genuineAgeMs = Math.max(0, nowMs - feed.lastExnessSourceTsMs);
      if (genuineAgeMs > delayedMs) return 'STALE';
      if (genuineAgeMs > freshMs) return 'DELAYED';
      return 'FRESH';
    }

    if (!this.chartObservationEnabled) return 'DISCONNECTED';

    const useOanda = this.shouldUseOandaForFeed(feed);
    if (useOanda) {
      const oStatus = oandaClient.getStatusSummary();
      if (oStatus.connectionState === 'RECONNECTING' || oStatus.connectionState === 'AUTHENTICATING') {
        return 'RECONNECTING';
      }
      if (!oStatus.authenticated || !oStatus.streamConnected) {
        return 'DISCONNECTED';
      }
    } else if (!this.binanceConnected || (this.isBinanceCircuitOpen() && this.binanceCircuitCode === 'UPSTREAM_RESTRICTED')) {
      return 'DISCONNECTED';
    }

    if (feed.lastSourceTimestampMs === null && feed.lastQuoteReceiptMs === null) {
      return 'DELAYED';
    }

    const heartbeatAt = this.getHeartbeatAtMs(feed);
    if (heartbeatAt !== null && nowMs - heartbeatAt > timeoutMs) {
      return 'DISCONNECTED';
    }

    // Measure genuine source event age (TRADE / OANDA_PRICE).
    const genuineAgeMs =
      feed.lastSourceTimestampMs !== null ? Math.max(0, nowMs - feed.lastSourceTimestampMs) : null;
    const quoteAgeMs =
      feed.lastQuoteReceiptMs !== null ? Math.max(0, nowMs - feed.lastQuoteReceiptMs) : null;

    if (!useOanda && quoteAgeMs !== null && quoteAgeMs > timeoutMs && (genuineAgeMs === null || genuineAgeMs > timeoutMs)) {
      return 'DISCONNECTED';
    }

    const effectiveAgeMs = genuineAgeMs ?? quoteAgeMs ?? 0;
    if (effectiveAgeMs > delayedMs) return 'STALE';
    if (effectiveAgeMs > freshMs) return 'DELAYED';
    // Even if last quote was recent, if no genuine trade has arrived yet on a trade-based source, cannot be FRESH
    if (genuineAgeMs === null) return 'DELAYED';
    return 'FRESH';
  }

  private describeStatusReason(feed: InstrumentFeedRuntime, status: FeedStatus, nowMs: number): string {
    if (feed.exnessBridgeActive) {
      const hb = feed.exnessHeartbeatAtMs ?? this.exnessDemoHeartbeatAtMs;
      if (status === 'DISCONNECTED') {
        return hb === null
          ? 'Exness DEMO bridge heartbeat missing or MT5 terminal disconnected'
          : `Exness DEMO bridge heartbeat timed out (> ${getHeartbeatTimeoutMs() / 1000}s)`;
      }
      if (feed.lastExnessSourceTsMs === null) {
        return 'Exness DEMO bridge connected; awaiting first genuine timestamped tick';
      }
      const ageMs = Math.max(0, nowMs - feed.lastExnessSourceTsMs);
      if (status === 'FRESH') return `Genuine Exness tick age ${ageMs}ms (<= ${getFreshThresholdMs()}ms)`;
      if (status === 'DELAYED') return `Genuine Exness tick age ${ageMs}ms (> ${getFreshThresholdMs()}ms threshold)`;
      return `Genuine Exness tick age ${Math.round(ageMs / 100) / 10}s (> ${getDelayedThresholdMs() / 1000}s stale threshold)`;
    }

    const useOanda = this.shouldUseOandaForFeed(feed);
    const oStatus = oandaClient.getStatusSummary();
    if (status === 'DISCONNECTED') {
      if (!this.chartObservationEnabled) return 'Chart observation feed paused by owner';
      if (useOanda && oStatus.errorMessage) return oStatus.errorMessage;
      if (useOanda && !oStatus.streamConnected) return `OANDA stream ${oStatus.connectionState.toLowerCase()}`;
      if (!useOanda && this.isBinanceCircuitOpen() && this.binanceCircuitCode === 'UPSTREAM_RESTRICTED') {
        return (
          this.binanceCircuitLastError?.message ||
          'Binance Spot public proxy restricted access (HTTP 451). Configure an authorized provider.'
        );
      }
      if (!this.binanceConnected) return 'Upstream market stream disconnected';
      return 'Stream unavailable or heartbeat timeout';
    }
    if (status === 'RECONNECTING') {
      return oStatus.errorMessage || 'Reconnecting upstream stream with backoff';
    }
    const refTs = feed.lastSourceTimestampMs;
    const ageMs = refTs !== null ? Math.max(0, nowMs - refTs) : null;
    if (status === 'FRESH') {
      return ageMs !== null
        ? `Genuine event age ${ageMs}ms (<= ${getFreshThresholdMs()}ms)`
        : 'Fresh';
    }
    if (status === 'DELAYED') {
      return ageMs !== null
        ? `Genuine event age ${ageMs}ms (> ${getFreshThresholdMs()}ms threshold)`
        : 'Awaiting first timestamped trade/price event';
    }
    return ageMs !== null
      ? `Genuine event age ${Math.round(ageMs / 100) / 10}s (> ${getDelayedThresholdMs() / 1000}s stale threshold)`
      : 'Stale price feed';
  }

  private evaluateStaleStates(): void {
    const nowMs = Date.now();
    for (const feed of this.feeds.values()) {
      const cutoff = nowMs - 60000;
      while (feed.tickTimestamps60s.length > 0 && feed.tickTimestamps60s[0] < cutoff) {
        feed.tickTimestamps60s.shift();
      }
      while (feed.quoteTimestamps60s.length > 0 && feed.quoteTimestamps60s[0] < cutoff) {
        feed.quoteTimestamps60s.shift();
      }
      while (feed.tradeTimestamps60s.length > 0 && feed.tradeTimestamps60s[0] < cutoff) {
        feed.tradeTimestamps60s.shift();
      }

      const nextStatus = this.computeInstrumentStatus(feed);
      if (nextStatus !== feed.lastEmittedStatus) {
        feed.lastEmittedStatus = nextStatus;
        this.emit('feedStatus', {
          instrumentId: feed.instrument.id,
          status: nextStatus,
          reason: this.describeStatusReason(feed, nextStatus, nowMs),
          serverTimeMs: nowMs,
          lastTickReceivedAtMs: feed.lastTickReceivedAtMs,
          lastQuoteReceiptMs: feed.lastQuoteReceiptMs,
          lastSourceTimestampMs: feed.lastSourceTimestampMs,
          heartbeatAtMs: this.getHeartbeatAtMs(feed),
          ticksLast60s: feed.tickTimestamps60s.length,
          quoteCount60s: feed.quoteTimestamps60s.length,
          tradeCount60s: feed.tradeTimestamps60s.length,
          oandaStatus: oandaClient.getStatusSummary(),
          thresholds: getFeedThresholds(),
        });
      }
    }
  }

  public async ensureHistoricalBars(
    instrument: InstrumentSpec,
    timeframe: Timeframe,
    limit = 140,
    forceRefresh = false
  ): Promise<CandleBar[]> {
    let feed = this.feeds.get(instrument.id);
    if (!feed) {
      this.syncInstruments([instrument], this.gatewayConnected, this.chartObservationEnabled);
      feed = this.feeds.get(instrument.id)!;
    }

    if (instrument.status !== 'Active' || !isChecklistComplete(instrument)) {
      return [];
    }

    // Do not fetch OANDA or public-exchange proxy candles for CABNEXA charts.
    // The MT5 bridge currently supplies genuine DEMO ticks; these are aggregated
    // locally into candles. Historical backfill is intentionally unavailable
    // until a verified Exness-native history route is implemented.
    if (!feed.exnessBridgeActive) {
      return feed.barsByTf.get(timeframe)?.slice(-limit) ?? [];
    }
    const cachedExnessBars = feed.barsByTf.get(timeframe);
    if (cachedExnessBars?.length) {
      computeNormalizedRelativeVolume(cachedExnessBars, timeframe);
      return cachedExnessBars.slice(-limit);
    }
    return [];

    const useOanda = this.shouldUseOandaForFeed(feed);
    const tfSec = TIMEFRAME_SECONDS[timeframe];
    const currentBucket = Math.floor(Math.floor(Date.now() / 1000) / tfSec) * tfSec;
    const existing = feed.barsByTf.get(timeframe);
    const meta = feed.validatedMetaByTf.get(timeframe);

    if (!forceRefresh && existing && existing.length >= Math.min(limit, 30) && meta) {
      const last = existing[existing.length - 1];
      if (currentBucket - last.time <= tfSec) {
        computeNormalizedRelativeVolume(existing, timeframe);
        return existing.slice(-limit);
      }
    }

    let rawBars: CandleBar[] = [];
    const fetchLimit = Math.max(limit, 140);
    const is24x7 = instrument.assetClass === 'Crypto';

    if (useOanda) {
      if (
        !oandaClient.isAuthenticated() ||
        !feed.oandaSymbol ||
        !oandaClient.isInstrumentEligible(feed.oandaSymbol)
      ) {
        const oStatus = oandaClient.getStatusSummary();
        const oandaErr = new UpstreamMarketDataError({
          code: 'UPSTREAM_UNAVAILABLE',
          provider: 'OANDA_V20',
          providerLabel: 'OANDA v20',
          symbol: feed.oandaSymbol ?? instrument.requestedLabel,
          httpStatus: null,
          retryable: false,
          circuitOpen: false,
          message:
            sanitizeUpstreamErrorMessage(oStatus.errorMessage, '') ||
            `OANDA v20 data unavailable for ${instrument.requestedLabel} (${oStatus.connectionState}).`,
          remediation: 'Verify OANDA v20 credentials and instrument eligibility in backend environment settings.',
        });
        feed.lastUpstreamError = oandaErr.toMetadata();
        throw oandaErr;
      }
      try {
        rawBars = (await oandaClient.fetchHistoricalCandles(feed.oandaSymbol, timeframe, fetchLimit)).map(
          (b) => ({
            ...b,
            volumeSourceType: 'BROKER_TICK_VOLUME' as const,
            volumeAvailable: true,
            brokerTickVolume: b.volume,
            exchangeVolume: null,
          })
        );
        feed.lastUpstreamError = null;
      } catch (err) {
        const typedErr = classifyUpstreamException({
          err,
          provider: 'OANDA_V20',
          providerLabel: 'OANDA v20',
          symbol: feed.oandaSymbol,
        });
        feed.lastUpstreamError = typedErr.toMetadata();
        throw typedErr;
      }
    } else {
      const mapping = feed.mapping;
      if (!mapping) return [];

      const nowMs = Date.now();
      if (this.isBinanceCircuitOpen(nowMs) && this.binanceCircuitLastError) {
        const retryAfterMs =
          this.binanceCircuitNextRetryAtMs !== null
            ? Math.max(0, this.binanceCircuitNextRetryAtMs - nowMs)
            : null;
        const retryAtIso =
          this.binanceCircuitNextRetryAtMs !== null
            ? new Date(this.binanceCircuitNextRetryAtMs).toISOString()
            : null;
        const circuitErr = new UpstreamMarketDataError({
          code: this.binanceCircuitLastError.code,
          provider: 'BINANCE_SPOT',
          providerLabel: 'Binance Spot (Public Proxy)',
          symbol: mapping.sourceSymbol,
          httpStatus: this.binanceCircuitLastError.httpStatus,
          retryable: this.binanceCircuitLastError.retryable,
          circuitOpen: true,
          retryAfterMs,
          retryAtIso,
          message: `${this.binanceCircuitLastError.message} Request skipped while cooldown is active.`,
          remediation: this.binanceCircuitLastError.remediation,
        });
        feed.lastUpstreamError = circuitErr.toMetadata();
        throw circuitErr;
      }

      const interval = BINANCE_INTERVAL[timeframe];
      const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(
        mapping.sourceSymbol
      )}&interval=${encodeURIComponent(interval)}&limit=${fetchLimit}`;

      let res: Response;
      try {
        res = await fetch(url, { signal: AbortSignal.timeout(UPSTREAM_KLINES_TIMEOUT_MS) });
      } catch (err) {
        const typedErr = classifyUpstreamException({
          err,
          provider: 'BINANCE_SPOT',
          providerLabel: 'Binance Spot (Public Proxy)',
          symbol: mapping.sourceSymbol,
        });
        feed.lastUpstreamError = typedErr.toMetadata();
        throw typedErr;
      }

      if (!res.ok) {
        let rawBody: string | null = null;
        try {
          rawBody = await res.text();
        } catch {
          rawBody = null;
        }
        const classified = classifyUpstreamHttpError({
          provider: 'BINANCE_SPOT',
          providerLabel: 'Binance Spot (Public Proxy)',
          symbol: mapping.sourceSymbol,
          httpStatus: res.status,
          rawBody,
          retryAfterHeader: res.headers.get('retry-after'),
        });
        const finalErr =
          classified.code === 'UPSTREAM_RESTRICTED' || classified.code === 'UPSTREAM_RATE_LIMITED'
            ? this.tripBinanceCircuitBreaker(classified)
            : classified;
        feed.lastUpstreamError = finalErr.toMetadata();
        throw finalErr;
      }

      let rawKlines: Array<
        [number, string, string, string, string, string, number, string, number, ...unknown[]]
      >;
      try {
        const parsed = await res.json();
        if (!Array.isArray(parsed)) {
          throw new Error('Unexpected non-array klines response.');
        }
        rawKlines = parsed as Array<
          [number, string, string, string, string, string, number, string, number, ...unknown[]]
        >;
      } catch {
        const badRespErr = new UpstreamMarketDataError({
          code: 'UPSTREAM_BAD_RESPONSE',
          provider: 'BINANCE_SPOT',
          providerLabel: 'Binance Spot (Public Proxy)',
          symbol: mapping.sourceSymbol,
          httpStatus: res.status,
          retryable: true,
          circuitOpen: false,
          message: `Binance Spot (Public Proxy) returned a malformed candle payload for ${mapping.sourceSymbol}.`,
          remediation: 'Retry shortly or configure an authorized market-data provider.',
        });
        feed.lastUpstreamError = badRespErr.toMetadata();
        throw badRespErr;
      }

      this.clearBinanceCircuitBreakerIfClosedOrRecovered();
      feed.lastUpstreamError = null;

      const parsedNowMs = Date.now();
      rawBars = rawKlines.map((k) => {
        const timeSec = Math.floor(k[0] / 1000);
        const startMs = timeSec * 1000;
        const endMs = (timeSec + tfSec) * 1000;
        const vol = roundTo(Number(k[5]), 6);
        const numTrades = typeof k[8] === 'number' ? k[8] : undefined;
        return {
          time: timeSec,
          startTimestampMs: startMs,
          endTimestampMs: endMs,
          open: roundTo(Number(k[1]), mapping.decimals),
          high: roundTo(Number(k[2]), mapping.decimals),
          low: roundTo(Number(k[3]), mapping.decimals),
          close: roundTo(Number(k[4]), mapping.decimals),
          volume: vol,
          volumeSourceType: 'EXCHANGE_TRADE_VOLUME' as const,
          volumeAvailable: true,
          exchangeVolume: vol,
          brokerTickVolume: null,
          tradeCount: numTrades,
          source: 'PUBLIC_PROXY_TRADE',
          priceComponent: 'TRADE',
          completionStatus: endMs <= parsedNowMs ? 'COMPLETED' : 'FORMING',
        };
      });
    }

    // Merge genuine last trade/broker price if it belongs to active or newly-started UTC interval
    const lastPriceEventTs = useOanda
      ? feed.lastTick?.sourceTimestampMs ?? null
      : feed.lastTrade?.sourceTimestampMs ?? null;
    const lastPriceVal = useOanda
      ? feed.lastTick?.mid ?? null
      : feed.lastTrade?.price ?? null;

    if (lastPriceEventTs !== null && lastPriceVal !== null && rawBars.length > 0) {
      const tickBucket = Math.floor(Math.floor(lastPriceEventTs / 1000) / tfSec) * tfSec;
      const last = rawBars[rawBars.length - 1];
      if (tickBucket === last.time) {
        last.high = Math.max(last.high, lastPriceVal);
        last.low = Math.min(last.low, lastPriceVal);
        last.close = lastPriceVal;
        last.completionStatus =
          (last.endTimestampMs ?? (last.time + tfSec) * 1000) > Date.now()
            ? 'FORMING'
            : 'COMPLETED';
      } else if (tickBucket > last.time) {
        last.completionStatus = 'COMPLETED';
        const initialVol = useOanda ? 1 : feed.lastTrade?.qty ?? 0;
        rawBars.push({
          time: tickBucket,
          startTimestampMs: tickBucket * 1000,
          endTimestampMs: (tickBucket + tfSec) * 1000,
          open: lastPriceVal,
          high: lastPriceVal,
          low: lastPriceVal,
          close: lastPriceVal,
          volume: initialVol,
          volumeSourceType: useOanda ? 'BROKER_TICK_VOLUME' : 'EXCHANGE_TRADE_VOLUME',
          volumeAvailable: true,
          exchangeVolume: useOanda ? null : initialVol,
          brokerTickVolume: useOanda ? 1 : null,
          tradeCount: useOanda ? 0 : 1,
          tickCount: 1,
          source: useOanda ? 'OANDA_V20_MID' : 'PUBLIC_PROXY_TRADE',
          priceComponent: useOanda ? 'MID' : 'TRADE',
          completionStatus: 'FORMING',
        });
      }
    }

    const validated = validateAndNormalizeBars(rawBars, timeframe, is24x7);
    computeNormalizedRelativeVolume(validated.bars, timeframe);
    feed.barsByTf.set(timeframe, validated.bars);
    feed.validatedMetaByTf.set(timeframe, {
      missingHistoricalIntervals: validated.missingHistoricalIntervals,
      candleOrderingValid: validated.candleOrderingValid,
      duplicateCandlesRemoved: validated.duplicateCandlesRemoved,
      syncedAtMs: Date.now(),
    });

    return validated.bars.slice(-limit);
  }

  public getTelemetry(instrument: InstrumentSpec, timeframe: Timeframe = 'M1'): FeedTelemetry {
    const feed = this.feeds.get(instrument.id);
    const mapping = feed?.mapping ?? SOURCE_SYMBOL_MAP[instrument.requestedLabel] ?? null;
    const oandaSymbol = feed?.oandaSymbol ?? OANDA_INSTRUMENT_MAP[instrument.requestedLabel] ?? null;
    const oStatus = oandaClient.getStatusSummary();
    const oandaEligible = Boolean(oandaSymbol && oandaClient.isInstrumentEligible(oandaSymbol));
    const useOanda = feed ? this.shouldUseOandaForFeed(feed) : false;

    const nowMs = Date.now();
    if (feed) {
      const cutoff = nowMs - 60000;
      while (feed.tickTimestamps60s.length > 0 && feed.tickTimestamps60s[0] < cutoff) {
        feed.tickTimestamps60s.shift();
      }
      while (feed.quoteTimestamps60s.length > 0 && feed.quoteTimestamps60s[0] < cutoff) {
        feed.quoteTimestamps60s.shift();
      }
      while (feed.tradeTimestamps60s.length > 0 && feed.tradeTimestamps60s[0] < cutoff) {
        feed.tradeTimestamps60s.shift();
      }
    }

    const status = feed ? this.computeInstrumentStatus(feed) : 'DISCONNECTED';
    const providerType: FeedTelemetry['providerType'] = feed?.exnessBridgeActive
      ? 'EXNESS_BRIDGE'
      : useOanda
        ? 'OANDA_V20'
        : 'PUBLIC_PROXY';

    const dataClassification: FeedTelemetry['dataClassification'] =
      providerType === 'EXNESS_BRIDGE'
        ? 'EXNESS_BROKER'
        : providerType === 'OANDA_V20'
          ? 'OANDA_REFERENCE'
          : 'PROXY_DATA';

    const isProxyData = dataClassification === 'PROXY_DATA';
    const proxyWarningLabel = isProxyData ? 'PROXY DATA — NOT BROKER DATA' : null;

    const envLabel = oStatus.environment === 'live' ? 'Live' : 'Practice';
    const actualSource = feed?.exnessBridgeActive
      ? `Exness Demo Bridge (${instrument.brokerSymbol})`
      : useOanda
        ? oStatus.streamConnected
          ? `OANDA v20 ${envLabel} (${oandaSymbol})`
          : `OANDA v20 ${envLabel} (${oandaSymbol}) — ${oStatus.connectionState}`
        : oStatus.configured && oStatus.authenticated && oandaSymbol && !oandaEligible
          ? `${mapping?.proxyDisplayLabel ?? 'PROXY'} (${oandaSymbol} Ineligible on OANDA)`
          : mapping
            ? `${mapping.proxyDisplayLabel}`
            : 'No Upstream Feed Mapped (Unverified Instrument)';

    const chartReferenceLabel =
      providerType === 'OANDA_V20'
        ? `OANDA v20 ${envLabel} (${oandaSymbol}) · Midpoint Reference`
        : providerType === 'EXNESS_BRIDGE'
          ? `Exness Demo Bridge (${instrument.brokerSymbol})`
          : mapping
            ? `${mapping.proxyDisplayLabel} · PROXY DATA — NOT BROKER DATA`
            : 'Unmapped Instrument';

    const exnessConnected = Boolean(feed?.exnessBridgeActive);
    const executionBrokerLabel = exnessConnected
      ? `Exness Demo Bridge: CONNECTED (${instrument.brokerSymbol})`
      : `EXNESS BRIDGE: DISCONNECTED (${instrument.brokerSymbol} unverified)`;

    const genuineSourceAgeMs =
      feed?.lastSourceTimestampMs !== null && feed?.lastSourceTimestampMs !== undefined
        ? Math.max(0, nowMs - feed.lastSourceTimestampMs)
        : null;
    const refTs = feed?.lastSourceTimestampMs ?? feed?.lastQuoteReceiptMs ?? null;
    const lastDataAgeMs = refTs !== null ? Math.max(0, nowMs - refTs) : null;
    const tfMeta = feed?.validatedMetaByTf.get(timeframe);

    const heartbeatAtMs = feed ? this.getHeartbeatAtMs(feed) : this.binanceLastHeartbeatMs;
    const heartbeatAgeMs = heartbeatAtMs !== null ? Math.max(0, nowMs - heartbeatAtMs) : null;

    const latestExnessTick = providerType === 'EXNESS_BRIDGE' ? feed?.lastTick : null;
    const exnessHasBrokerTickVol =
      latestExnessTick?.brokerTickVolume !== null && latestExnessTick?.brokerTickVolume !== undefined;
    const volumeSourceType: VolumeSourceType =
      providerType === 'OANDA_V20'
        ? 'BROKER_TICK_VOLUME'
        : providerType === 'EXNESS_BRIDGE'
          ? exnessHasBrokerTickVol
            ? 'BROKER_TICK_VOLUME'
            : latestExnessTick?.isGenuineTrade
              ? 'EXCHANGE_TRADE_VOLUME'
              : 'UNAVAILABLE'
          : mapping
            ? 'EXCHANGE_TRADE_VOLUME'
            : 'UNAVAILABLE';

    const volumeAvailable =
      volumeSourceType === 'EXCHANGE_TRADE_VOLUME'
        ? providerType === 'EXNESS_BRIDGE'
          ? Boolean(latestExnessTick?.isGenuineTrade)
          : Boolean(feed?.lastTrade || (feed?.barsByTf.get(timeframe)?.length ?? 0) > 0)
        : volumeSourceType === 'BROKER_TICK_VOLUME';

    return {
      providerType,
      dataClassification,
      isProxyData,
      proxyWarningLabel,
      actualSource,
      chartReferenceLabel,
      executionBrokerLabel,
      exnessBridgeConnected: exnessConnected,
      upstreamConnected:
        providerType === 'EXNESS_BRIDGE'
          ? Boolean(heartbeatAtMs !== null && nowMs - heartbeatAtMs <= getHeartbeatTimeoutMs())
          : useOanda
            ? oStatus.streamConnected
            : this.binanceConnected,
      oandaStatus: oStatus,
      oandaInstrumentEligible: oandaEligible,
      oandaSymbol,
      feedStatus: status,
      lastQuote: feed?.lastQuote ?? null,
      lastTrade: feed?.lastTrade ?? null,
      quoteCount60s: feed?.quoteTimestamps60s.length ?? 0,
      tradeCount60s: feed?.tradeTimestamps60s.length ?? 0,
      totalQuoteEvents: feed?.totalQuoteEvents ?? 0,
      totalTradeEvents: feed?.totalTradeEvents ?? 0,
      volumeSourceType,
      volumeAvailable,
      lastTickReceivedAtMs: feed?.lastTickReceivedAtMs ?? null,
      lastQuoteReceiptMs: feed?.lastQuoteReceiptMs ?? null,
      lastSourceTimestampMs: feed?.lastSourceTimestampMs ?? null,
      lastGenuineSourceEventAgeMs: genuineSourceAgeMs,
      lastProcessedAtMs: feed?.lastProcessedAtMs ?? null,
      lastDataAgeMs,
      lastProviderToBackendDelayMs: feed?.lastProviderToBackendDelayMs ?? null,
      lastBackendProcessingDelayMs: feed?.lastBackendProcessingDelayMs ?? null,
      heartbeatAtMs,
      heartbeatAgeMs,
      ticksLast60s: feed?.tickTimestamps60s.length ?? 0,
      freshThresholdMs: getFreshThresholdMs(),
      delayedThresholdMs: getDelayedThresholdMs(),
      staleThresholdMs: getDelayedThresholdMs(),
      disconnectThresholdMs: getHeartbeatTimeoutMs(),
      candlePriceBasis: providerType === 'PUBLIC_PROXY' ? 'EXCHANGE_TRADE' : 'MIDPOINT',
      missingHistoricalIntervals: tfMeta?.missingHistoricalIntervals ?? 0,
      candleOrderingValid: tfMeta?.candleOrderingValid ?? true,
      duplicateCandlesRemoved: tfMeta?.duplicateCandlesRemoved ?? 0,
      rejectedDuplicates: feed?.rejectedDuplicates ?? 0,
      rejectedOutOfOrder: feed?.rejectedOutOfOrder ?? 0,
      rejectedInvalid: feed?.rejectedInvalid ?? 0,
      reconciliation: feed?.reconciliation ?? null,
      lastUpstreamError: (() => {
        const expectedProvider =
          providerType === 'EXNESS_BRIDGE'
            ? 'EXNESS_BRIDGE'
            : providerType === 'OANDA_V20'
              ? 'OANDA_V20'
              : 'BINANCE_SPOT';
        const scopedFeedError =
          feed?.lastUpstreamError && feed.lastUpstreamError.provider === expectedProvider
            ? feed.lastUpstreamError
            : null;
        if (scopedFeedError) return scopedFeedError;
        if (providerType === 'PUBLIC_PROXY' && this.isBinanceCircuitOpen(nowMs)) {
          return this.binanceCircuitLastError;
        }
        return null;
      })(),
      recentTicks: feed ? [...feed.recentTicks] : [],
    };
  }

  public async getAggregatedSeriesAsync(
    instrument: InstrumentSpec,
    timeframe: Timeframe,
    limit = 140
  ): Promise<{
    bars: CandleBar[];
    latestTick: MarketTick | null;
    lastSeq: number;
    serverTimeIso: string;
    serverTimeMs: number;
    volumeSource: string;
    dataGaps: number;
    isStale: boolean;
    telemetry: FeedTelemetry;
  }> {
    const bars = await this.ensureHistoricalBars(instrument, timeframe, limit);
    if (bars.length > 0) {
      computeNormalizedRelativeVolume(bars, timeframe);
    }

    const feed = this.feeds.get(instrument.id);
    const telemetry = this.getTelemetry(instrument, timeframe);
    const nowMs = Date.now();

    const volumeSource = telemetry.exnessBridgeConnected
      ? 'Broker Tick Volume (Exness Demo Bridge)'
      : telemetry.providerType === 'OANDA_V20'
        ? `Broker Tick Volume (OANDA v20 ${telemetry.oandaStatus.environment === 'live' ? 'Live' : 'Practice'})`
        : feed?.mapping?.volumeBasis ?? 'Volume Unavailable';

    return {
      bars,
      latestTick: feed?.lastTick ?? null,
      lastSeq: feed?.seq ?? 0,
      serverTimeIso: new Date(nowMs).toISOString(),
      serverTimeMs: nowMs,
      volumeSource,
      dataGaps: telemetry.missingHistoricalIntervals,
      isStale: telemetry.feedStatus !== 'FRESH',
      telemetry,
    };
  }

  public getCachedSeries(
    instrument: InstrumentSpec,
    timeframe: Timeframe,
    limit = 140
  ): {
    bars: CandleBar[];
    latestTick: MarketTick | null;
    lastSeq: number;
    serverTimeIso: string;
    serverTimeMs: number;
    volumeSource: string;
    dataGaps: number;
    isStale: boolean;
    telemetry: FeedTelemetry;
  } {
    const feed = this.feeds.get(instrument.id);
    const bars = feed?.barsByTf.get(timeframe)?.slice(-limit) ?? [];
    if (bars.length > 0) {
      computeNormalizedRelativeVolume(bars, timeframe);
    }
    const telemetry = this.getTelemetry(instrument, timeframe);
    const nowMs = Date.now();

    const volumeSource = telemetry.exnessBridgeConnected
      ? 'Broker Tick Volume (Exness Demo Bridge)'
      : telemetry.providerType === 'OANDA_V20'
        ? `Broker Tick Volume (OANDA v20 ${telemetry.oandaStatus.environment === 'live' ? 'Live' : 'Practice'})`
        : feed?.mapping?.volumeBasis ?? 'Volume Unavailable';

    return {
      bars,
      latestTick: feed?.lastTick ?? null,
      lastSeq: feed?.seq ?? 0,
      serverTimeIso: new Date(nowMs).toISOString(),
      serverTimeMs: nowMs,
      volumeSource,
      dataGaps: telemetry.missingHistoricalIntervals,
      isStale: telemetry.feedStatus !== 'FRESH',
      telemetry,
    };
  }

  public getLastSeq(instrumentId: string): number {
    return this.feeds.get(instrumentId)?.seq ?? 0;
  }
}

export const marketFeedHub = new MarketDataFeedHub();
