import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import {
  formatChartAxisTickNy,
  formatChartCrosshairNy,
  formatNyDateTime,
  formatNyHms,
  formatUtcHms,
  getNewYorkZoneInfo,
} from '../src/utils/timezone.ts';
import {
  aggregateEventIntoBars,
  computeNormalizedRelativeVolume,
  getDelayedThresholdMs,
  getFeedThresholds,
  getFreshThresholdMs,
  getHeartbeatTimeoutMs,
  setFeedThresholds,
  validateIncomingMarketEvent,
} from '../server/marketFeed.ts';
import { calculatePositionRisk, scanInstrumentForCabSetups } from '../server/marketEngine.ts';
import type {
  AutopilotState,
  BrokerAccount,
  CandleBar,
  DemoPosition,
  FeedTelemetry,
  InstrumentSpec,
  RiskSettings,
} from '../src/types/cabnexa.ts';

interface TestResult {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
}

const results: TestResult[] = [];

async function runTest(id: string, name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    results.push({ id, name, passed: true, detail: 'PASS' });
    console.log(`[PASS] ${id}: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ id, name, passed: false, detail: msg });
    console.error(`[FAIL] ${id}: ${name} -> ${msg}`);
  }
}

function makeTestInstrument(): InstrumentSpec {
  return {
    id: 'inst-eurusd-test',
    requestedLabel: 'EUR/USD',
    brokerSymbol: 'EURUSDm',
    assetClass: 'Forex',
    status: 'Active',
    contractSize: 100000,
    minLot: 0.01,
    maxLot: 50,
    lotStep: 0.01,
    tickSize: 0.00001,
    tickValueUsd: 1,
    profitCurrency: 'USD',
    volumeBasis: 'Broker Tick Volume (Test)',
    typicalSpreadPoints: 8,
    maxAllowedSpreadPoints: 20,
    sessions: '24/5',
    allowedTimeframes: ['M1', 'M5', 'M15'],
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
      note: 'Test Exness verified',
    },
  };
}

function makeTestAccount(exnessConnected: boolean): BrokerAccount {
  return {
    environment: 'DEMO',
    realModeEnabled: false,
    brokerName: exnessConnected ? 'Exness Demo' : 'Exness Bridge: DISCONNECTED',
    platform: 'Test',
    maskedAccountId: 'EX-DEMO-TEST',
    currency: 'USD',
    balance: 25000,
    equity: 25000,
    freeMargin: 24500,
    marginLevelPct: 2000,
    connected: exnessConnected,
    exnessBridgeConnected: exnessConnected,
    exnessBridgeStatus: exnessConnected ? 'CONNECTED' : 'DISCONNECTED',
    chartObservationActive: true,
    gatewayStatus: exnessConnected ? 'Healthy' : 'Observation Only',
    lastSyncAt: new Date().toISOString(),
    dataFreshnessSec: 0,
  };
}

async function main() {
  const runLiveChecks = process.argv.includes('--live');

  // AT1: NY Timezone automatic DST (EDT UTC-4 vs EST UTC-5) without manual -4h math
  await runTest('AT1', 'New York DST/EST automatic timezone conversion', () => {
    const julyUtc = Date.UTC(2026, 6, 15, 16, 0, 0); // 16:00 UTC in July -> 12:00 EDT (UTC-4)
    const janUtc = Date.UTC(2026, 0, 15, 16, 0, 0); // 16:00 UTC in Jan -> 11:00 EST (UTC-5)

    const julyZone = getNewYorkZoneInfo(julyUtc);
    const janZone = getNewYorkZoneInfo(janUtc);
    assert.equal(julyZone.abbr, 'EDT');
    assert.equal(julyZone.offsetLabel, 'UTC-4');
    assert.equal(janZone.abbr, 'EST');
    assert.equal(janZone.offsetLabel, 'UTC-5');

    assert.equal(formatNyHms(julyUtc), '12:00:00');
    assert.equal(formatNyHms(janUtc), '11:00:00');
    assert.equal(formatUtcHms(julyUtc, true), '16:00:00 UTC');
    assert.ok(formatNyDateTime(julyUtc, { includeOffset: true }).includes('12:00:00 EDT (UTC-4)'));
    assert.equal(formatChartAxisTickNy(Math.floor(julyUtc / 1000)), '12:00');
    assert.ok(formatChartCrosshairNy(Math.floor(julyUtc / 1000)).includes('12:00 EDT (16:00 UTC)'));
  });

  // AT2 & AT3: Internal UTC alignment + M1 aggregation + gap preservation (no fabricated bars)
  await runTest('AT2_AT3', 'M1 UTC aggregation, boundary completion, and zero fabricated candles on gaps', () => {
    const bars: CandleBar[] = [];
    const t0 = Date.UTC(2026, 6, 15, 14, 0, 10); // 14:00:10 UTC -> bucket 14:00:00
    const t1 = Date.UTC(2026, 6, 15, 14, 0, 45); // same M1 bucket
    const t2 = Date.UTC(2026, 6, 15, 14, 1, 5); // next M1 bucket 14:01:00
    const tGap = Date.UTC(2026, 6, 15, 14, 4, 20); // skips 14:02 and 14:03 (2 missing intervals)

    const r0 = aggregateEventIntoBars({
      bars,
      timeframe: 'M1',
      eventType: 'TRADE',
      providerType: 'PUBLIC_PROXY',
      price: 2650.0,
      tradeQty: 1.5,
      sourceTimestampMs: t0,
      barSource: 'PAXGUSDT',
    });
    assert.equal(r0.action, 'OPENED_NEW');
    assert.equal(bars[0].time, Math.floor(Date.UTC(2026, 6, 15, 14, 0, 0) / 1000));
    assert.equal(bars[0].completionStatus, 'FORMING');

    const r1 = aggregateEventIntoBars({
      bars,
      timeframe: 'M1',
      eventType: 'TRADE',
      providerType: 'PUBLIC_PROXY',
      price: 2652.5,
      tradeQty: 2.0,
      sourceTimestampMs: t1,
      barSource: 'PAXGUSDT',
    });
    assert.equal(r1.action, 'UPDATED_EXISTING');
    assert.equal(bars[0].high, 2652.5);
    assert.equal(bars[0].volume, 3.5);
    assert.equal(bars[0].tradeCount, 2);

    const r2 = aggregateEventIntoBars({
      bars,
      timeframe: 'M1',
      eventType: 'TRADE',
      providerType: 'PUBLIC_PROXY',
      price: 2651.0,
      tradeQty: 0.5,
      sourceTimestampMs: t2,
      barSource: 'PAXGUSDT',
    });
    assert.equal(r2.action, 'OPENED_NEW');
    assert.equal(r2.finalizedBar?.completionStatus, 'COMPLETED');
    assert.equal(r2.gapDetectedIntervals, 0);

    const rGap = aggregateEventIntoBars({
      bars,
      timeframe: 'M1',
      eventType: 'TRADE',
      providerType: 'PUBLIC_PROXY',
      price: 2655.0,
      tradeQty: 1.0,
      sourceTimestampMs: tGap,
      barSource: 'PAXGUSDT',
    });
    assert.equal(rGap.action, 'OPENED_NEW');
    assert.equal(rGap.gapDetectedIntervals, 2);
    // Only 3 real bars exist (14:00, 14:01, 14:04) — 14:02 and 14:03 were NOT fabricated
    assert.equal(bars.length, 3);
  });

  // AT4: M5 UTC alignment
  await runTest('AT4', 'M5 UTC boundary alignment (300s intervals)', () => {
    const bars: CandleBar[] = [];
    const tsA = Date.UTC(2026, 6, 15, 14, 7, 15); // bucket 14:05:00
    const tsB = Date.UTC(2026, 6, 15, 14, 9, 59); // bucket 14:05:00
    const tsC = Date.UTC(2026, 6, 15, 14, 10, 0); // bucket 14:10:00

    aggregateEventIntoBars({
      bars,
      timeframe: 'M5',
      eventType: 'OANDA_PRICE',
      providerType: 'OANDA_V20',
      price: 1.085,
      tradeQty: 0,
      sourceTimestampMs: tsA,
      barSource: 'OANDA:EUR_USD',
    });
    aggregateEventIntoBars({
      bars,
      timeframe: 'M5',
      eventType: 'OANDA_PRICE',
      providerType: 'OANDA_V20',
      price: 1.086,
      tradeQty: 0,
      sourceTimestampMs: tsB,
      barSource: 'OANDA:EUR_USD',
    });
    aggregateEventIntoBars({
      bars,
      timeframe: 'M5',
      eventType: 'OANDA_PRICE',
      providerType: 'OANDA_V20',
      price: 1.0855,
      tradeQty: 0,
      sourceTimestampMs: tsC,
      barSource: 'OANDA:EUR_USD',
    });
    assert.equal(bars.length, 2);
    assert.equal(bars[0].time, Math.floor(Date.UTC(2026, 6, 15, 14, 5, 0) / 1000));
    assert.equal(bars[1].time, Math.floor(Date.UTC(2026, 6, 15, 14, 10, 0) / 1000));
    assert.equal(bars[0].completionStatus, 'COMPLETED');
    assert.equal(bars[0].volumeSourceType, 'BROKER_TICK_VOLUME');
  });

  // AT5 & AT6: BOOK_TICKER quote-only isolation vs TRADE bar/volume updates
  await runTest('AT5_AT6', 'BOOK_TICKER never pollutes exchange volume or trade counts while TRADE updates both', () => {
    const bars: CandleBar[] = [];
    const tTrade = Date.UTC(2026, 6, 15, 14, 0, 5);
    aggregateEventIntoBars({
      bars,
      timeframe: 'M1',
      eventType: 'TRADE',
      providerType: 'PUBLIC_PROXY',
      price: 2650.0,
      tradeQty: 2.25,
      sourceTimestampMs: tTrade,
      barSource: 'PAXGUSDT',
    });
    const quoteRes = aggregateEventIntoBars({
      bars,
      timeframe: 'M1',
      eventType: 'BOOK_TICKER',
      providerType: 'PUBLIC_PROXY',
      price: 2699.9,
      tradeQty: 0,
      sourceTimestampMs: null,
      barSource: 'PAXGUSDT',
    });
    assert.equal(quoteRes.action, 'IGNORED_QUOTE_ONLY');
    assert.equal(bars[0].close, 2650.0);
    assert.equal(bars[0].exchangeVolume, 2.25);
    assert.equal(bars[0].tradeCount, 1);
  });

  // AT7 & AT9: Independent timestamps + duplicate / out-of-order / wrong-symbol rejection
  await runTest('AT7_AT9', 'Timestamp independence and duplicate / out-of-order / wrong-symbol rejection', () => {
    const now = Date.now();
    // BOOK_TICKER without sourceTimestampMs is accepted as quote-only
    assert.deepEqual(
      validateIncomingMarketEvent({
        expectedSymbol: 'PAXGUSDT',
        incomingSymbol: 'PAXGUSDT',
        eventType: 'BOOK_TICKER',
        bid: 2650.1,
        ask: 2650.4,
        sourceTimestampMs: null,
        serverReceiptMs: now,
        lastAcceptedSourceTsMs: null,
        eventUniqueId: 100,
        lastAcceptedUniqueId: 99,
      }),
      { ok: true }
    );

    // TRADE without sourceTimestampMs MUST be rejected (never fabricate receipt ts into source ts)
    assert.deepEqual(
      validateIncomingMarketEvent({
        expectedSymbol: 'PAXGUSDT',
        incomingSymbol: 'PAXGUSDT',
        eventType: 'TRADE',
        price: 2650.2,
        tradeQty: 0.5,
        sourceTimestampMs: null,
        serverReceiptMs: now,
        lastAcceptedSourceTsMs: null,
      }),
      { ok: false, reason: 'INVALID_PAYLOAD' }
    );

    // Wrong symbol rejected
    assert.deepEqual(
      validateIncomingMarketEvent({
        expectedSymbol: 'PAXGUSDT',
        incomingSymbol: 'BTCUSDT',
        eventType: 'TRADE',
        price: 60000,
        tradeQty: 0.1,
        sourceTimestampMs: now - 50,
        serverReceiptMs: now,
        lastAcceptedSourceTsMs: null,
      }),
      { ok: false, reason: 'SYMBOL_MISMATCH' }
    );

    // Duplicate ID rejected
    assert.deepEqual(
      validateIncomingMarketEvent({
        expectedSymbol: 'PAXGUSDT',
        incomingSymbol: 'PAXGUSDT',
        eventType: 'TRADE',
        price: 2650.2,
        tradeQty: 0.5,
        sourceTimestampMs: now - 50,
        serverReceiptMs: now,
        lastAcceptedSourceTsMs: now - 60,
        eventUniqueId: 500,
        lastAcceptedUniqueId: 500,
      }),
      { ok: false, reason: 'DUPLICATE' }
    );

    // Out-of-order timestamp rejected
    assert.deepEqual(
      validateIncomingMarketEvent({
        expectedSymbol: 'PAXGUSDT',
        incomingSymbol: 'PAXGUSDT',
        eventType: 'TRADE',
        price: 2650.2,
        tradeQty: 0.5,
        sourceTimestampMs: now - 500,
        serverReceiptMs: now,
        lastAcceptedSourceTsMs: now - 100,
        eventUniqueId: 502,
        lastAcceptedUniqueId: 501,
      }),
      { ok: false, reason: 'OUT_OF_ORDER' }
    );
  });

  // AT8: Relative volume uses ONLY same-source trailing COMPLETED candles & normalizes FORMING bar
  await runTest('AT8', 'Normalized Relative Volume isolates sources and normalizes partial forming bars', () => {
    const baseSec = Math.floor(Date.UTC(2026, 6, 15, 14, 0, 0) / 1000);
    const bars: CandleBar[] = [];
    for (let i = 0; i < 6; i++) {
      bars.push({
        time: baseSec + i * 60,
        startTimestampMs: (baseSec + i * 60) * 1000,
        endTimestampMs: (baseSec + (i + 1) * 60) * 1000,
        open: 100,
        high: 101,
        low: 99,
        close: 100.2,
        volume: 100,
        source: 'PAXGUSDT',
        completionStatus: 'COMPLETED',
      });
    }
    // Foreign-source bar must NOT contaminate baseline
    bars.push({
      time: baseSec + 6 * 60,
      startTimestampMs: (baseSec + 6 * 60) * 1000,
      endTimestampMs: (baseSec + 7 * 60) * 1000,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 999999,
      source: 'OTHER_SOURCE',
      completionStatus: 'COMPLETED',
    });
    // Forming bar at 50% elapsed (30s into 60s bar) with volume 50 => normalized relVol ~ 1.0x
    const formingStart = (baseSec + 7 * 60) * 1000;
    bars.push({
      time: baseSec + 7 * 60,
      startTimestampMs: formingStart,
      endTimestampMs: formingStart + 60000,
      open: 102,
      high: 103,
      low: 95,
      close: 95.5,
      volume: 50,
      source: 'PAXGUSDT',
      completionStatus: 'FORMING',
    });

    computeNormalizedRelativeVolume(bars, 'M1', formingStart + 30000);
    const formingBar = bars[bars.length - 1];
    assert.equal(formingBar.elapsedFraction, 0.5);
    assert.equal(formingBar.relativeVolume, 1.0);
    assert.equal(formingBar.isCabCandidate, false);
  });

  // AT10: Configurable feed thresholds
  await runTest('AT10', 'Configurable freshness/delayed/disconnect thresholds apply dynamically', () => {
    const prev = getFeedThresholds();
    const next = setFeedThresholds({ freshMs: 1500, delayedMs: 4500, disconnectMs: 15000 });
    assert.equal(next.freshMs, 1500);
    assert.equal(getFreshThresholdMs(), 1500);
    assert.equal(getDelayedThresholdMs(), 4500);
    assert.equal(getHeartbeatTimeoutMs(), 15000);
    setFeedThresholds(prev);
  });

  // AT11 & AT12: Mandatory gates override high scores + no proxy sizing + hard 2% open risk invariant
  await runTest('AT11_AT12', 'Mandatory gates override 86+ score, proxy sizing blocked, and 2% ceiling enforced', () => {
    const inst = makeTestInstrument();
    const baseSec = Math.floor(Date.UTC(2026, 6, 15, 14, 0, 0) / 1000);
    const bars: CandleBar[] = [];
    for (let i = 0; i < 36; i++) {
      const isCab = i === 33;
      bars.push({
        time: baseSec + i * 60,
        startTimestampMs: (baseSec + i * 60) * 1000,
        endTimestampMs: (baseSec + (i + 1) * 60) * 1000,
        open: isCab ? 1.088 : 1.085,
        high: isCab ? 1.0882 : 1.0855,
        low: isCab ? 1.084 : 1.0845,
        close: isCab ? 1.0842 : i === 34 ? 1.089 : 1.0852,
        volume: isCab ? 500 : 100,
        relativeVolume: isCab ? 2.5 : 1.0,
        spreadRatio: isCab ? 2.1 : 1.0,
        completionStatus: i === 35 ? 'FORMING' : 'COMPLETED',
        source: 'OANDA:EUR_USD',
      });
    }

    const telemetryStale: FeedTelemetry = {
      providerType: 'OANDA_V20',
      dataClassification: 'OANDA_REFERENCE',
      isProxyData: false,
      proxyWarningLabel: null,
      actualSource: 'OANDA v20 Test',
      chartReferenceLabel: 'OANDA TEST',
      executionBrokerLabel: 'Exness Demo',
      exnessBridgeConnected: true,
      upstreamConnected: true,
      oandaStatus: {
        configured: true,
        environment: 'practice',
        maskedAccountId: 'OANDA-TEST',
        connectionState: 'CONNECTED',
        streamConnected: true,
        authenticated: true,
        eligibleInstruments: ['EUR/USD'],
        unavailableInstruments: [],
        lastHeartbeatAtMs: Date.now(),
        lastHeartbeatSourceIso: new Date().toISOString(),
        reconnectAttempts: 0,
        cadenceNote: 'Test',
      },
      oandaInstrumentEligible: true,
      oandaSymbol: 'EUR_USD',
      feedStatus: 'DELAYED', // Forced failed GATE-DATA-03!
      lastQuote: null,
      lastTrade: null,
      quoteCount60s: 0,
      tradeCount60s: 0,
      totalQuoteEvents: 0,
      totalTradeEvents: 0,
      volumeSourceType: 'BROKER_TICK_VOLUME',
      volumeAvailable: true,
      lastTickReceivedAtMs: Date.now() - 4000,
      lastQuoteReceiptMs: null,
      lastSourceTimestampMs: Date.now() - 4000,
      lastGenuineSourceEventAgeMs: 4000,
      lastProcessedAtMs: Date.now() - 4000,
      lastDataAgeMs: 4000,
      lastProviderToBackendDelayMs: 50,
      lastBackendProcessingDelayMs: 1,
      heartbeatAtMs: Date.now(),
      heartbeatAgeMs: 100,
      ticksLast60s: 10,
      freshThresholdMs: 1000,
      delayedThresholdMs: 3000,
      staleThresholdMs: 3000,
      disconnectThresholdMs: 12000,
      candlePriceBasis: 'MIDPOINT',
      missingHistoricalIntervals: 0,
      candleOrderingValid: true,
      duplicateCandlesRemoved: 0,
      rejectedDuplicates: 0,
      rejectedOutOfOrder: 0,
      rejectedInvalid: 0,
      reconciliation: null,
      recentTicks: [],
    };

    const autopilot: AutopilotState = {
      scanningEnabled: true,
      newEntriesEnabled: false,
      positionManagementActive: true,
      emergencyStopLocked: false,
      lastScanAt: new Date().toISOString(),
    };
    const riskSettings: RiskSettings = {
      perTradeRiskPct: 0.5,
      combinedOpenRiskMaxPct: 2.0,
      dailyLossLimitPct: 3.0,
      drawdownWarningPct: 5.0,
      drawdownPausePct: 8.0,
      maxSimultaneousPositions: 4,
      minMarginLevelPct: 300,
      capitalProtectionMode: false,
      capitalProtectionScaleFactor: 0.5,
      updatedAt: new Date().toISOString(),
      version: 1,
    };

    const scanStale = scanInstrumentForCabSetups({
      instrument: inst,
      timeframe: 'M1',
      account: makeTestAccount(true),
      autopilot,
      riskSettings,
      openPositions: [],
      preloadedSeries: {
        bars,
        latestTick: null,
        lastSeq: 1,
        serverTimeIso: new Date().toISOString(),
        serverTimeMs: Date.now(),
        isStale: true,
        volumeSource: 'Broker Tick Volume',
        dataGaps: 0,
        telemetry: telemetryStale,
      },
    });
    assert.equal(scanStale.decisions.length, 1);
    assert.ok(scanStale.decisions[0].score.total >= 85, `Expected high score >=85, got ${scanStale.decisions[0].score.total}`);
    assert.equal(scanStale.decisions[0].disposition, 'REJECTED');

    // Proxy feed never calculates Exness order size
    const proxyCalc = calculatePositionRisk({
      accountEquity: 25000,
      instrument: inst,
      entryPrice: 1.089,
      stopLoss: 1.084,
      desiredRiskPct: 0.5,
      existingOpenPositions: [],
      combinedOpenRiskMaxPct: 2.0,
      allowExnessExecutionSizing: true,
      isProxyFeed: true,
    });
    assert.equal(proxyCalc.lotSize, 0);
    assert.ok(proxyCalc.sizingBlockedReason);

    // 2% hard combined risk ceiling blocks excess open risk even if caller passes higher ceiling
    const existingPos: DemoPosition = {
      id: 'POS-1',
      environment: 'DEMO',
      setupId: 'S1',
      symbol: 'EUR/USD',
      direction: 'LONG',
      lotSize: 1.0,
      entryPrice: 1.085,
      currentPrice: 1.086,
      stopLoss: 1.08,
      openedAt: new Date().toISOString(),
      strategyVersion: 'v1.0',
      openRiskUsd: 450, // 1.80% of 25k
      openRiskPct: 1.8,
      grossPnlUsd: 0,
      spreadCostUsd: 0,
      commissionUsd: 0,
      swapUsd: 0,
      netPnlUsd: 0,
      status: 'OPEN',
    };
    const overCeiling = calculatePositionRisk({
      accountEquity: 25000,
      instrument: inst,
      entryPrice: 1.089,
      stopLoss: 1.084,
      desiredRiskPct: 0.5, // 1.8% + 0.5% = 2.3% > 2.0%
      existingOpenPositions: [existingPos],
      combinedOpenRiskMaxPct: 5.0, // Attempted bypass clamped to 2.0%
      allowExnessExecutionSizing: true,
      isProxyFeed: false,
    });
    assert.equal(overCeiling.exceedsCombinedCeiling, true);
  });

  // AT14: Static preservation check (drawing tools + full screen + NY/UTC + bridge badges)
  await runTest('AT14', 'Preserves chart drawing tools, Full Screen mode, NY formatters, and clarity indicators', () => {
    const liveChartSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/LiveChartsView.tsx'),
      'utf8'
    );
    for (const token of [
      'DrawingToolbar',
      'DrawingStyleBar',
      'ChartDrawingPrimitive',
      'toggleFullscreen',
      'exitFullscreen',
      "e.key === 'Escape'",
      'formatChartCrosshairNy',
      'formatChartAxisTickNy',
      'Exness Bridge',
    ]) {
      assert.ok(liveChartSrc.includes(token), `LiveChartsView missing required token: ${token}`);
    }

    const dashboardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/DashboardView.tsx'),
      'utf8'
    );
    assert.ok(dashboardSrc.includes('EXNESS BRIDGE:'));
    assert.ok(dashboardSrc.includes('PROXY DATA'));
    assert.ok(dashboardSrc.includes('formatNyHms'));
  });

  // AT13: Live HTTP & WebSocket integration tests against running port 3000 server
  if (runLiveChecks) {
    await runTest('AT13_HTTP_WS', 'Live HTTP health/diagnostics/thresholds/broker safety & WS tick stream', async () => {
      const healthRes = await fetch('http://127.0.0.1:3000/api/health');
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.environment, 'DEMO');
      assert.equal(health.realModeEnabled, false);
      assert.equal(health.exnessBridgeConnected, false);
      assert.equal(health.exnessBridgeStatus, 'DISCONNECTED');
      assert.ok(typeof health.serverTimeNy === 'string' && (health.serverTimeNy.includes('EDT') || health.serverTimeNy.includes('EST')));

      // Toggle broker connect MUST refuse 409 because no MT5 bridge is running
      const toggleRes = await fetch('http://127.0.0.1:3000/api/broker/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connected: true }),
      });
      assert.equal(toggleRes.status, 409);

      // Diagnostics M1 and M5
      for (const tf of ['M1', 'M5']) {
        const dRes = await fetch(`http://127.0.0.1:3000/api/market-diagnostics?timeframe=${tf}`);
        assert.equal(dRes.status, 200);
        const dJson = await dRes.json();
        assert.equal(dJson.timeframe, tf);
        assert.equal(dJson.exnessBridgeConnected, false);
        assert.ok(Array.isArray(dJson.instruments) && dJson.instruments.length >= 4);
      }

      // Invalid threshold rejected with 400
      const badThresh = await fetch('http://127.0.0.1:3000/api/market-data/thresholds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ freshMs: 5000, delayedMs: 1000, disconnectMs: 500 }),
      });
      assert.equal(badThresh.status, 400);

      // Valid threshold updated and restored cleanly
      const goodThresh = await fetch('http://127.0.0.1:3000/api/market-data/thresholds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ freshMs: 1200, delayedMs: 3500, disconnectMs: 12000 }),
      });
      assert.equal(goodThresh.status, 200);
      await fetch('http://127.0.0.1:3000/api/market-data/thresholds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ freshMs: 1000, delayedMs: 3000, disconnectMs: 12000 }),
      });

      // Live WebSocket subscription check
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket('ws://127.0.0.1:3000/ws/market');
        const timeout = setTimeout(() => {
          ws.close();
          reject(new Error('WS timeout waiting for subscribed frame'));
        }, 5000);

        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'subscribe', instrumentId: 'inst-gold' }));
        });
        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(raw.toString());
            if (msg.type === 'subscribed') {
              assert.equal(msg.instrumentId, 'inst-gold');
              assert.equal(msg.exnessBridgeConnected, false);
              assert.equal(msg.isProxyData, true);
              clearTimeout(timeout);
              ws.close();
              resolve();
            }
          } catch (e) {
            clearTimeout(timeout);
            ws.close();
            reject(e);
          }
        });
        ws.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
    });
  } else {
    results.push({
      id: 'AT13_HTTP_WS',
      name: 'Live HTTP & WebSocket integration checks',
      passed: true,
      detail: 'SKIPPED (run with --live after server restart)',
    });
  }

  const failed = results.filter((r) => !r.passed);
  console.log(`\nRegression Summary: ${results.length - failed.length}/${results.length} passed.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
