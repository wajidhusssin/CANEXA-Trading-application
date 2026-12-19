import { EventEmitter } from 'events';
import type { CandleBar, OandaConnectionState, OandaStatusSummary, Timeframe } from '../src/types/cabnexa.ts';

export const OANDA_INSTRUMENT_MAP: Record<string, string> = {
  'GOLD/USD': 'XAU_USD',
  'EUR/USD': 'EUR_USD',
  BitcoinUSD: 'BTC_USD',
  EthereumUSD: 'ETH_USD',
};

export interface OandaInstrumentMeta {
  name: string;
  displayName: string;
  type: string;
  pipLocation: number;
  displayPrecision: number;
  minimumTradeSize: string;
}

export interface OandaStreamPriceEvent {
  instrument: string;
  providerEventTimeIso: string;
  sourceTimestampMs: number;
  serverReceiptMs: number;
  bid: number;
  ask: number;
  mid: number;
  closeoutBid: number;
  closeoutAsk: number;
  tradeable: boolean;
}

export interface OandaStreamHeartbeatEvent {
  sourceTimeIso: string;
  sourceTimestampMs: number;
  serverReceiptMs: number;
}

const TIMEFRAME_SECONDS: Record<Timeframe, number> = {
  M1: 60,
  M3: 180,
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
};

function roundTo(val: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(val * factor) / factor;
}

function maskAccountId(accountId: string | undefined): string | null {
  if (!accountId || !accountId.trim()) return null;
  const trimmed = accountId.trim();
  if (trimmed.length <= 4) return '••••';
  return `••••-${trimmed.slice(-4)}`;
}

function parseOandaTimestampMs(iso: string | undefined): number {
  if (!iso) return Date.now();
  // OANDA RFC3339 can have 9 fractional digits (.123456789Z); trim to 3ms precision safely
  const normalized = iso.replace(/(\.\d{3})\d+Z$/, '$1Z');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : Date.now();
}

export class OandaV20Client extends EventEmitter {
  private connectionState: OandaConnectionState = 'UNCONFIGURED';
  private authenticated = false;
  private streamConnected = false;
  private accountCurrency: string | undefined;
  private instrumentMetaMap = new Map<string, OandaInstrumentMeta>();
  private eligibleInstruments: string[] = [];
  private unavailableInstruments: string[] = [];
  private lastHeartbeatAtMs: number | null = null;
  private lastHeartbeatSourceIso: string | null = null;
  private lastStreamActivityMs: number | null = null;
  private reconnectAttempts = 0;
  private errorMessage: string | undefined;

  private streamAbortController: AbortController | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatWatchdog: NodeJS.Timeout | null = null;
  private activeSubscribedInstruments: string[] = [];
  private desiredInstruments: string[] = [];
  private hasConnectedOnce = false;
  private stopped = false;

  private getToken(): string {
    return (process.env.OANDA_API_TOKEN || '').trim();
  }

  private getAccountId(): string {
    return (process.env.OANDA_ACCOUNT_ID || '').trim();
  }

  public getEnvironment(): 'practice' | 'live' {
    const raw = (process.env.OANDA_ENVIRONMENT || 'practice').trim().toLowerCase();
    return raw === 'live' ? 'live' : 'practice';
  }

  private getRestBaseUrl(): string {
    return this.getEnvironment() === 'live'
      ? 'https://api-fxtrade.oanda.com'
      : 'https://api-fxpractice.oanda.com';
  }

  private getStreamBaseUrl(): string {
    return this.getEnvironment() === 'live'
      ? 'https://stream-fxtrade.oanda.com'
      : 'https://stream-fxpractice.oanda.com';
  }

  private getHeartbeatTimeoutMs(): number {
    const val = Number(process.env.FEED_HEARTBEAT_TIMEOUT_MS || 12000);
    return Number.isFinite(val) && val >= 6000 ? val : 12000;
  }

  public isConfigured(): boolean {
    return Boolean(this.getToken() && this.getAccountId());
  }

  public isAuthenticated(): boolean {
    return this.authenticated;
  }

  public isStreamConnected(): boolean {
    return this.streamConnected && this.authenticated;
  }

  public isInstrumentEligible(oandaSymbol: string): boolean {
    return this.authenticated && this.instrumentMetaMap.has(oandaSymbol);
  }

  public getInstrumentPrecision(oandaSymbol: string): number {
    return this.instrumentMetaMap.get(oandaSymbol)?.displayPrecision ?? (oandaSymbol === 'EUR_USD' ? 5 : 2);
  }

