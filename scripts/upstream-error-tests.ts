import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import type { WebSocket } from 'ws';
import {
  BINANCE_RATE_LIMIT_MAX_BACKOFF_MS,
  BINANCE_RATE_LIMIT_MIN_BACKOFF_MS,
  BINANCE_RESTRICTED_BASE_BACKOFF_MS,
  BINANCE_RESTRICTED_MAX_BACKOFF_MS,
  UpstreamMarketDataError,
  classifyUpstreamException,
  classifyUpstreamHttpError,
  marketFeedHub,
  sanitizeUpstreamErrorMessage,
  validateAndNormalizeBars,
} from '../server/marketFeed.ts';
import { oandaClient } from '../server/oandaClient.ts';
import {
  applyChartFetchFailure,
  applyChartFetchSuccess,
  deriveFeedUnavailableView,
  extractUpstreamErrorFromPayload,
  formatFeedStatusLabel,
  sanitizeValidChartBars,
} from '../src/utils/chartFeedState.ts';
import type { CandleBar, InstrumentSpec, Timeframe, UpstreamErrorMetadata } from '../src/types/cabnexa.ts';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}:`, err instanceof Error ? err.message : err);
  }
}

class MockBinanceWebSocket extends EventEmitter {
  public url: string;
  public readyState = 1; // OPEN
  public closed = false;
  public terminated = false;

  constructor(url: string) {
    super();
    this.url = url;
  }

  ping(): void {
    // no-op
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.readyState = 3;
    this.emit('close');
  }
}

function makeInstrument(overrides: Partial<InstrumentSpec> = {}): InstrumentSpec {
  return {
    id: overrides.id ?? 'test-gold-451',
    requestedLabel: overrides.requestedLabel ?? 'GOLD/USD',
    brokerSymbol: overrides.brokerSymbol ?? 'XAUUSDm',
    assetClass: overrides.assetClass ?? 'Metals',
    status: 'Active',
    contractSize: 100,
    minLot: 0.01,
    maxLot: 20,
    lotStep: 0.01,
    tickSize: 0.01,
    tickValueUsd: 1,
    profitCurrency: 'USD',
    volumeBasis: 'PAXGUSDT — GOLD PROXY',
    typicalSpreadPoints: 18,
    maxAllowedSpreadPoints: 35,
    sessions: '24/5',
    allowedTimeframes: ['M1', 'M5', 'M15', 'H1'],
    checklist: {
      brokerSymbolVerified: true,
      contractSpecsKnown: true,
      sessionsAndSpreadsKnown: true,
      marketDataAndVolumeIdentified: true,
      strategyTimeframeConfigured: true,
      historicalDataAvailable: true,
    },
  };
}

function makeSampleKline(timeMs: number, close = '3633.48') {
  const openNum = 3632.46;
  const closeNum = Number(close);
  const highStr = Math.max(3634.0, openNum, closeNum).toFixed(2);
  const lowStr = Math.min(3632.0, openNum, closeNum).toFixed(2);
  return [
    timeMs,
    '3632.46',
    highStr,
    lowStr,
    close,
    '1.2500',
    timeMs + 899_999,
    '4541.85',
    42,
    '0.6250',
    '2270.92',
    '0',
  ];
}

function makeKlinesResponse(nowMs: number, count = 5) {
  const bucketMs = Math.floor(nowMs / 900_000) * 900_000;
  const bars = Array.from({ length: count }, (_, i) =>
    makeSampleKline(bucketMs - (count - 1 - i) * 900_000, (3630 + i).toFixed(2))
  );
  return new Response(JSON.stringify(bars), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createExpressTestServer(instruments: InstrumentSpec[]) {
  const app = express();

  app.get('/api/market-data', async (req, res) => {
    try {
      const instrumentId = String(req.query.instrumentId || 'inst-gold');
      const timeframe = String(req.query.timeframe || 'M15') as Timeframe;
      const inst = instruments.find((i) => i.id === instrumentId);
      if (!inst) {
        return res.status(404).json({ error: 'Instrument not found.' });
      }
      const series = await marketFeedHub.getAggregatedSeriesAsync(inst, timeframe, 140);
      return res.json({
        instrument: inst,
        timeframe,
        validated: true,
        ...series,
      });
    } catch (err) {
      if (err instanceof UpstreamMarketDataError) {
        return res.status(err.toHttpStatus()).json({
          error: err.message,
          errorCode: err.code,
          upstreamError: err.toMetadata(),
          instrumentId: String(req.query.instrumentId || 'inst-gold'),
          timeframe: String(req.query.timeframe || 'M15'),
        });
      }
      const msg = sanitizeUpstreamErrorMessage(
        err instanceof Error ? err.message : null,
        'Unable to retrieve upstream market bars.'
      );
      return res.status(502).json({
        error: msg,
        errorCode: 'UPSTREAM_UNAVAILABLE',
        upstreamError: null,
      });
    }
  });

  app.get('/api/market-diagnostics', async (req, res) => {
    const timeframe = String(req.query.timeframe || 'M15') as Timeframe;
    const nowMs = Date.now();
    const instrumentDiagnostics = [];
    for (const inst of instruments) {
      const telemetry = marketFeedHub.getTelemetry(inst, timeframe);
      let fetchedError: UpstreamErrorMetadata | null = null;
      let latestBar = null;
      try {
        const series = await marketFeedHub.getAggregatedSeriesAsync(inst, timeframe, 10);
        latestBar = series.bars[series.bars.length - 1] ?? null;
      } catch (err) {
        if (err instanceof UpstreamMarketDataError) {
          fetchedError = err.toMetadata();
        }
      }
      const expectedProvider =
        telemetry.providerType === 'EXNESS_BRIDGE'
          ? 'EXNESS_BRIDGE'
          : telemetry.providerType === 'OANDA_V20'
            ? 'OANDA_V20'
            : 'BINANCE_SPOT';
      const scopedFetchedError =
        fetchedError && fetchedError.provider === expectedProvider ? fetchedError : null;
      const effectiveUpstreamError = scopedFetchedError ?? telemetry.lastUpstreamError ?? null;
      instrumentDiagnostics.push({
        instrumentId: inst.id,
        requestedLabel: inst.requestedLabel,
        brokerSymbol: inst.brokerSymbol,
        providerType: telemetry.providerType,
        feedStatus: telemetry.feedStatus,
        feedRestricted: effectiveUpstreamError?.code === 'UPSTREAM_RESTRICTED',
        feedErrorMessage: effectiveUpstreamError?.message ?? null,
        upstreamError: effectiveUpstreamError,
        exnessBridgeConnected: telemetry.exnessBridgeConnected,
        latestBar,
      });
    }
    return res.json({
      timeframe,
      binanceProxyCircuitBreaker: marketFeedHub.getBinanceCircuitBreakerStatus(nowMs),
      oandaStatus: oandaClient.getStatusSummary(),
      instruments: instrumentDiagnostics,
    });
  });

  return app;
}

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const originalOandaToken = process.env.OANDA_API_TOKEN;
const originalOandaAccountId = process.env.OANDA_ACCOUNT_ID;
const originalOandaEnv = process.env.OANDA_ENVIRONMENT;

function restoreEnv() {
  if (originalOandaToken === undefined) delete process.env.OANDA_API_TOKEN;
  else process.env.OANDA_API_TOKEN = originalOandaToken;
  if (originalOandaAccountId === undefined) delete process.env.OANDA_ACCOUNT_ID;
  else process.env.OANDA_ACCOUNT_ID = originalOandaAccountId;
  if (originalOandaEnv === undefined) delete process.env.OANDA_ENVIRONMENT;
  else process.env.OANDA_ENVIRONMENT = originalOandaEnv;
}

async function run() {
  await test('1. HTTP 451 classifies as UPSTREAM_RESTRICTED with sanitized JSON msg and HTTP status 451', () => {
    const err = classifyUpstreamHttpError({
      provider: 'BINANCE_SPOT',
      providerLabel: 'Binance Spot (Public Proxy)',
      symbol: 'PAXGUSDT',
      httpStatus: 451,
      rawBody: JSON.stringify({
        code: 0,
        msg: "Service unavailable from a restricted location according to 'b. Eligibility' in https://www.binance.com/en/terms.",
      }),
    });
    assert.equal(err instanceof UpstreamMarketDataError, true);
    assert.equal(err.code, 'UPSTREAM_RESTRICTED');
    assert.equal(err.provider, 'BINANCE_SPOT');
    assert.equal(err.symbol, 'PAXGUSDT');
    assert.equal(err.httpStatus, 451);
    assert.equal(err.toHttpStatus(), 451);
    assert.equal(err.retryable, false);
    assert.match(err.message, /restricted location/i);
    assert.match(err.remediation, /OANDA/i);
  });

  await test('2. Sanitizer strips raw HTML bodies and redacts credentials/tokens', () => {
    const html = '<!doctype html><html><body><h1>451 Blocked</h1></body></html>';
    assert.equal(
      sanitizeUpstreamErrorMessage(html, 'Safe fallback message.'),
      'Safe fallback message.'
    );
    const leaked =
      'Failed with authorization: Bearer super-secret-jwt-token api_key=abc123SECRET password=myPassword!';
    const cleaned = sanitizeUpstreamErrorMessage(leaked, 'Fallback');
    assert.equal(cleaned.includes('super-secret-jwt-token'), false);
    assert.equal(cleaned.includes('abc123SECRET'), false);
    assert.equal(cleaned.includes('myPassword!'), false);
    assert.match(cleaned, /\[REDACTED\]/);
  });

  await test('3. HTTP 429 classifies as UPSTREAM_RATE_LIMITED with bounded Retry-After', () => {
    const now = Date.UTC(2026, 11, 18, 20, 0, 0);
    const errDefault = classifyUpstreamHttpError({
      provider: 'BINANCE_SPOT',
      providerLabel: 'Binance Spot (Public Proxy)',
      symbol: 'EURUSDT',
      httpStatus: 429,
      rawBody: JSON.stringify({ code: -1003, msg: 'Too many requests.' }),
      retryAfterHeader: '120',
      nowMs: now,
    });
    assert.equal(errDefault.code, 'UPSTREAM_RATE_LIMITED');
    assert.equal(errDefault.toHttpStatus(), 429);
    assert.equal(errDefault.retryable, true);
    assert.equal(errDefault.retryAfterMs, 120_000);

    const errMin = classifyUpstreamHttpError({
      provider: 'BINANCE_SPOT',
      providerLabel: 'Binance Spot (Public Proxy)',
      symbol: 'EURUSDT',
      httpStatus: 429,
      retryAfterHeader: '1',
      nowMs: now,
    });
    assert.equal(errMin.retryAfterMs, BINANCE_RATE_LIMIT_MIN_BACKOFF_MS);

    const errMax = classifyUpstreamHttpError({
      provider: 'BINANCE_SPOT',
      providerLabel: 'Binance Spot (Public Proxy)',
      symbol: 'EURUSDT',
      httpStatus: 429,
      retryAfterHeader: '9999',
      nowMs: now,
    });
    assert.equal(errMax.retryAfterMs, BINANCE_RATE_LIMIT_MAX_BACKOFF_MS);
  });

  await test('4. HTTP 500 classifies as UPSTREAM_SERVER_ERROR and stays retryable', () => {
    const err = classifyUpstreamHttpError({
      provider: 'BINANCE_SPOT',
      providerLabel: 'Binance Spot (Public Proxy)',
      symbol: 'BTCUSDT',
      httpStatus: 500,
      rawBody: '<html>Internal Server Error</html>',
    });
    assert.equal(err.code, 'UPSTREAM_SERVER_ERROR');
    assert.equal(err.toHttpStatus(), 502);
    assert.equal(err.retryable, true);
    assert.equal(err.message.includes('<html>'), false);
  });

  await test('5. Request timeout (TimeoutError and AbortError) classifies as UPSTREAM_TIMEOUT (504)', () => {
    const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const c1 = classifyUpstreamException({
      err: timeoutErr,
      provider: 'BINANCE_SPOT',
      providerLabel: 'Binance Spot (Public Proxy)',
      symbol: 'ETHUSDT',
    });
    assert.equal(c1.code, 'UPSTREAM_TIMEOUT');
    assert.equal(c1.toHttpStatus(), 504);
    assert.equal(c1.retryable, true);

    const abortErr = new Error('This operation was aborted');
    abortErr.name = 'AbortError';
    const c2 = classifyUpstreamException({
      err: abortErr,
      provider: 'BINANCE_SPOT',
      providerLabel: 'Binance Spot (Public Proxy)',
      symbol: 'PAXGUSDT',
    });
    assert.equal(c2.code, 'UPSTREAM_TIMEOUT');
    assert.equal(c2.toHttpStatus(), 504);
  });

  await test('6. Binance HTTP 451 trips bounded circuit breaker and skips repeated upstream requests', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({ msg: 'Service unavailable from a restricted location.' }),
        { status: 451, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const gold = makeInstrument({ id: 'cb-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    const eur = makeInstrument({ id: 'cb-eur', requestedLabel: 'EUR/USD', brokerSymbol: 'EURUSDm' });
    marketFeedHub.syncInstruments([gold, eur], false, true);

    let firstErr: unknown = null;
    try {
      await marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true);
    } catch (e) {
      firstErr = e;
    }
    assert.equal(firstErr instanceof UpstreamMarketDataError, true);
    const e1 = firstErr as UpstreamMarketDataError;
    assert.equal(e1.code, 'UPSTREAM_RESTRICTED');
    assert.equal(e1.circuitOpen, true);
    assert.equal(fetchCalls, 1);

    const status = marketFeedHub.getBinanceCircuitBreakerStatus();
    assert.equal(status.state, 'OPEN');
    assert.equal(status.code, 'UPSTREAM_RESTRICTED');
    assert.equal(status.httpStatus, 451);
    assert.equal(status.tripCount, 1);
    assert.equal(status.restrictedTripCount, 1);
    assert.equal(status.rateLimitTripCount, 0);
    assert.ok(status.retryAfterMs !== null && status.retryAfterMs <= BINANCE_RESTRICTED_BASE_BACKOFF_MS);

    let secondErr: unknown = null;
    try {
      await marketFeedHub.ensureHistoricalBars(eur, 'M15', 30, true);
    } catch (e) {
      secondErr = e;
    }
    assert.equal(secondErr instanceof UpstreamMarketDataError, true);
    assert.equal((secondErr as UpstreamMarketDataError).circuitOpen, true);
    assert.equal(fetchCalls, 1);

    const eurTelemetry = marketFeedHub.getTelemetry(eur, 'M15');
    assert.equal(eurTelemetry.feedStatus, 'DISCONNECTED');
    assert.equal(eurTelemetry.lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');
    assert.equal(eurTelemetry.lastUpstreamError?.circuitOpen, true);

    assert.ok(BINANCE_RESTRICTED_MAX_BACKOFF_MS >= BINANCE_RESTRICTED_BASE_BACKOFF_MS);
  });

  await test('7. Transient HTTP 500 does NOT open restriction circuit breaker and subsequent 200 succeeds', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    let callNum = 0;
    const nowMs = Date.now();
    globalThis.fetch = (async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response('<html>500 Error</html>', { status: 500 });
      }
      return makeKlinesResponse(nowMs, 5);
    }) as typeof fetch;

    const gold = makeInstrument({ id: 'cb-500-gold', requestedLabel: 'GOLD/USD' });
    marketFeedHub.syncInstruments([gold], false, true);

    await assert.rejects(
      () => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true),
      (err: unknown) =>
        err instanceof UpstreamMarketDataError &&
        err.code === 'UPSTREAM_SERVER_ERROR' &&
        err.circuitOpen === false
    );
    assert.equal(marketFeedHub.getBinanceCircuitBreakerStatus().state, 'CLOSED');

    const loaded = await marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true);
    assert.equal(loaded.length, 5);
    assert.equal(callNum, 2);
    assert.equal(marketFeedHub.getTelemetry(gold, 'M15').lastUpstreamError, null);
  });

  await test('8. HTTP 429 cooldown blocks immediate retry spam and resets after recovery', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    let callNum = 0;
    globalThis.fetch = (async () => {
      callNum += 1;
      return new Response(JSON.stringify({ msg: 'Rate limit exceeded' }), {
        status: 429,
        headers: { 'retry-after': '30' },
      });
    }) as typeof fetch;

    const btc = makeInstrument({
      id: 'cb-429-btc',
      requestedLabel: 'BitcoinUSD',
      brokerSymbol: 'BTCUSDm',
      assetClass: 'Crypto',
    });
    marketFeedHub.syncInstruments([btc], false, true);

    await assert.rejects(
      () => marketFeedHub.ensureHistoricalBars(btc, 'M15', 30, true),
      (err: unknown) =>
        err instanceof UpstreamMarketDataError &&
        err.code === 'UPSTREAM_RATE_LIMITED' &&
        err.circuitOpen === true
    );
    await assert.rejects(
      () => marketFeedHub.ensureHistoricalBars(btc, 'M15', 30, true),
      (err: unknown) =>
        err instanceof UpstreamMarketDataError &&
        err.code === 'UPSTREAM_RATE_LIMITED' &&
        err.circuitOpen === true
    );
    assert.equal(callNum, 1);

    marketFeedHub.resetBinanceCircuitBreaker();
    assert.equal(marketFeedHub.getBinanceCircuitBreakerStatus().state, 'CLOSED');
  });

  await test('9. Chart state: initial HTTP 451 load failure shows restricted Feed Unavailable panel', () => {
    const parsed = extractUpstreamErrorFromPayload(
      {
        error: 'Binance Spot (Public Proxy) restricted historical data access (HTTP 451) for PAXGUSDT.',
        errorCode: 'UPSTREAM_RESTRICTED',
        upstreamError: {
          code: 'UPSTREAM_RESTRICTED',
          provider: 'BINANCE_SPOT',
          providerLabel: 'Binance Spot (Public Proxy)',
          symbol: 'PAXGUSDT',
          httpStatus: 451,
          retryable: false,
          circuitOpen: true,
          retryAfterMs: 900_000,
          retryAtIso: '2026-12-18T21:15:00.000Z',
          message: 'Binance Spot (Public Proxy) restricted historical data access (HTTP 451) for PAXGUSDT.',
          remediation: 'Configure an authorized market-data provider (such as OANDA v20).',
        },
      },
      451
    );
    const snap = applyChartFetchFailure({
      previous: null,
      message: parsed.message,
      upstreamError: parsed.upstreamError,
    });
    assert.equal(snap.marketData, null);
    assert.equal(snap.hasClearedStaleCandles, false);
    assert.equal(snap.upstreamError?.code, 'UPSTREAM_RESTRICTED');

    const vm = deriveFeedUnavailableView({
      loading: false,
      validated: null,
      barCount: 0,
      error: snap.error,
      upstreamError: snap.upstreamError,
      instrumentLabel: 'GOLD/USD',
    });
    assert.equal(vm.visible, true);
    assert.equal(vm.severity, 'restricted');
    assert.match(vm.title, /Restricted/i);
    assert.match(vm.remediation, /OANDA/i);
    assert.equal(vm.circuitOpen, true);
    assert.equal(vm.httpStatus, 451);
  });

  await test('10. Chart state: switching instruments clears stale candles on failure and hides panel on success', () => {
    const previousValid = {
      validated: true,
      bars: [{ time: 1, open: 100, high: 101, low: 99, close: 100.5, volume: 10 }],
    };
    const failedSwitch = applyChartFetchFailure({
      previous: previousValid,
      message: 'Timed out',
      upstreamError: {
        code: 'UPSTREAM_TIMEOUT',
        provider: 'BINANCE_SPOT',
        providerLabel: 'Binance Spot (Public Proxy)',
        symbol: 'EURUSDT',
        httpStatus: 504,
        retryable: true,
        circuitOpen: false,
        retryAfterMs: null,
        retryAtIso: null,
        message: 'Timed out',
        remediation: 'Retry shortly.',
      },
    });
    assert.equal(failedSwitch.hasClearedStaleCandles, true);
    assert.equal(failedSwitch.marketData, null);

    const vmTimeout = deriveFeedUnavailableView({
      loading: false,
      validated: null,
      barCount: 0,
      error: failedSwitch.error,
      upstreamError: failedSwitch.upstreamError,
      instrumentLabel: 'EUR/USD',
    });
    assert.equal(vmTimeout.visible, true);
    assert.equal(vmTimeout.severity, 'timeout');

    const recovered = applyChartFetchSuccess(previousValid);
    assert.equal(recovered.error, null);
    assert.equal(recovered.upstreamError, null);
    assert.equal(recovered.marketData?.bars.length, 1);

    const vmSuccess = deriveFeedUnavailableView({
      loading: false,
      validated: true,
      barCount: 1,
      error: null,
      upstreamError: null,
      instrumentLabel: 'GOLD/USD',
    });
    assert.equal(vmSuccess.visible, false);
  });

  await test('11. HTTP 451 backoff follows exact 15m -> 30m -> 60m -> 60m progression', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    let nowMs = Date.UTC(2026, 11, 18, 21, 0, 0);
    Date.now = () => nowMs;

    const gold = makeInstrument({ id: 'prog-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    marketFeedHub.syncInstruments([gold], false, true);
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ msg: 'Restricted location' }), { status: 451 })) as typeof fetch;

    const expectedBackoffs = [15 * 60_000, 30 * 60_000, 60 * 60_000, 60 * 60_000];
    try {
      for (let i = 0; i < expectedBackoffs.length; i += 1) {
        await assert.rejects(
          () => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true),
          (err: unknown) => err instanceof UpstreamMarketDataError && err.code === 'UPSTREAM_RESTRICTED'
        );
        const status = marketFeedHub.getBinanceCircuitBreakerStatus(nowMs);
        assert.equal(status.state, 'OPEN');
        assert.equal(status.restrictedTripCount, i + 1);
        assert.equal(status.rateLimitTripCount, 0);
        assert.equal(status.retryAfterMs, expectedBackoffs[i]);
        // Advance past cooldown so next call performs a half-open probe
        nowMs += expectedBackoffs[i];
      }
    } finally {
      Date.now = originalDateNow;
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('12. HTTP 429 events do NOT inflate HTTP 451 restrictedTripCount or backoff progression', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    let nowMs = Date.UTC(2026, 11, 18, 22, 0, 0);
    Date.now = () => nowMs;

    const gold = makeInstrument({ id: 'indep-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    marketFeedHub.syncInstruments([gold], false, true);

    let nextStatus = 429;
    globalThis.fetch = (async () => {
      if (nextStatus === 429) {
        return new Response(JSON.stringify({ msg: 'Rate limited' }), {
          status: 429,
          headers: { 'retry-after': '10' },
        });
      }
      return new Response(JSON.stringify({ msg: 'Restricted' }), { status: 451 });
    }) as typeof fetch;

    try {
      // Trigger two consecutive 429s
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true));
      let st = marketFeedHub.getBinanceCircuitBreakerStatus(nowMs);
      assert.equal(st.rateLimitTripCount, 1);
      assert.equal(st.restrictedTripCount, 0);
      assert.equal(st.retryAfterMs, 10_000);

      nowMs += 10_000;
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true));
      st = marketFeedHub.getBinanceCircuitBreakerStatus(nowMs);
      assert.equal(st.rateLimitTripCount, 2);
      assert.equal(st.restrictedTripCount, 0);

      // Now trigger HTTP 451 — MUST start at 15m (restrictedTripCount === 1), NOT 60m
      nowMs += 10_000;
      nextStatus = 451;
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true));
      st = marketFeedHub.getBinanceCircuitBreakerStatus(nowMs);
      assert.equal(st.code, 'UPSTREAM_RESTRICTED');
      assert.equal(st.restrictedTripCount, 1);
      assert.equal(st.rateLimitTripCount, 2);
      assert.equal(st.retryAfterMs, BINANCE_RESTRICTED_BASE_BACKOFF_MS);
    } finally {
      Date.now = originalDateNow;
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('13. Half-open recovery clears ALL Binance feed errors and restarts Binance WS exactly once', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    let nowMs = Date.UTC(2026, 11, 18, 23, 0, 0);
    Date.now = () => nowMs;

    const createdSockets: MockBinanceWebSocket[] = [];
    marketFeedHub.setBinanceWsFactoryForTest((url) => {
      const ws = new MockBinanceWebSocket(url);
      createdSockets.push(ws);
      return ws as unknown as WebSocket;
    });

    const gold = makeInstrument({ id: 'rec-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    const eur = makeInstrument({ id: 'rec-eur', requestedLabel: 'EUR/USD', brokerSymbol: 'EURUSDm' });
    const btc = makeInstrument({
      id: 'rec-btc',
      requestedLabel: 'BitcoinUSD',
      brokerSymbol: 'BTCUSDm',
      assetClass: 'Crypto',
    });
    marketFeedHub.syncInstruments([gold, eur, btc], false, true);

    let mode: '451' | '200' = '451';
    globalThis.fetch = (async () => {
      if (mode === '451') {
        return new Response(JSON.stringify({ msg: 'Restricted' }), { status: 451 });
      }
      return makeKlinesResponse(nowMs, 5);
    }) as typeof fetch;

    try {
      // Trip 451 on gold, then propagate circuit-open error onto eur and btc
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true));
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(eur, 'M15', 30, true));
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(btc, 'M15', 30, true));

      assert.equal(createdSockets.length, 0, 'Must never restart Binance WS while restricted');
      assert.equal(marketFeedHub.getTelemetry(gold, 'M15').lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');
      assert.equal(marketFeedHub.getTelemetry(eur, 'M15').lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');
      assert.equal(marketFeedHub.getTelemetry(btc, 'M15').lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');

      // Advance past 15m cooldown and succeed with a half-open probe on gold ONLY
      nowMs += BINANCE_RESTRICTED_BASE_BACKOFF_MS;
      mode = '200';
      const bars = await marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true);
      assert.equal(bars.length, 5);

      const status = marketFeedHub.getBinanceCircuitBreakerStatus(nowMs);
      assert.equal(status.state, 'CLOSED');
      assert.equal(status.tripCount, 0);
      assert.equal(status.restrictedTripCount, 0);
      assert.equal(status.rateLimitTripCount, 0);
      assert.equal(status.lastError, null);

      // ALL Binance-mapped feeds must have cleared their stale error
      assert.equal(marketFeedHub.getTelemetry(gold, 'M15').lastUpstreamError, null);
      assert.equal(marketFeedHub.getTelemetry(eur, 'M15').lastUpstreamError, null);
      assert.equal(marketFeedHub.getTelemetry(btc, 'M15').lastUpstreamError, null);

      // Binance WS restarted EXACTLY once
      assert.equal(createdSockets.length, 1);

      // Subsequent fetch on EUR must NOT open a duplicate WS
      await marketFeedHub.ensureHistoricalBars(eur, 'M15', 30, true);
      assert.equal(createdSockets.length, 1);
    } finally {
      marketFeedHub.syncInstruments([], false, false);
      for (const s of createdSockets) {
        s.close();
      }
      marketFeedHub.setBinanceWsFactoryForTest(null);
      Date.now = originalDateNow;
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('14. Binance 451 followed by Exness DEMO activation reports clean Exness telemetry (REAL stays rejected)', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    const gold = makeInstrument({ id: 'iso-exness-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    marketFeedHub.syncInstruments([gold], false, true);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ msg: 'Restricted' }), { status: 451 })) as typeof fetch;

    try {
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true));
      assert.equal(marketFeedHub.getTelemetry(gold, 'M15').lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');

      const nowMs = Date.now();
      marketFeedHub.activateExnessBridgeSession('test-demo-session-1', nowMs);

      const realRejected = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        brokerSymbol: 'XAUUSDm',
        environment: 'REAL',
        sessionId: 'test-demo-session-1',
        requireActiveSession: true,
        bid: 3633.1,
        ask: 3633.3,
        sourceTimestampMs: nowMs,
      });
      assert.equal(realRejected.ok, false);
      if (!realRejected.ok) {
        assert.equal(realRejected.reason, 'REAL_DISABLED');
      }

      const demoAccepted = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        brokerSymbol: 'XAUUSDm',
        environment: 'DEMO',
        sessionId: 'test-demo-session-1',
        requireActiveSession: true,
        bid: 3633.1,
        ask: 3633.3,
        sourceTimestampMs: nowMs,
        brokerTickVolume: 4,
      });
      assert.equal(demoAccepted.ok, true);

      const exnessTelemetry = marketFeedHub.getTelemetry(gold, 'M15');
      assert.equal(exnessTelemetry.providerType, 'EXNESS_BRIDGE');
      assert.equal(exnessTelemetry.exnessBridgeConnected, true);
      assert.equal(exnessTelemetry.lastUpstreamError, null);
    } finally {
      marketFeedHub.deactivateExnessBridge();
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('15. Binance 451 followed by OANDA v20 activation reports clean OANDA telemetry', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    const gold = makeInstrument({ id: 'iso-oanda-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    const btc = makeInstrument({
      id: 'iso-oanda-btc',
      requestedLabel: 'BitcoinUSD',
      brokerSymbol: 'BTCUSDm',
      assetClass: 'Crypto',
    });
    marketFeedHub.syncInstruments([gold, btc], false, true);

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.binance.com')) {
        return new Response(JSON.stringify({ msg: 'Restricted' }), { status: 451 });
      }
      if (url.includes('/summary')) {
        return new Response(JSON.stringify({ account: { currency: 'USD', id: '001-001-9999999-001' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/instruments')) {
        return new Response(
          JSON.stringify({
            instruments: [
              {
                name: 'XAU_USD',
                displayName: 'Gold',
                type: 'METAL',
                pipLocation: -2,
                displayPrecision: 2,
                minimumTradeSize: '1',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('/pricing/stream')) {
        return new Response(null, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    try {
      await assert.rejects(() => marketFeedHub.ensureHistoricalBars(gold, 'M15', 30, true));
      assert.equal(marketFeedHub.getTelemetry(gold, 'M15').lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');

      // Configure temporary in-memory OANDA env credentials (no file writes)
      process.env.OANDA_API_TOKEN = 'test-oanda-token-not-real';
      process.env.OANDA_ACCOUNT_ID = '001-001-9999999-001';
      process.env.OANDA_ENVIRONMENT = 'practice';

      const summary = await marketFeedHub.reconnectOanda();
      assert.equal(summary.configured, true);
      assert.equal(summary.authenticated, true);

      const goldTelemetry = marketFeedHub.getTelemetry(gold, 'M15');
      assert.equal(goldTelemetry.providerType, 'OANDA_V20');
      assert.equal(goldTelemetry.lastUpstreamError, null);

      // Unrelated Binance-only instrument stays restricted (provider isolation)
      const btcTelemetry = marketFeedHub.getTelemetry(btc, 'M15');
      assert.equal(btcTelemetry.providerType, 'PUBLIC_PROXY');
      assert.equal(btcTelemetry.lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');
    } finally {
      restoreEnv();
      oandaClient.stop();
      await oandaClient.initializeAndConnect([]);
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('16. Express GET /api/market-data returns exact HTTP statuses 451, 429, 504, and 502 with structured JSON', async () => {
    const gold = makeInstrument({ id: 'http-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    marketFeedHub.syncInstruments([gold], false, true);
    const app = createExpressTestServer([gold]);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 451 Restricted
      marketFeedHub.resetBinanceCircuitBreaker();
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ msg: 'Restricted location' }), { status: 451 })) as typeof fetch;
      const r451 = await originalFetch(`${baseUrl}/api/market-data?instrumentId=http-gold&timeframe=M15`);
      const b451 = (await r451.json()) as { errorCode?: string; upstreamError?: UpstreamErrorMetadata };
      assert.equal(r451.status, 451);
      assert.equal(b451.errorCode, 'UPSTREAM_RESTRICTED');
      assert.equal(b451.upstreamError?.httpStatus, 451);
      assert.equal(b451.upstreamError?.circuitOpen, true);

      // 429 Rate limited
      marketFeedHub.resetBinanceCircuitBreaker();
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ msg: 'Too many requests' }), {
          status: 429,
          headers: { 'retry-after': '45' },
        })) as typeof fetch;
      const r429 = await originalFetch(`${baseUrl}/api/market-data?instrumentId=http-gold&timeframe=M15`);
      const b429 = (await r429.json()) as { errorCode?: string; upstreamError?: UpstreamErrorMetadata };
      assert.equal(r429.status, 429);
      assert.equal(b429.errorCode, 'UPSTREAM_RATE_LIMITED');
      assert.equal(b429.upstreamError?.httpStatus, 429);
      assert.equal(b429.upstreamError?.retryAfterMs, 45_000);

      // 504 Timeout
      marketFeedHub.resetBinanceCircuitBreaker();
      globalThis.fetch = (async () => {
        throw new DOMException('Timed out', 'TimeoutError');
      }) as typeof fetch;
      const r504 = await originalFetch(`${baseUrl}/api/market-data?instrumentId=http-gold&timeframe=M15`);
      const b504 = (await r504.json()) as { errorCode?: string; upstreamError?: UpstreamErrorMetadata };
      assert.equal(r504.status, 504);
      assert.equal(b504.errorCode, 'UPSTREAM_TIMEOUT');
      assert.equal(b504.upstreamError?.retryable, true);

      // 502 Upstream 500 with raw HTML body (must sanitize HTML)
      marketFeedHub.resetBinanceCircuitBreaker();
      globalThis.fetch = (async () =>
        new Response('<html><body>Bad Gateway SECRET=xyz123</body></html>', { status: 500 })) as typeof fetch;
      const r502 = await originalFetch(`${baseUrl}/api/market-data?instrumentId=http-gold&timeframe=M15`);
      const b502 = (await r502.json()) as {
        error?: string;
        errorCode?: string;
        upstreamError?: UpstreamErrorMetadata;
      };
      assert.equal(r502.status, 502);
      assert.equal(b502.errorCode, 'UPSTREAM_SERVER_ERROR');
      assert.equal((b502.error ?? '').includes('<html>'), false);
      assert.equal((b502.error ?? '').includes('xyz123'), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('17. Express GET /api/market-diagnostics fetches sequentially on cold-start 451 and stays provider-scoped', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    const gold = makeInstrument({ id: 'diag-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    const eur = makeInstrument({ id: 'diag-eur', requestedLabel: 'EUR/USD', brokerSymbol: 'EURUSDm' });
    marketFeedHub.syncInstruments([gold, eur], false, true);

    let binanceFetchCalls = 0;
    globalThis.fetch = (async () => {
      binanceFetchCalls += 1;
      return new Response(JSON.stringify({ msg: 'Service unavailable from a restricted location.' }), {
        status: 451,
      });
    }) as typeof fetch;

    const app = createExpressTestServer([gold, eur]);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const res = await originalFetch(`${baseUrl}/api/market-diagnostics?timeframe=M15`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        binanceProxyCircuitBreaker: { state: string; restrictedTripCount: number; rateLimitTripCount: number };
        instruments: Array<{
          instrumentId: string;
          providerType: string;
          feedRestricted: boolean;
          feedErrorMessage: string | null;
          upstreamError: UpstreamErrorMetadata | null;
        }>;
      };
      // Sequential inspection means the first 451 trips the breaker BEFORE EUR fetches
      assert.equal(binanceFetchCalls, 1);
      assert.equal(body.binanceProxyCircuitBreaker.state, 'OPEN');
      assert.equal(body.binanceProxyCircuitBreaker.restrictedTripCount, 1);
      assert.equal(body.binanceProxyCircuitBreaker.rateLimitTripCount, 0);

      for (const entry of body.instruments) {
        assert.equal(entry.providerType, 'PUBLIC_PROXY');
        assert.equal(entry.feedRestricted, true);
        assert.equal(entry.upstreamError?.code, 'UPSTREAM_RESTRICTED');
        assert.ok(entry.feedErrorMessage && entry.feedErrorMessage.length > 0);
      }

      // Now activate Exness DEMO for gold only; EUR stays restricted while GOLD switches cleanly
      const nowMs = Date.now();
      marketFeedHub.activateExnessBridgeSession('diag-exness-session', nowMs);
      marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        brokerSymbol: 'XAUUSDm',
        environment: 'DEMO',
        sessionId: 'diag-exness-session',
        requireActiveSession: true,
        bid: 3630.0,
        ask: 3630.2,
        sourceTimestampMs: nowMs,
      });

      const res2 = await originalFetch(`${baseUrl}/api/market-diagnostics?timeframe=M15`);
      const body2 = (await res2.json()) as {
        instruments: Array<{
          instrumentId: string;
          providerType: string;
          feedRestricted: boolean;
          upstreamError: UpstreamErrorMetadata | null;
          exnessBridgeConnected: boolean;
        }>;
      };
      const diagGold = body2.instruments.find((i) => i.instrumentId === gold.id)!;
      const diagEur = body2.instruments.find((i) => i.instrumentId === eur.id)!;
      assert.equal(diagGold.providerType, 'EXNESS_BRIDGE');
      assert.equal(diagGold.exnessBridgeConnected, true);
      assert.equal(diagGold.feedRestricted, false);
      assert.equal(diagGold.upstreamError, null);
      assert.equal(diagEur.providerType, 'PUBLIC_PROXY');
      assert.equal(diagEur.feedRestricted, true);
    } finally {
      marketFeedHub.deactivateExnessBridge();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('18. Safe UX & WS hardening: Retry Feed disabled during load, overlay scrolls, WS preserves restriction reason', () => {
    const chartSrc = fs.readFileSync(path.resolve('src/components/LiveChartsView.tsx'), 'utf-8');
    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf-8');
    assert.match(chartSrc, /data-testid="chart-feed-unavailable"[\s\S]*overflow-y-auto/);
    assert.match(chartSrc, /disabled=\{loading\}/);
    assert.match(chartSrc, /msg\.reason/);
    assert.match(serverSrc, /telemetry\.feedStatus === 'DISCONNECTED'[\s\S]*reason:/);
  });

  await test('19. Binance WS HTTP 451 unexpected-response trips restriction breaker and halts reconnect spam', async () => {
    marketFeedHub.resetBinanceCircuitBreaker();
    const createdSockets: MockBinanceWebSocket[] = [];
    marketFeedHub.setBinanceWsFactoryForTest((url) => {
      const ws = new MockBinanceWebSocket(url);
      createdSockets.push(ws);
      return ws as unknown as WebSocket;
    });

    const gold = makeInstrument({ id: 'ws-451-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
    const eur = makeInstrument({ id: 'ws-451-eur', requestedLabel: 'EUR/USD', brokerSymbol: 'EURUSDm' });
    marketFeedHub.syncInstruments([gold, eur], false, true);

    try {
      (marketFeedHub as unknown as { connectBinanceProxyStream: () => void }).connectBinanceProxyStream();
      assert.equal(createdSockets.length, 1);
      const ws = createdSockets[0];

      const fakeRes = new EventEmitter() as EventEmitter & {
        statusCode?: number;
        headers: Record<string, string>;
      };
      fakeRes.statusCode = 451;
      fakeRes.headers = {};
      ws.emit('unexpected-response', {}, fakeRes);
      fakeRes.emit('data', Buffer.from(JSON.stringify({ code: 0, msg: 'Service unavailable from a restricted location.' })));
      fakeRes.emit('end');

      const status = marketFeedHub.getBinanceCircuitBreakerStatus();
      assert.equal(status.state, 'OPEN');
      assert.equal(status.code, 'UPSTREAM_RESTRICTED');
      assert.equal(status.httpStatus, 451);
      assert.equal(marketFeedHub.getTelemetry(gold, 'M15').feedStatus, 'DISCONNECTED');
      assert.equal(marketFeedHub.getTelemetry(gold, 'M15').lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');
      assert.equal(marketFeedHub.getTelemetry(eur, 'M15').lastUpstreamError?.code, 'UPSTREAM_RESTRICTED');

      // Re-invoking connectBinanceProxyStream while restricted must remain a no-op
      (marketFeedHub as unknown as { connectBinanceProxyStream: () => void }).connectBinanceProxyStream();
      assert.equal(createdSockets.length, 1);
    } finally {
      marketFeedHub.syncInstruments([], false, false);
      for (const s of createdSockets) s.close();
      marketFeedHub.setBinanceWsFactoryForTest(null);
      marketFeedHub.resetBinanceCircuitBreaker();
    }
  });

  await test('20. Production deployment invariants: tsx in dependencies, JSON API 404, valid logo asset path, and hardened chart mount', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf-8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    assert.ok(pkg.dependencies?.tsx, 'tsx must be in dependencies for NODE_ENV=production start');
    assert.equal(pkg.devDependencies?.tsx, undefined);

    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf-8');
    assert.match(serverSrc, /app\.all\('\/api\/\*'[\s\S]*app\.get\('\*'/);

    const shellSrc = fs.readFileSync(path.resolve('src/components/TerminalShell.tsx'), 'utf-8');
    assert.equal(shellSrc.includes('/public/assets/'), false);
    assert.match(shellSrc, /src="\/assets\/aistudio\/image_30326a2d\.png"/);

    const chartSrc = fs.readFileSync(path.resolve('src/components/LiveChartsView.tsx'), 'utf-8');
    assert.match(chartSrc, /relative flex-1 min-w-0 h-full min-h-0 overflow-hidden/);
    assert.match(chartSrc, /absolute inset-0 \$\{isChartReady \? 'block' : 'hidden'\}/);
    assert.match(chartSrc, /sortedAnnotations = \[\.\.\.annotations\]\.sort/);
    assert.match(chartSrc, /Chart renderer failed to initialize/);
    assert.match(chartSrc, /Received an unexpected or non-JSON market data response/);
  });

  await test('21. OHLC/timestamp validation rejects NaN/inverted/non-positive candles and deduplicates cleanly', () => {
    const t0 = 1797637500;
    const raw: CandleBar[] = [
      { time: t0 + 900, open: 102, high: 105, low: 101, close: 104, volume: 12 },
      { time: t0, open: 100, high: 103, low: 99, close: 102, volume: 10 },
      { time: t0, open: 100, high: 103.5, low: 99, close: 102.5, volume: 11 }, // duplicate
      { time: t0 + 1800, open: Number.NaN, high: 105, low: 101, close: 104, volume: 5 }, // NaN
      { time: t0 + 2700, open: 100, high: 98, low: 99, close: 99, volume: 5 }, // inverted high < low
      { time: -5, open: 100, high: 101, low: 99, close: 100, volume: 1 }, // bad time
      { time: t0 + 4500, open: 104, high: 106, low: 103, close: 105, volume: 8 }, // gap after missing candles
    ];
    const validated = validateAndNormalizeBars(raw, 'M15', true);
    assert.equal(validated.invalidCandlesRejected, 3);
    assert.equal(validated.duplicateCandlesRemoved, 1);
    assert.equal(validated.candleOrderingValid, true);
    assert.equal(validated.bars.length, 3);
    assert.equal(validated.bars[0].close, 102.5);
    assert.equal(validated.missingHistoricalIntervals, 3);

    const clientBars = sanitizeValidChartBars(raw);
    assert.equal(clientBars.length, 3);
    assert.equal(clientBars[0].time, t0);
    assert.equal(clientBars[1].time, t0 + 900);
    assert.equal(clientBars[2].time, t0 + 4500);
  });

  await test('22. Feed status UI labels clearly map to LIVE, DELAYED, STALE, and UNAVAILABLE', () => {
    assert.equal(formatFeedStatusLabel('FRESH'), 'LIVE');
    assert.equal(formatFeedStatusLabel('DELAYED'), 'DELAYED');
    assert.equal(formatFeedStatusLabel('RECONNECTING'), 'DELAYED');
    assert.equal(formatFeedStatusLabel('STALE'), 'STALE');
    assert.equal(formatFeedStatusLabel('DISCONNECTED'), 'UNAVAILABLE');
    const chartSrc = fs.readFileSync(path.resolve('src/components/LiveChartsView.tsx'), 'utf-8');
    assert.match(chartSrc, /formatFeedStatusLabel\(feedStatus\)/);
  });

  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
  restoreEnv();
  marketFeedHub.setBinanceWsFactoryForTest(null);
  marketFeedHub.deactivateExnessBridge();
  marketFeedHub.resetBinanceCircuitBreaker();

  console.log(`\nUpstream Error Tests Summary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

run().catch((err) => {
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
  restoreEnv();
  marketFeedHub.setBinanceWsFactoryForTest(null);
  marketFeedHub.deactivateExnessBridge();
  marketFeedHub.resetBinanceCircuitBreaker();
  console.error(err);
  process.exit(1);
});
