import { EventEmitter } from 'events';
import { WebSocket } from 'ws';
import type {
  CandleBar,
  FeedStatus,
  FeedTelemetry,
  InstrumentSpec,
  MarketTick,
  Timeframe,
} from '../src/types/cabnexa.ts';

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
  sourceName: string;
  volumeBasis: string;
  decimals: number;
}

export const SOURCE_SYMBOL_MAP: Record<string, SourceMapping> = {
  'GOLD/USD': {
    sourceSymbol: 'PAXGUSDT',
    sourceName: 'Binance Spot Public Stream (PAXGUSDT Gold Proxy · Non-Exness)',
    volumeBasis: 'Exchange Trade Volume (PAXGUSDT Proxy)',
    decimals: 2,
  },
  'EUR/USD': {
    sourceSymbol: 'EURUSDT',
    sourceName: 'Binance Spot Public Stream (EURUSDT Proxy · Non-Exness)',
    volumeBasis: 'Exchange Trade Volume (EURUSDT Proxy)',
    decimals: 5,
  },
  BitcoinUSD: {
    sourceSymbol: 'BTCUSDT',
    sourceName: 'Binance Spot Public Stream (BTCUSDT · Non-Exness)',
    volumeBasis: 'Exchange Trade Volume (BTCUSDT)',
    decimals: 2,
  },
  EthereumUSD: {
    sourceSymbol: 'ETHUSDT',
    sourceName: 'Binance Spot Public Stream (ETHUSDT · Non-Exness)',
    volumeBasis: 'Exchange Trade Volume (ETHUSDT)',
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

export const STALE_DELAYED_MS = 5000;
export const STALE_DISCONNECTED_MS = 20000;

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

interface InstrumentFeedRuntime {
  instrument: InstrumentSpec;
  mapping: SourceMapping | null;
  barsByTf: Map<Timeframe, CandleBar[]>;
  seq: number;
  lastTick: MarketTick | null;
  lastTickReceivedAtMs: number | null;
  lastSourceTimestampMs: number | null;
  lastBid: number | null;
  lastAsk: number | null;
  tickTimestamps60s: number[];
  recentTicks: MarketTick[];
  lastEmittedStatus: FeedStatus;
  exnessBridgeActive: boolean;
}

class MarketDataFeedHub extends EventEmitter {
  private feeds = new Map<string, InstrumentFeedRuntime>();
  private symbolToInstIds = new Map<string, string[]>();
  private gatewayConnected = true;
  private upstreamWs: WebSocket | null = null;
  private upstreamConnected = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private started = false;

  public start(instruments: InstrumentSpec[], gatewayConnected: boolean): void {
    this.gatewayConnected = gatewayConnected;
    this.syncInstruments(instruments, gatewayConnected);

    if (!this.started) {
      this.started = true;
      this.connectUpstreamStream();
      this.watchdogTimer = setInterval(() => this.evaluateStaleStates(), 1000);
    }
  }

  public syncInstruments(instruments: InstrumentSpec[], gatewayConnected: boolean): void {
    const prevConnected = this.gatewayConnected;
    this.gatewayConnected = gatewayConnected;
    this.symbolToInstIds.clear();

    for (const inst of instruments) {
      const mapping = SOURCE_SYMBOL_MAP[inst.requestedLabel] ?? null;
      const existing = this.feeds.get(inst.id);
      if (existing) {
        existing.instrument = inst;
        existing.mapping = mapping;
      } else {
        this.feeds.set(inst.id, {
          instrument: inst,
          mapping,
          barsByTf: new Map(),
          seq: 0,
          lastTick: null,
          lastTickReceivedAtMs: null,
          lastSourceTimestampMs: null,
          lastBid: null,
          lastAsk: null,
          tickTimestamps60s: [],
          recentTicks: [],
          lastEmittedStatus: 'DISCONNECTED',
          exnessBridgeActive: false,
        });
      }

      if (mapping && inst.status === 'Active' && isChecklistComplete(inst)) {
        const key = mapping.sourceSymbol.toUpperCase();
        const arr = this.symbolToInstIds.get(key) ?? [];
        arr.push(inst.id);
        this.symbolToInstIds.set(key, arr);
      }
    }

    if (prevConnected !== gatewayConnected) {
      if (!gatewayConnected) {
        for (const feed of this.feeds.values()) {
          feed.lastEmittedStatus = 'DISCONNECTED';
        }
      }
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
    return this.upstreamConnected;
  }

  private connectUpstreamStream(): void {
    if (this.upstreamWs) {
      try {
        this.upstreamWs.close();
      } catch {
        // ignore
      }
      this.upstreamWs = null;
    }

    const streams = ['btcusdt', 'ethusdt', 'eurusdt', 'paxgusdt']
      .flatMap((s) => [`${s}@bookTicker`, `${s}@trade`])
      .join('/');

    const url = `wss://stream.binance.com:9443/stream?streams=${streams}`;
    const ws = new WebSocket(url);
    this.upstreamWs = ws;

    ws.on('open', () => {
      this.upstreamConnected = true;
      this.reconnectAttempt = 0;
    });

    ws.on('message', (raw) => {
      if (!this.gatewayConnected) return;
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

    ws.on('error', () => {
      this.upstreamConnected = false;
    });

    ws.on('close', () => {
      this.upstreamConnected = false;
      this.upstreamWs = null;
      this.evaluateStaleStates();
      const delay = Math.min(15000, 1000 * Math.pow(2, this.reconnectAttempt));
      this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 5);
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectUpstreamStream(), delay);
    });
  }

  private handleBinanceMessage(data: Record<string, unknown>): void {
    const symbol = typeof data.s === 'string' ? data.s.toUpperCase() : '';
    if (!symbol) return;
    const instIds = this.symbolToInstIds.get(symbol);
    if (!instIds || instIds.length === 0) return;

    const receivedAtMs = Date.now();
    const eventTypeStr = typeof data.e === 'string' ? data.e : 'bookTicker';

    for (const instId of instIds) {
      const feed = this.feeds.get(instId);
      if (!feed || !feed.mapping) continue;
      if (feed.exnessBridgeActive) continue; // Prefer real Exness bridge ticks if ever connected

      const decimals = feed.mapping.decimals;
      let bid = feed.lastBid;
      let ask = feed.lastAsk;
      let mid = feed.lastTick?.mid ?? null;
      let tradeQty = 0;
      let sourceTimestampMs = receivedAtMs;
      let tickType: MarketTick['eventType'] = 'BOOK_TICKER';

      if (eventTypeStr === 'trade') {
        tickType = 'TRADE';
        const price = Number(data.p);
        const qty = Number(data.q);
        const tradeTime = Number(data.T || data.E);
        if (!Number.isFinite(price) || price <= 0) continue;
        sourceTimestampMs = Number.isFinite(tradeTime) && tradeTime > 0 ? tradeTime : receivedAtMs;
        tradeQty = Number.isFinite(qty) && qty > 0 ? qty : 0;

        if (bid !== null && ask !== null && price >= bid && price <= ask) {
          mid = roundTo((bid + ask) / 2, decimals);
        } else {
          const halfSpread =
            bid !== null && ask !== null
              ? (ask - bid) / 2
              : (feed.instrument.typicalSpreadPoints * feed.instrument.tickSize) / 2;
          bid = roundTo(price - halfSpread, decimals);
          ask = roundTo(price + halfSpread, decimals);
          mid = roundTo(price, decimals);
        }
      } else {
        // Spot @bookTicker event
        const b = Number(data.b);
        const a = Number(data.a);
        if (!Number.isFinite(b) || !Number.isFinite(a) || b <= 0 || a <= 0) continue;
        bid = roundTo(b, decimals);
        ask = roundTo(a, decimals);
        mid = roundTo((bid + ask) / 2, decimals);
        const evtTime = Number(data.E);
        sourceTimestampMs = Number.isFinite(evtTime) && evtTime > 0 ? evtTime : receivedAtMs;
      }

      if (bid === null || ask === null || mid === null) continue;
      feed.lastBid = bid;
      feed.lastAsk = ask;

      const spreadPoints =
        feed.instrument.tickSize > 0
          ? Math.max(0, Math.round((ask - bid) / feed.instrument.tickSize))
          : 0;

      this.recordAndBroadcastTick(feed, {
        eventType: tickType,
        sourceSymbol: feed.mapping.sourceSymbol,
        sourceName: feed.mapping.sourceName,
        sourceTimestampMs,
        serverTimeMs: receivedAtMs,
        bid,
        ask,
        mid,
        spreadPoints,
        tradeQty,
        volumeBasis: feed.mapping.volumeBasis,
      });
    }
  }

  /**
   * Optional ingestion endpoint for a real Exness MT5/MT4 EA bridge when configured.
   */
  public ingestExternalExnessTick(params: {
    instrumentId: string;
    bid: number;
    ask: number;
    sourceTimestampMs?: number;
    tradeQty?: number;
  }): MarketTick | null {
    const feed = this.feeds.get(params.instrumentId);
    if (!feed || !this.gatewayConnected) return null;

    const decimals = PRICE_SEEDS[feed.instrument.requestedLabel]?.decimals ?? 2;
    const bid = roundTo(params.bid, decimals);
    const ask = roundTo(params.ask, decimals);
    const mid = roundTo((bid + ask) / 2, decimals);
    const nowMs = Date.now();
    const spreadPoints =
      feed.instrument.tickSize > 0
        ? Math.max(0, Math.round((ask - bid) / feed.instrument.tickSize))
        : 0;

    feed.exnessBridgeActive = true;
    feed.lastBid = bid;
    feed.lastAsk = ask;

    return this.recordAndBroadcastTick(feed, {
      eventType: 'EXNESS_BRIDGE',
      sourceSymbol: feed.instrument.brokerSymbol,
      sourceName: 'Exness Demo Bridge (Direct Push)',
      sourceTimestampMs: params.sourceTimestampMs ?? nowMs,
      serverTimeMs: nowMs,
      bid,
      ask,
      mid,
      spreadPoints,
      tradeQty: params.tradeQty ?? 1,
      volumeBasis: 'Tick Volume (Exness Demo Bridge)',
    });
  }

  private recordAndBroadcastTick(
    feed: InstrumentFeedRuntime,
    data: Omit<MarketTick, 'seq' | 'instrumentId' | 'brokerSymbol'>
  ): MarketTick {
    feed.seq += 1;
    const tick: MarketTick = {
      seq: feed.seq,
      instrumentId: feed.instrument.id,
      brokerSymbol: feed.instrument.brokerSymbol,
      ...data,
    };

    feed.lastTick = tick;
    feed.lastTickReceivedAtMs = tick.serverTimeMs;
    feed.lastSourceTimestampMs = tick.sourceTimestampMs;

    feed.tickTimestamps60s.push(tick.serverTimeMs);
    const cutoff = tick.serverTimeMs - 60000;
    while (feed.tickTimestamps60s.length > 0 && feed.tickTimestamps60s[0] < cutoff) {
      feed.tickTimestamps60s.shift();
    }

    feed.recentTicks.unshift(tick);
    if (feed.recentTicks.length > 40) {
      feed.recentTicks.pop();
    }

    // Update every cached timeframe series in-place using exact UTC bucket boundaries
    const tickSec = Math.floor(tick.sourceTimestampMs / 1000);
    for (const [tf, bars] of feed.barsByTf.entries()) {
      if (bars.length === 0) continue;
      const tfSec = TIMEFRAME_SECONDS[tf];
      const bucketTime = Math.floor(tickSec / tfSec) * tfSec;
      const lastBar = bars[bars.length - 1];

      if (bucketTime > lastBar.time) {
        bars.push({
          time: bucketTime,
          open: tick.mid,
          high: tick.mid,
          low: tick.mid,
          close: tick.mid,
          volume: tick.tradeQty,
          relativeVolume: 1.0,
          spreadRatio: 1.0,
        });
        if (bars.length > 200) {
          bars.shift();
        }
      } else if (bucketTime === lastBar.time) {
        lastBar.high = Math.max(lastBar.high, tick.mid);
        lastBar.low = Math.min(lastBar.low, tick.mid);
        lastBar.close = tick.mid;
        if (tick.tradeQty > 0) {
          lastBar.volume = roundTo(lastBar.volume + tick.tradeQty, 4);
        }
      }
    }

    const prevStatus = feed.lastEmittedStatus;
    feed.lastEmittedStatus = 'LIVE';
    if (prevStatus !== 'LIVE') {
      this.emit('feedStatus', {
        instrumentId: feed.instrument.id,
        status: 'LIVE' as FeedStatus,
        reason: `Tick stream active (${tick.sourceName})`,
        serverTimeMs: tick.serverTimeMs,
        lastTickReceivedAtMs: feed.lastTickReceivedAtMs,
        ticksLast60s: feed.tickTimestamps60s.length,
      });
    }

    this.emit('tick', {
      tick,
      ticksLast60s: feed.tickTimestamps60s.length,
    });

    return tick;
  }

  public computeInstrumentStatus(feed: InstrumentFeedRuntime): FeedStatus {
    if (!this.gatewayConnected) return 'DISCONNECTED';
    if (!feed.exnessBridgeActive && !this.upstreamConnected) return 'DISCONNECTED';
    if (feed.instrument.status !== 'Active' || !isChecklistComplete(feed.instrument)) {
      return 'DISCONNECTED';
    }
    if (feed.lastTickReceivedAtMs === null) {
      return this.upstreamConnected ? 'DELAYED' : 'DISCONNECTED';
    }
    const ageMs = Date.now() - feed.lastTickReceivedAtMs;
    if (ageMs > STALE_DISCONNECTED_MS) return 'DISCONNECTED';
    if (ageMs > STALE_DELAYED_MS) return 'DELAYED';
    return 'LIVE';
  }

  private evaluateStaleStates(): void {
    const nowMs = Date.now();
    for (const feed of this.feeds.values()) {
      // Prune 60s window continuously even when no ticks arrive
      const cutoff = nowMs - 60000;
      while (feed.tickTimestamps60s.length > 0 && feed.tickTimestamps60s[0] < cutoff) {
        feed.tickTimestamps60s.shift();
      }

      const nextStatus = this.computeInstrumentStatus(feed);
      if (nextStatus !== feed.lastEmittedStatus) {
        feed.lastEmittedStatus = nextStatus;
        const ageSec = feed.lastTickReceivedAtMs
          ? Math.round((nowMs - feed.lastTickReceivedAtMs) / 1000)
          : null;
        const reason =
          nextStatus === 'LIVE'
            ? 'Live ticks receiving within threshold'
            : nextStatus === 'DELAYED'
              ? `No tick received for ${ageSec ?? '>5'}s (stale threshold ${STALE_DELAYED_MS / 1000}s)`
              : !this.gatewayConnected
                ? 'Demo broker gateway disconnected'
                : !this.upstreamConnected
                  ? 'Upstream market stream disconnected'
                  : `No ticks received for ${ageSec ?? '>20'}s`;

        this.emit('feedStatus', {
          instrumentId: feed.instrument.id,
          status: nextStatus,
          reason,
          serverTimeMs: nowMs,
          lastTickReceivedAtMs: feed.lastTickReceivedAtMs,
          ticksLast60s: feed.tickTimestamps60s.length,
        });
      }
    }
  }

  public async ensureHistoricalBars(
    instrument: InstrumentSpec,
    timeframe: Timeframe,
    limit = 140
  ): Promise<CandleBar[]> {
    let feed = this.feeds.get(instrument.id);
    if (!feed) {
      this.syncInstruments([instrument], this.gatewayConnected);
      feed = this.feeds.get(instrument.id)!;
    }

    const mapping = feed.mapping;
    if (!mapping || instrument.status !== 'Active' || !isChecklistComplete(instrument)) {
      return [];
    }

    const existing = feed.barsByTf.get(timeframe);
    if (existing && existing.length >= limit) {
      // Check if the latest bar's bucket is aligned with current UTC bucket; if a new bucket started while idle, fetch fresh or roll
      const tfSec = TIMEFRAME_SECONDS[timeframe];
      const currentBucket = Math.floor(Math.floor(Date.now() / 1000) / tfSec) * tfSec;
      const last = existing[existing.length - 1];
      if (currentBucket - last.time <= tfSec * 2) {
        return existing.slice(-limit);
      }
    }

    const fetchLimit = Math.max(limit, 140);
    const interval = BINANCE_INTERVAL[timeframe];
    const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(
      mapping.sourceSymbol
    )}&interval=${encodeURIComponent(interval)}&limit=${fetchLimit}`;

    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Upstream klines request failed (${res.status}) for ${mapping.sourceSymbol}.`);
    }

    const rawKlines = (await res.json()) as Array<
      [number, string, string, string, string, string, ...unknown[]]
    >;

    const bars: CandleBar[] = rawKlines.map((k) => ({
      time: Math.floor(k[0] / 1000),
      open: roundTo(Number(k[1]), mapping.decimals),
      high: roundTo(Number(k[2]), mapping.decimals),
      low: roundTo(Number(k[3]), mapping.decimals),
      close: roundTo(Number(k[4]), mapping.decimals),
      volume: roundTo(Number(k[5]), 4),
    }));

    // If a live tick has already arrived more recently than the kline snapshot, merge it cleanly
    if (feed.lastTick && bars.length > 0) {
      const tfSec = TIMEFRAME_SECONDS[timeframe];
      const tickBucket = Math.floor(Math.floor(feed.lastTick.sourceTimestampMs / 1000) / tfSec) * tfSec;
      const last = bars[bars.length - 1];
      if (tickBucket === last.time) {
        last.high = Math.max(last.high, feed.lastTick.mid);
        last.low = Math.min(last.low, feed.lastTick.mid);
        last.close = feed.lastTick.mid;
      } else if (tickBucket > last.time) {
        bars.push({
          time: tickBucket,
          open: feed.lastTick.mid,
          high: feed.lastTick.mid,
          low: feed.lastTick.mid,
          close: feed.lastTick.mid,
          volume: feed.lastTick.tradeQty,
        });
      }
    }

    this.enrichCabMetrics(bars);
    feed.barsByTf.set(timeframe, bars);
    return bars.slice(-limit);
  }

  private enrichCabMetrics(bars: CandleBar[]): void {
    for (let i = 0; i < bars.length; i++) {
      const startLookback = Math.max(0, i - 20);
      const windowBars = bars.slice(startLookback, i);
      if (windowBars.length >= 5) {
        const avgVol = windowBars.reduce((acc, b) => acc + b.volume, 0) / windowBars.length;
        const avgSpread =
          windowBars.reduce((acc, b) => acc + (b.high - b.low), 0) / windowBars.length;
        bars[i].relativeVolume = roundTo(bars[i].volume / Math.max(avgVol, 1e-6), 2);
        bars[i].spreadRatio = roundTo(
          (bars[i].high - bars[i].low) / Math.max(avgSpread, 1e-6),
          2
        );
        if (
          i < bars.length - 1 &&
          bars[i].close < bars[i].open &&
          (bars[i].relativeVolume ?? 1) >= 1.85 &&
          (bars[i].spreadRatio ?? 1) >= 1.45
        ) {
          bars[i].isCabCandidate = true;
          bars[i].cabDirection = 'BULLISH_CLIMAX';
        }
      } else {
        bars[i].relativeVolume = 1.0;
        bars[i].spreadRatio = 1.0;
      }
    }
  }

  public getTelemetry(instrument: InstrumentSpec): FeedTelemetry {
    const feed = this.feeds.get(instrument.id);
    const mapping = feed?.mapping ?? SOURCE_SYMBOL_MAP[instrument.requestedLabel] ?? null;

    const nowMs = Date.now();
    if (feed) {
      const cutoff = nowMs - 60000;
      while (feed.tickTimestamps60s.length > 0 && feed.tickTimestamps60s[0] < cutoff) {
        feed.tickTimestamps60s.shift();
      }
    }

    const status = feed ? this.computeInstrumentStatus(feed) : 'DISCONNECTED';

    return {
      actualSource: feed?.exnessBridgeActive
        ? 'Exness Demo Bridge (Direct Push)'
        : mapping
          ? `${mapping.sourceName} · Exness MT5 Bridge: Not Connected`
          : 'No Upstream Feed Mapped (Unverified Instrument)',
      exnessBridgeConnected: Boolean(feed?.exnessBridgeActive),
      upstreamConnected: this.upstreamConnected,
      feedStatus: status,
      lastTickReceivedAtMs: feed?.lastTickReceivedAtMs ?? null,
      lastSourceTimestampMs: feed?.lastSourceTimestampMs ?? null,
      ticksLast60s: feed?.tickTimestamps60s.length ?? 0,
      staleThresholdMs: STALE_DELAYED_MS,
      disconnectThresholdMs: STALE_DISCONNECTED_MS,
      candlePriceBasis: 'MID_AND_TRADE',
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
      this.enrichCabMetrics(bars);
    }

    const feed = this.feeds.get(instrument.id);
    const telemetry = this.getTelemetry(instrument);
    const nowMs = Date.now();

    return {
      bars,
      latestTick: feed?.lastTick ?? null,
      lastSeq: feed?.seq ?? 0,
      serverTimeIso: new Date(nowMs).toISOString(),
      serverTimeMs: nowMs,
      volumeSource: telemetry.exnessBridgeConnected
        ? 'Tick Volume (Exness Demo Bridge)'
        : feed?.mapping?.volumeBasis ?? instrument.volumeBasis,
      dataGaps: 0,
      isStale: telemetry.feedStatus !== 'LIVE',
      telemetry,
    };
  }

  /**
   * Synchronous read from cached bars (used by CAB scanner after historical bars are warmed).
   */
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
      this.enrichCabMetrics(bars);
    }
    const telemetry = this.getTelemetry(instrument);
    const nowMs = Date.now();

    return {
      bars,
      latestTick: feed?.lastTick ?? null,
      lastSeq: feed?.seq ?? 0,
      serverTimeIso: new Date(nowMs).toISOString(),
      serverTimeMs: nowMs,
      volumeSource: telemetry.exnessBridgeConnected
        ? 'Tick Volume (Exness Demo Bridge)'
        : feed?.mapping?.volumeBasis ?? instrument.volumeBasis,
      dataGaps: 0,
      isStale: telemetry.feedStatus !== 'LIVE',
      telemetry,
    };
  }

  public getLastSeq(instrumentId: string): number {
    return this.feeds.get(instrumentId)?.seq ?? 0;
  }
}

export const marketFeedHub = new MarketDataFeedHub();