  public getStatusSummary(): OandaStatusSummary {
    return {
      configured: this.isConfigured(),
      environment: this.getEnvironment(),
      maskedAccountId: maskAccountId(this.getAccountId()),
      connectionState: this.connectionState,
      streamConnected: this.streamConnected,
      authenticated: this.authenticated,
      accountCurrency: this.accountCurrency,
      eligibleInstruments: [...this.eligibleInstruments],
      unavailableInstruments: [...this.unavailableInstruments],
      lastHeartbeatAtMs: this.lastHeartbeatAtMs,
      lastHeartbeatSourceIso: this.lastHeartbeatSourceIso,
      reconnectAttempts: this.reconnectAttempts,
      errorMessage: this.errorMessage,
      cadenceNote: 'OANDA v20 streaming provides up to 4 price updates/sec per instrument with ~5s heartbeats.',
    };
  }

  public async initializeAndConnect(requestedOandaSymbols: string[]): Promise<OandaStatusSummary> {
    this.stopped = false;
    this.desiredInstruments = Array.from(new Set(requestedOandaSymbols.filter(Boolean)));

    if (!this.isConfigured()) {
      this.stopStreamOnly();
      this.connectionState = 'UNCONFIGURED';
      this.authenticated = false;
      this.streamConnected = false;
      this.eligibleInstruments = [];
      this.unavailableInstruments = [...this.desiredInstruments];
      this.errorMessage =
        'OANDA_API_TOKEN and OANDA_ACCOUNT_ID are not set in backend environment secrets.';
      this.emitStatus();
      return this.getStatusSummary();
    }

    const ok = await this.verifyAccountAndInstruments();
    if (ok && this.eligibleInstruments.length > 0) {
      this.ensurePersistentStream(this.eligibleInstruments);
    }
    return this.getStatusSummary();
  }

  public async verifyAccountAndInstruments(): Promise<boolean> {
    const token = this.getToken();
    const accountId = this.getAccountId();
    if (!token || !accountId) {
      this.connectionState = 'UNCONFIGURED';
      this.authenticated = false;
      this.streamConnected = false;
      this.errorMessage = 'OANDA credentials missing from backend environment.';
      this.emitStatus();
      return false;
    }

    this.connectionState = 'AUTHENTICATING';
    this.errorMessage = undefined;
    this.emitStatus();

    const headers = {
      Authorization: `Bearer ${token}`,
      'Accept-Datetime-Format': 'RFC3339',
    };

    try {
      const summaryRes = await fetch(
        `${this.getRestBaseUrl()}/v3/accounts/${encodeURIComponent(accountId)}/summary`,
        { headers, signal: AbortSignal.timeout(10000) }
      );

      if (summaryRes.status === 401 || summaryRes.status === 403) {
        this.connectionState = 'AUTH_FAILED';
        this.authenticated = false;
        this.streamConnected = false;
        this.errorMessage = `OANDA authentication rejected (HTTP ${summaryRes.status}). Verify OANDA_API_TOKEN, OANDA_ACCOUNT_ID, and OANDA_ENVIRONMENT.`;
        this.emitStatus();
        return false;
      }

      if (!summaryRes.ok) {
        this.connectionState = 'STREAM_ERROR';
        this.authenticated = false;
        this.streamConnected = false;
        this.errorMessage = `OANDA account summary failed (HTTP ${summaryRes.status}).`;
        this.emitStatus();
        return false;
      }

      const summaryJson = (await summaryRes.json()) as {
        account?: { currency?: string; id?: string };
      };
      this.accountCurrency = summaryJson.account?.currency;

      const instRes = await fetch(
        `${this.getRestBaseUrl()}/v3/accounts/${encodeURIComponent(accountId)}/instruments`,
        { headers, signal: AbortSignal.timeout(10000) }
      );

      if (!instRes.ok) {
        this.connectionState = 'INELIGIBLE';
        this.authenticated = false;
        this.streamConnected = false;
        this.errorMessage = `OANDA instruments check failed (HTTP ${instRes.status}).`;
        this.emitStatus();
        return false;
      }

      const instJson = (await instRes.json()) as {
        instruments?: OandaInstrumentMeta[];
      };

      this.instrumentMetaMap.clear();
      for (const item of instJson.instruments ?? []) {
        this.instrumentMetaMap.set(item.name, item);
      }

      const candidates =
        this.desiredInstruments.length > 0
          ? this.desiredInstruments
          : Object.values(OANDA_INSTRUMENT_MAP);

      this.eligibleInstruments = candidates.filter((sym) => this.instrumentMetaMap.has(sym));
      this.unavailableInstruments = candidates.filter((sym) => !this.instrumentMetaMap.has(sym));
      this.authenticated = true;

      if (this.eligibleInstruments.length === 0) {
        this.connectionState = 'INELIGIBLE';
        this.errorMessage =
          'Authenticated with OANDA, but none of the requested CABNEXA symbols are tradable on this account.';
        this.emitStatus();
        return false;
      }

      if (!this.streamConnected) {
        this.connectionState = 'AUTHENTICATING';
      }
      this.emitStatus();
      return true;
    } catch (err) {
      this.connectionState = 'STREAM_ERROR';
      this.authenticated = false;
      this.streamConnected = false;
      this.errorMessage =
        err instanceof Error ? `OANDA connection check failed: ${err.message}` : 'OANDA connection error';
      this.emitStatus();
      return false;
    }
  }

