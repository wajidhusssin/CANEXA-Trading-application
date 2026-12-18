import assert from 'node:assert/strict';
import {
  TIMEFRAME_SECONDS,
  aggregateEventIntoBars,
  marketFeedHub,
  roundTo,
  validateIncomingMarketEvent,
} from '../server/marketFeed.ts';
import type { CandleBar, InstrumentSpec, Timeframe } from '../src/types/cabnexa.ts';

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}:`, err instanceof Error ? err.message : err);
  }
}

function makeInstrument(overrides: Partial<InstrumentSpec>): InstrumentSpec {
  return {
    id: overrides.id ?? 'test-inst',
    requestedLabel: overrides.requestedLabel ?? 'GOLD/USD',
    brokerSymbol: overrides.brokerSymbol ?? 'XAUUSDm',
    assetClass: overrides.assetClass ?? 'Metals',
    status: 'Active',
    contractSize: overrides.contractSize ?? 100,
    minLot: 0.01,
    maxLot: 50,
    lotStep: 0.01,
    tickSize: overrides.tickSize ?? 0.01,
    tickValueUsd: overrides.tickValueUsd ?? 1,
    profitCurrency: 'USD',
    volumeBasis: overrides.volumeBasis ?? 'Broker Tick Volume',
    typicalSpreadPoints: 20,
    maxAllowedSpreadPoints: 50,
    sessions: '24/5',
    allowedTimeframes: ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'],
    checklist: {
      brokerSymbolVerified: true,
      contractSpecsKnown: true,
      sessionsAndSpreadsKnown: true,
      marketDataAndVolumeIdentified: true,
      strategyTimeframeConfigured: true,
      historicalDataAvailable: true,
    },
    exnessValidation: {
      brokerSymbolChecked: true,
      bidAskChecked: true,
      contractSpecsChecked: true,
      tickSizeChecked: true,
      tickValueChecked: true,
      volumeStepChecked: true,
      environmentChecked: true,
      verified: true,
      note: 'Deterministic test fixture',
    },
  };
}

// 1. Multiple price changes inside a single M1 candle update OHLC continuously
test('1. Multiple ticks inside one M1 candle update OHLC & extremes continuously', () => {
  const bars: CandleBar[] = [];
  const baseMs = Date.UTC(2026, 11, 18, 15, 0, 0);
  const ticks = [
    { offsetMs: 1000, price: 3635.10, qty: 0.5 },
    { offsetMs: 8000, price: 3636.85, qty: 1.2 }, // new high
    { offsetMs: 22000, price: 3634.25, qty: 0.8 }, // new low
    { offsetMs: 41000, price: 3635.95, qty: 0.3 }, // close
  ];

  for (const t of ticks) {
    aggregateEventIntoBars({
      bars,
      timeframe: 'M1',
      eventType: 'TRADE',
      providerType: 'PUBLIC_PROXY',
      price: t.price,
      tradeQty: t.qty,
      sourceTimestampMs: baseMs + t.offsetMs,
      barSource: 'PUBLIC_PROXY_TRADE',
    });
  }

  assert.equal(bars.length, 1);
  assert.equal(bars[0].open, 3635.10);
  assert.equal(bars[0].high, 3636.85);
  assert.equal(bars[0].low, 3634.25);
  assert.equal(bars[0].close, 3635.95);
  assert.equal(bars[0].volume, 2.8);
  assert.equal(bars[0].exchangeVolume, 2.8);
  assert.equal(bars[0].tradeCount, 4);
  assert.equal(bars[0].completionStatus, 'FORMING');
});

// 2. Bid/Ask BOOK_TICKER movement never pollutes exchange volume or candle OHLC
test('2. BOOK_TICKER updates quote bid/ask without polluting trade candle OHLC or volume', () => {
  const bars: CandleBar[] = [];
  const baseMs = Date.UTC(2026, 11, 18, 15, 1, 0);

  aggregateEventIntoBars({
    bars,
    timeframe: 'M1',
    eventType: 'TRADE',
    providerType: 'PUBLIC_PROXY',
    price: 1.06932,
    tradeQty: 12,
    sourceTimestampMs: baseMs + 5000,
    barSource: 'PUBLIC_PROXY_TRADE',
  });

  const q1 = aggregateEventIntoBars({
    bars,
    timeframe: 'M1',
    eventType: 'BOOK_TICKER',
    providerType: 'PUBLIC_PROXY',
    price: 1.06999,
    tradeQty: 0,
    sourceTimestampMs: null,
    barSource: 'PUBLIC_PROXY_TRADE',
  });

  assert.equal(q1.action, 'IGNORED_QUOTE_ONLY');
  assert.equal(bars[0].open, 1.06932);
  assert.equal(bars[0].high, 1.06932);
  assert.equal(bars[0].low, 1.06932);
  assert.equal(bars[0].close, 1.06932);
  assert.equal(bars[0].volume, 12);
  assert.equal(bars[0].tradeCount, 1);
});

// 3. Timeframe boundary rollover across M1, M3, M5, M15, M30, H1 preserving history
test('3. Exact UTC boundary rollover across M1/M3/M5/M15/M30/H1 preserves prior history', () => {
  const tfs: Timeframe[] = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];
  const startSec = Date.UTC(2026, 11, 18, 16, 0, 0) / 1000;

  for (const tf of tfs) {
    const tfSec = TIMEFRAME_SECONDS[tf];
    const bars: CandleBar[] = [];
    const r1 = aggregateEventIntoBars({
      bars,
      timeframe: tf,
      eventType: 'OANDA_PRICE',
      providerType: 'OANDA_V20',
      price: 1.07001,
      tradeQty: 0,
      sourceTimestampMs: (startSec + 10) * 1000,
      barSource: 'OANDA_V20_MID',
    });
    const r2 = aggregateEventIntoBars({
      bars,
      timeframe: tf,
      eventType: 'OANDA_PRICE',
      providerType: 'OANDA_V20',
      price: 1.07015,
      tradeQty: 0,
      sourceTimestampMs: (startSec + tfSec - 1) * 1000,
      barSource: 'OANDA_V20_MID',
    });
    const r3 = aggregateEventIntoBars({
      bars,
      timeframe: tf,
      eventType: 'OANDA_PRICE',
      providerType: 'OANDA_V20',
      price: 1.07025,
      tradeQty: 0,
      sourceTimestampMs: (startSec + tfSec) * 1000,
      barSource: 'OANDA_V20_MID',
    });

    assert.equal(r1.action, 'OPENED_NEW');
    assert.equal(r2.action, 'UPDATED_EXISTING');
    assert.equal(r3.action, 'OPENED_NEW');
    assert.equal(bars.length, 2);
    assert.equal(bars[0].time, startSec);
    assert.equal(bars[0].completionStatus, 'COMPLETED');
    assert.equal(bars[0].high, 1.07015);
    assert.equal(bars[0].brokerTickVolume, 2);
    assert.equal(bars[1].time, startSec + tfSec);
    assert.equal(bars[1].completionStatus, 'FORMING');
    assert.equal(bars[1].open, 1.07025);
    assert.equal(bars[1].brokerTickVolume, 1);
  }
});

// 4. Duplicate, out-of-order, symbol mismatch, and missing timestamp rejection
test('4. Rejects duplicate, out-of-order, wrong-symbol, and invalid timestamp ticks', () => {
  const now = Date.now();
  const base = {
    expectedSymbol: 'EURUSDT',
    incomingSymbol: 'EURUSDT',
    eventType: 'TRADE' as const,
    price: 1.06935,
    tradeQty: 5,
    serverReceiptMs: now,
  };

  assert.deepEqual(
    validateIncomingMarketEvent({
      ...base,
      sourceTimestampMs: now - 100,
      lastAcceptedSourceTsMs: now - 200,
      eventUniqueId: 1001,
      lastAcceptedUniqueId: 1000,
    }),
    { ok: true }
  );

  // Duplicate trade ID
  assert.deepEqual(
    validateIncomingMarketEvent({
      ...base,
      sourceTimestampMs: now - 100,
      lastAcceptedSourceTsMs: now - 100,
      eventUniqueId: 1001,
      lastAcceptedUniqueId: 1001,
    }),
    { ok: false, reason: 'DUPLICATE' }
  );

  // Out-of-order trade timestamp
  assert.deepEqual(
    validateIncomingMarketEvent({
      ...base,
      sourceTimestampMs: now - 500,
      lastAcceptedSourceTsMs: now - 100,
      eventUniqueId: 1002,
      lastAcceptedUniqueId: 1001,
    }),
    { ok: false, reason: 'OUT_OF_ORDER' }
  );

  // Symbol mismatch
  assert.deepEqual(
    validateIncomingMarketEvent({
      ...base,
      incomingSymbol: 'BTCUSDT',
      sourceTimestampMs: now - 50,
      lastAcceptedSourceTsMs: null,
    }),
    { ok: false, reason: 'SYMBOL_MISMATCH' }
  );

  // Missing source timestamp on executed trade
  assert.deepEqual(
    validateIncomingMarketEvent({
      ...base,
      sourceTimestampMs: null,
      lastAcceptedSourceTsMs: null,
    }),
    { ok: false, reason: 'INVALID_PAYLOAD' }
  );

  // Out-of-order BOOK_TICKER updateId
  assert.deepEqual(
    validateIncomingMarketEvent({
      expectedSymbol: 'PAXGUSDT',
      incomingSymbol: 'PAXGUSDT',
      eventType: 'BOOK_TICKER',
      bid: 3636.68,
      ask: 3636.69,
      sourceTimestampMs: null,
      serverReceiptMs: now,
      lastAcceptedSourceTsMs: null,
      eventUniqueId: 90,
      lastAcceptedUniqueId: 100,
    }),
    { ok: false, reason: 'OUT_OF_ORDER' }
  );
});

// 5. Precision rounding for EUR/USD (5 dp), GOLD/USD (2 dp), TECUSD (1 dp), BTC proxy (2 dp)
test('5. Exact digit precision across instruments avoids collapsing sub-pip/penny ticks', () => {
  assert.equal(roundTo(1.069344, 5), 1.06934);
  assert.equal(roundTo(1.069356, 5), 1.06936);
  assert.notEqual(roundTo(1.06934, 5), roundTo(1.06936, 5));
  assert.equal(roundTo(45792.31, 2), 45792.31);
  assert.equal(roundTo(45792.32, 2), 45792.32);
  assert.notEqual(roundTo(45792.31, 2), roundTo(45792.32, 2));
  assert.equal(roundTo(3636.68, 2), 3636.68);
  assert.equal(roundTo(21450.5, 1), 21450.5);
});

// 6. EXNESS_BRIDGE separates quote-only updates from genuine broker tick volume
test('6. EXNESS_BRIDGE separates quote updates from genuine broker tick volume', () => {
  const quoteBars: CandleBar[] = [];
  const t0 = Date.UTC(2026, 11, 18, 15, 10, 5);
  aggregateEventIntoBars({
    bars: quoteBars,
    timeframe: 'M1',
    eventType: 'EXNESS_BRIDGE',
    providerType: 'EXNESS_BRIDGE',
    price: 3636.50,
    tradeQty: 0,
    sourceTimestampMs: t0,
    barSource: 'EXNESS_BRIDGE',
  });
  aggregateEventIntoBars({
    bars: quoteBars,
    timeframe: 'M1',
    eventType: 'EXNESS_BRIDGE',
    providerType: 'EXNESS_BRIDGE',
    price: 3636.75,
    tradeQty: 0,
    sourceTimestampMs: t0 + 500,
    barSource: 'EXNESS_BRIDGE',
  });
  assert.equal(quoteBars.length, 1);
  assert.equal(quoteBars[0].quoteCount, 2);
  assert.equal(quoteBars[0].tradeCount, 0);
  assert.equal(quoteBars[0].volumeSourceType, 'UNAVAILABLE');
  assert.equal(quoteBars[0].volumeAvailable, false);
  assert.equal(quoteBars[0].volume, 0);
  assert.equal(quoteBars[0].brokerTickVolume, null);
  assert.equal(quoteBars[0].exchangeVolume, null);

  const volBars: CandleBar[] = [];
  aggregateEventIntoBars({
    bars: volBars,
    timeframe: 'M1',
    eventType: 'EXNESS_BRIDGE',
    providerType: 'EXNESS_BRIDGE',
    price: 3636.50,
    tradeQty: 0,
    brokerTickVolume: 3,
    sourceTimestampMs: t0,
    barSource: 'EXNESS_BRIDGE',
  });
  aggregateEventIntoBars({
    bars: volBars,
    timeframe: 'M1',
    eventType: 'EXNESS_BRIDGE',
    providerType: 'EXNESS_BRIDGE',
    price: 3636.75,
    tradeQty: 0,
    brokerTickVolume: 2,
    sourceTimestampMs: t0 + 500,
    barSource: 'EXNESS_BRIDGE',
  });
  assert.equal(volBars[0].volumeSourceType, 'BROKER_TICK_VOLUME');
  assert.equal(volBars[0].volumeAvailable, true);
  assert.equal(volBars[0].brokerTickVolume, 5);
  assert.equal(volBars[0].volume, 5);
  assert.equal(volBars[0].quoteCount, 2);
  assert.equal(volBars[0].tradeCount, 0);
  assert.equal(volBars[0].high, 3636.75);
  assert.equal(volBars[0].exchangeVolume, null);
});

// 7. Disconnected/stale safety: unlinked instrument and stale timestamps never report FRESH
test('7. Unverified/stale feeds report DISCONNECTED or STALE, never FRESH', () => {
  const gold = makeInstrument({ id: 'test-gold-stale', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
  marketFeedHub.syncInstruments([gold], false, false);
  const telDisabled = marketFeedHub.getTelemetry(gold, 'M1');
  assert.equal(telDisabled.feedStatus, 'DISCONNECTED');
  assert.equal(telDisabled.isProxyData, true);
  assert.equal(telDisabled.proxyWarningLabel, 'PROXY DATA — NOT BROKER DATA');

  // Pending validation instrument stays DISCONNECTED
  const tec = makeInstrument({ id: 'test-tecusd-unverified', requestedLabel: 'TECUSD', brokerSymbol: 'UNCONFIRMED' });
  tec.status = 'Pending Validation';
  tec.checklist.brokerSymbolVerified = false;
  marketFeedHub.syncInstruments([tec], false, true);
  const telTec = marketFeedHub.getTelemetry(tec, 'M1');
  assert.equal(telTec.feedStatus, 'DISCONNECTED');
});

// 8. Live ingestion sequence check on isolated test instrument (no real broker orders)
test('8. ingestExternalExnessTick rejects missing sourceTimestampMs and emits monotonic seq', () => {
  const inst = makeInstrument({ id: 'test-exness-seq', requestedLabel: 'EUR/USD', brokerSymbol: 'EURUSDm', tickSize: 0.00001 });
  marketFeedHub.syncInstruments([inst], false, true);

  const rejected = marketFeedHub.ingestExternalExnessTick({
    instrumentId: inst.id,
    bid: 1.06930,
    ask: 1.06938,
    sourceTimestampMs: undefined,
  });
  assert.equal(rejected, null);

  const now = Date.now();
  const t1 = marketFeedHub.ingestExternalExnessTick({
    instrumentId: inst.id,
    bid: 1.06930,
    ask: 1.06938,
    sourceTimestampMs: now - 100,
  });
  const t2 = marketFeedHub.ingestExternalExnessTick({
    instrumentId: inst.id,
    bid: 1.06932,
    ask: 1.06940,
    sourceTimestampMs: now - 50,
  });
  assert.ok(t1 && t2);
  assert.equal(t2.seq, t1.seq + 1);
  assert.equal(t1.spreadPoints, 8);
  assert.equal(t2.bid, 1.06932);
  assert.equal(t2.ask, 1.0694);
  assert.equal(t2.providerType, 'EXNESS_BRIDGE');
});

console.log(`\nLive Chart Tick Tests Summary: ${passed}/${passed + failed} passed.`);
if (failed > 0) process.exit(1);