  public ensurePersistentStream(oandaInstruments: string[]): void {
    const normalized = Array.from(new Set(oandaInstruments.filter((s) => this.instrumentMetaMap.has(s)))).sort();
    if (normalized.length === 0 || !this.authenticated || this.stopped) return;

    const sameSet =
      normalized.length === this.activeSubscribedInstruments.length &&
      normalized.every((sym, idx) => sym === this.activeSubscribedInstruments[idx]);

    // Reuse existing persistent stream if already active for identical instrument set
    if (sameSet && this.streamAbortController && (this.streamConnected || this.connectionState === 'AUTHENTICATING')) {
      return;
    }

    this.activeSubscribedInstruments = normalized;
    this.openPricingStream();
  }

  private openPricingStream(): void {
    this.stopStreamOnly();
    if (this.stopped || !this.authenticated || this.activeSubscribedInstruments.length === 0) {
      return;
    }

    const token = this.getToken();
    const accountId = this.getAccountId();
    const instrumentsParam = this.activeSubscribedInstruments.join(',');
    const url = `${this.getStreamBaseUrl()}/v3/accounts/${encodeURIComponent(
      accountId
    )}/pricing/stream?instruments=${encodeURIComponent(instrumentsParam)}`;

    const controller = new AbortController();
    this.streamAbortController = controller;

    if (!this.heartbeatWatchdog) {
      this.heartbeatWatchdog = setInterval(() => this.checkHeartbeatTimeout(), 500);
    }

    fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        'Accept-Datetime-Format': 'RFC3339',
      },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => '');
          if (res.status === 401 || res.status === 403) {
            this.authenticated = false;
            this.connectionState = 'AUTH_FAILED';
          } else {
            this.connectionState = 'STREAM_ERROR';
          }
          this.streamConnected = false;
          this.errorMessage = `OANDA pricing stream rejected (HTTP ${res.status})${text ? `: ${text.slice(0, 120)}` : ''}`;
          this.emitStatus();
          if (res.status !== 401 && res.status !== 403) {
            this.scheduleReconnect();
          }
          return;
        }

        const wasReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.streamConnected = true;
        this.connectionState = 'CONNECTED';
        this.reconnectAttempts = 0;
        this.errorMessage = undefined;
        this.lastStreamActivityMs = Date.now();
        this.emitStatus();

        if (wasReconnect) {
          this.emit('streamRecovered', {
            instruments: [...this.activeSubscribedInstruments],
            serverTimeMs: Date.now(),
          });
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let lineBuffer = '';

        while (!controller.signal.aborted && !this.stopped) {
          const { done, value } = await reader.read();
          if (done) break;
          const receiptMs = Date.now();
          this.lastStreamActivityMs = receiptMs;

          lineBuffer += decoder.decode(value, { stream: true });
          let newlineIdx = lineBuffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const rawLine = lineBuffer.slice(0, newlineIdx).trim();
            lineBuffer = lineBuffer.slice(newlineIdx + 1);
            if (rawLine.length > 0) {
              this.processStreamLine(rawLine, receiptMs);
            }
            newlineIdx = lineBuffer.indexOf('\n');
          }
        }

        if (!controller.signal.aborted && !this.stopped) {
          this.streamConnected = false;
          this.connectionState = 'RECONNECTING';
          this.errorMessage = 'OANDA pricing stream ended unexpectedly; reconnecting.';
          this.emitStatus();
          this.scheduleReconnect();
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || this.stopped) return;
        this.streamConnected = false;
        this.connectionState = 'RECONNECTING';
        this.errorMessage =
          err instanceof Error ? `OANDA stream interrupted: ${err.message}` : 'OANDA stream error';
        this.emitStatus();
        this.scheduleReconnect();
      });
  }

  private processStreamLine(rawLine: string, receiptMs: number): void {
    try {
      const msg = JSON.parse(rawLine) as {
        type?: string;
        time?: string;
        instrument?: string;
        tradeable?: boolean;
        bids?: Array<{ price?: string }>;
        asks?: Array<{ price?: string }>;
        closeoutBid?: string;
        closeoutAsk?: string;
      };

      if (msg.type === 'HEARTBEAT') {
        const sourceMs = parseOandaTimestampMs(msg.time);
        this.lastHeartbeatAtMs = receiptMs;
        this.lastHeartbeatSourceIso = msg.time ?? new Date(sourceMs).toISOString();
        this.emit('heartbeat', {
          sourceTimeIso: this.lastHeartbeatSourceIso,
          sourceTimestampMs: sourceMs,
          serverReceiptMs: receiptMs,
        } satisfies OandaStreamHeartbeatEvent);
        return;
      }

      if (msg.type === 'PRICE' && msg.instrument) {
        const bestBid = Number(msg.bids?.[0]?.price ?? msg.closeoutBid);
        const bestAsk = Number(msg.asks?.[0]?.price ?? msg.closeoutAsk);
        if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk) || bestBid <= 0 || bestAsk <= 0) {
          return;
        }
        const precision = this.getInstrumentPrecision(msg.instrument);
        const bid = roundTo(bestBid, precision);
        const ask = roundTo(bestAsk, precision);
        const mid = roundTo((bid + ask) / 2, precision);
        const closeoutBid = Number.isFinite(Number(msg.closeoutBid)) ? Number(msg.closeoutBid) : bid;
        const closeoutAsk = Number.isFinite(Number(msg.closeoutAsk)) ? Number(msg.closeoutAsk) : ask;
        const sourceTimestampMs = parseOandaTimestampMs(msg.time);

        this.emit('price', {
          instrument: msg.instrument,
          providerEventTimeIso: msg.time ?? new Date(sourceTimestampMs).toISOString(),
          sourceTimestampMs,
          serverReceiptMs: receiptMs,
          bid,
          ask,
          mid,
          closeoutBid,
          closeoutAsk,
          tradeable: msg.tradeable !== false,
        } satisfies OandaStreamPriceEvent);
      }
    } catch {
      // Ignore partial/malformed JSON lines cleanly
    }
  }

  private checkHeartbeatTimeout(): void {
    if (!this.streamConnected || this.stopped || this.lastStreamActivityMs === null) return;
    const timeoutMs = this.getHeartbeatTimeoutMs();
    const silenceMs = Date.now() - this.lastStreamActivityMs;
    if (silenceMs > timeoutMs) {
      this.streamConnected = false;
      this.connectionState = 'RECONNECTING';
      this.errorMessage = `OANDA stream heartbeat timeout (${Math.round(silenceMs / 1000)}s > ${Math.round(timeoutMs / 1000)}s). Reconnecting...`;
      this.emit('heartbeatTimeout', {
        silenceMs,
        serverTimeMs: Date.now(),
      });
      this.emitStatus();
      this.stopStreamOnly();
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.isConfigured()) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const attempt = this.reconnectAttempts;
    this.reconnectAttempts += 1;
    const baseDelay = Math.min(15000, 1000 * Math.pow(2, Math.min(attempt, 4)));
    const jitter = Math.floor(Math.random() * 250);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      if (!this.authenticated) {
        const ok = await this.verifyAccountAndInstruments();
        if (!ok) {
          if (this.connectionState !== 'AUTH_FAILED') {
            this.scheduleReconnect();
          }
          return;
        }
      }
      this.openPricingStream();
    }, baseDelay + jitter);
  }

  private stopStreamOnly(): void {
    if (this.streamAbortController) {
      try {
        this.streamAbortController.abort();
      } catch {
        // ignore
      }
      this.streamAbortController = null;
    }
  }

  public stop(): void {
    this.stopped = true;
    this.stopStreamOnly();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatWatchdog) {
      clearInterval(this.heartbeatWatchdog);
      this.heartbeatWatchdog = null;
    }
    this.streamConnected = false;
  }

  private emitStatus(): void {
    this.emit('statusChanged', this.getStatusSummary());
  }

  /**
   * Fetch historical midpoint candles from official OANDA v20 REST endpoint.
   * For M3 (not a native OANDA granularity), deterministically aggregates official M1 candles into UTC 3-minute buckets.
   */
  public async fetchHistoricalCandles(
    oandaInstrument: string,
    timeframe: Timeframe,
    count = 140
  ): Promise<CandleBar[]> {
    const token = this.getToken();
    if (!token) {
      throw new Error('OANDA_API_TOKEN is not configured.');
    }

    const precision = this.getInstrumentPrecision(oandaInstrument);
    const needM3Aggregation = timeframe === 'M3';
    const queryGranularity = needM3Aggregation ? 'M1' : timeframe;
    const queryCount = needM3Aggregation ? Math.min(4500, count * 3 + 12) : Math.min(5000, count);

    const url = `${this.getRestBaseUrl()}/v3/instruments/${encodeURIComponent(
      oandaInstrument
    )}/candles?price=M&granularity=${encodeURIComponent(
      queryGranularity
    )}&count=${queryCount}&alignmentTimezone=UTC&smooth=false`;

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Accept-Datetime-Format': 'RFC3339',
      },
      signal: AbortSignal.timeout(12000),
    });

    if (!res.ok) {
      throw new Error(`OANDA candles endpoint returned HTTP ${res.status} for ${oandaInstrument} (${queryGranularity}).`);
    }

    const payload = (await res.json()) as {
      candles?: Array<{
        complete: boolean;
        volume: number;
        time: string;
        mid?: { o: string; h: string; l: string; c: string };
      }>;
    };

    const m1OrNativeBars: CandleBar[] = [];
    const baseSec = TIMEFRAME_SECONDS[needM3Aggregation ? 'M1' : timeframe];

    for (const c of payload.candles ?? []) {
      if (!c.mid) continue;
      const startMs = parseOandaTimestampMs(c.time);
      const timeSec = Math.floor(startMs / 1000);
      const open = roundTo(Number(c.mid.o), precision);
      const high = roundTo(Number(c.mid.h), precision);
      const low = roundTo(Number(c.mid.l), precision);
      const close = roundTo(Number(c.mid.c), precision);
      if (
        !Number.isFinite(timeSec) ||
        timeSec <= 0 ||
        !Number.isFinite(open) ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        !Number.isFinite(close) ||
        open <= 0 ||
        high <= 0 ||
        low <= 0 ||
        close <= 0 ||
        high < low ||
        high < Math.max(open, close) ||
        low > Math.min(open, close)
      ) {
        continue;
      }
      const vol = Number(c.volume);
      const safeVol = Number.isFinite(vol) && vol >= 0 ? vol : 0;
      m1OrNativeBars.push({
        time: timeSec,
        startTimestampMs: timeSec * 1000,
        endTimestampMs: (timeSec + baseSec) * 1000,
        open,
        high,
        low,
        close,
        volume: safeVol,
        tickCount: safeVol,
        source: 'OANDA_V20_MID',
        priceComponent: 'MID',
        completionStatus: c.complete ? 'COMPLETED' : 'FORMING',
      });
    }

    m1OrNativeBars.sort((a, b) => a.time - b.time);

    if (!needM3Aggregation) {
      return m1OrNativeBars.slice(-count);
    }

    // Aggregate validated OANDA M1 candles into exact UTC 3-minute (180s) buckets
    const buckets = new Map<number, CandleBar & { allComplete: boolean }>();
    const m3Sec = TIMEFRAME_SECONDS.M3;
    const nowMs = Date.now();

    for (const bar of m1OrNativeBars) {
      const bucketSec = Math.floor(bar.time / m3Sec) * m3Sec;
      const existing = buckets.get(bucketSec);
      const bucketEndMs = (bucketSec + m3Sec) * 1000;
      const barComplete = bar.completionStatus === 'COMPLETED';
      if (!existing) {
        buckets.set(bucketSec, {
          time: bucketSec,
          startTimestampMs: bucketSec * 1000,
          endTimestampMs: bucketEndMs,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          tickCount: bar.tickCount ?? bar.volume,
          source: 'OANDA_V20_M1_AGG_M3',
          priceComponent: 'MID',
          completionStatus: barComplete && bucketEndMs <= nowMs ? 'COMPLETED' : 'FORMING',
          allComplete: barComplete,
        });
      } else {
        existing.high = Math.max(existing.high, bar.high);
        existing.low = Math.min(existing.low, bar.low);
        existing.close = bar.close;
        existing.volume += bar.volume;
        existing.tickCount = (existing.tickCount ?? 0) + (bar.tickCount ?? bar.volume);
        existing.allComplete = existing.allComplete && barComplete;
        existing.completionStatus =
          existing.allComplete && bucketEndMs <= nowMs ? 'COMPLETED' : 'FORMING';
      }
    }

    return Array.from(buckets.values())
      .sort((a, b) => a.time - b.time)
      .map(({ allComplete: _ignored, ...rest }) => rest)
      .slice(-count);
  }
}

export const oandaClient = new OandaV20Client();
