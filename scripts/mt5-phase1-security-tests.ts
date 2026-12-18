import assert from 'node:assert/strict';
import http from 'node:http';
import {
  connectExnessMt5,
  createOwnerSession,
  disconnectExnessMt5,
  getBridgeRequirements,
  getBrokerEnvironmentHeartbeatMs,
  getBrokerEnvironmentLastTickMs,
  OWNER_SESSION_COOKIE,
  recordBrokerEnvironmentHeartbeat,
  recordBrokerEnvironmentTick,
  revokeOwnerSession,
  validateActiveBridgeSession,
  validateBrokerReportedSpec,
  verifyBridgeBearerToken,
  verifyOwnerAuth,
} from '../server/brokerConnections.ts';
import {
  DEFAULT_EXNESS_MAX_TICK_AGE_MS,
  EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS,
  EXNESS_REPLAY_CACHE_LIMIT,
  aggregateEventIntoBars,
  getExnessMaxTickAgeMs,
  marketFeedHub,
  setFeedThresholds,
} from '../server/marketFeed.ts';
import type { CandleBar, InstrumentSpec } from '../src/types/cabnexa.ts';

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
    volumeBasis: 'Broker Tick Volume',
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
  };
}

async function run() {
  const prevUrl = process.env.EXNESS_MT5_BRIDGE_URL;
  const prevLegacy = process.env.EXNESS_BRIDGE_URL;
  const prevToken = process.env.EXNESS_MT5_BRIDGE_TOKEN;
  const prevLogin = process.env.MT5_LOGIN;
  const prevOwnerToken = process.env.CABNEXA_OWNER_ACCESS_TOKEN;
  const prevMaxAge = process.env.EXNESS_MAX_TICK_AGE_MS;

  const restoreEnv = () => {
    if (prevUrl === undefined) delete process.env.EXNESS_MT5_BRIDGE_URL;
    else process.env.EXNESS_MT5_BRIDGE_URL = prevUrl;
    if (prevLegacy === undefined) delete process.env.EXNESS_BRIDGE_URL;
    else process.env.EXNESS_BRIDGE_URL = prevLegacy;
    if (prevToken === undefined) delete process.env.EXNESS_MT5_BRIDGE_TOKEN;
    else process.env.EXNESS_MT5_BRIDGE_TOKEN = prevToken;
    if (prevLogin === undefined) delete process.env.MT5_LOGIN;
    else process.env.MT5_LOGIN = prevLogin;
    if (prevOwnerToken === undefined) delete process.env.CABNEXA_OWNER_ACCESS_TOKEN;
    else process.env.CABNEXA_OWNER_ACCESS_TOKEN = prevOwnerToken;
    if (prevMaxAge === undefined) delete process.env.EXNESS_MAX_TICK_AGE_MS;
    else process.env.EXNESS_MAX_TICK_AGE_MS = prevMaxAge;
  };

  try {
    // 1. Bearer token auth (missing / malformed / wrong / unset / valid)
    await test('1. verifyBridgeBearerToken enforces constant-time Bearer auth', () => {
      delete process.env.EXNESS_MT5_BRIDGE_TOKEN;
      assert.deepEqual(verifyBridgeBearerToken('Bearer anything').ok, false);
      assert.equal((verifyBridgeBearerToken('Bearer anything') as { status: number }).status, 503);

      process.env.EXNESS_MT5_BRIDGE_TOKEN = 'super-secret-bridge-token-test-12345';
      const missing = verifyBridgeBearerToken(undefined);
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.status, 401);

      const malformed = verifyBridgeBearerToken('Basic abc123');
      assert.equal(malformed.ok, false);
      if (!malformed.ok) assert.equal(malformed.status, 401);

      const wrong = verifyBridgeBearerToken('Bearer wrong-token');
      assert.equal(wrong.ok, false);
      if (!wrong.ok) assert.equal(wrong.status, 403);

      const valid = verifyBridgeBearerToken('Bearer super-secret-bridge-token-test-12345');
      assert.deepEqual(valid, { ok: true });
    });

    // 2. Environment-variable normalization (MT5_LOGIN alone never means configured)
    await test('2. getBridgeRequirements normalizes primary & legacy URL aliases and ignores lone MT5_LOGIN', () => {
      delete process.env.EXNESS_MT5_BRIDGE_URL;
      delete process.env.EXNESS_BRIDGE_URL;
      delete process.env.EXNESS_MT5_BRIDGE_TOKEN;
      process.env.MT5_LOGIN = '12345678';
      let req = getBridgeRequirements();
      assert.equal(req.bridgeEndpointConfigured, false);
      assert.equal(req.bridgeConfigured, false);

      process.env.EXNESS_BRIDGE_URL = 'https://legacy-bridge.example.com';
      process.env.EXNESS_MT5_BRIDGE_TOKEN = 'tok-123456';
      req = getBridgeRequirements();
      assert.equal(req.bridgeEndpointConfigured, true);
      assert.equal(req.bridgeConfigured, true);

      delete process.env.EXNESS_BRIDGE_URL;
      process.env.EXNESS_MT5_BRIDGE_URL = 'http://169.254.169.254';
      req = getBridgeRequirements();
      assert.equal(req.bridgeEndpointConfigured, false);
      assert.equal(req.bridgeConfigured, false);
    });

    // 3. Session lifecycle against local ephemeral stub server (no real broker)
    await test('3. Session connect, active-session validation, heartbeat isolation, and clean disconnect', async () => {
      const server = http.createServer((req, res) => {
        if (req.headers.authorization !== 'Bearer tok-phase1-local') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ connected: false, authenticated: false, error: 'Unauthorized' }));
          return;
        }
        if (req.url === '/api/v1/mt5/connect') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              connected: true,
              authenticated: true,
              balance: 10000,
              equity: 10000,
              currency: 'USD',
              sessionId: 'demo-sess-abc',
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };

      try {
        process.env.EXNESS_MT5_BRIDGE_URL = `http://127.0.0.1:${addr.port}`;
        process.env.EXNESS_MT5_BRIDGE_TOKEN = 'tok-phase1-local';

        const conn = await connectExnessMt5({
          environment: 'DEMO',
          login: '12345678',
          password: 'local-ephemeral-test-pw',
          server: 'Exness-MT5Trial',
        });
        assert.equal(conn.ok, true);
        assert.equal(conn.sessionId, 'demo-sess-abc');

        assert.equal(validateActiveBridgeSession('DEMO', 'demo-sess-abc').ok, true);
        assert.equal(validateActiveBridgeSession('DEMO', 'wrong-sess').ok, false);
        assert.equal(validateActiveBridgeSession('REAL', 'demo-sess-abc').ok, false);

        // Heartbeat must NOT update lastGenuineTickAtMs
        const hbTs = Date.now();
        assert.equal(getBrokerEnvironmentLastTickMs('DEMO'), null);
        recordBrokerEnvironmentHeartbeat('DEMO', hbTs);
        assert.equal(getBrokerEnvironmentHeartbeatMs('DEMO'), hbTs);
        assert.equal(getBrokerEnvironmentLastTickMs('DEMO'), null);

        // Genuine tick updates lastGenuineTickAtMs monotonically
        recordBrokerEnvironmentTick('DEMO', hbTs - 100);
        assert.equal(getBrokerEnvironmentLastTickMs('DEMO'), hbTs - 100);
        recordBrokerEnvironmentTick('DEMO', hbTs - 500); // older ignored
        assert.equal(getBrokerEnvironmentLastTickMs('DEMO'), hbTs - 100);

        await disconnectExnessMt5('DEMO');
        assert.equal(validateActiveBridgeSession('DEMO', 'demo-sess-abc').ok, false);
        assert.equal(getBrokerEnvironmentHeartbeatMs('DEMO'), null);
        assert.equal(getBrokerEnvironmentLastTickMs('DEMO'), null);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    // 4. Hardened tick validation (every rejection reason + zero side effects)
    await test('4. ingestExternalExnessTickDetailed rejects invalid/spoofed/out-of-order/duplicate/REAL ticks', () => {
      const gold = makeInstrument({ id: 'p1-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm', tickSize: 0.01 });
      const eur = makeInstrument({ id: 'p1-eur', requestedLabel: 'EUR/USD', brokerSymbol: 'EURUSDm', tickSize: 0.00001 });
      const tec = makeInstrument({ id: 'p1-tec', requestedLabel: 'TECUSD', brokerSymbol: 'UNCONFIRMED', tickSize: 0.1 });
      marketFeedHub.syncInstruments([gold, eur, tec], false, false);
      marketFeedHub.activateExnessBridgeSession('sess-1', Date.now());

      const now = Date.now();

      // REAL disabled
      assert.equal(
        marketFeedHub.ingestExternalExnessTickDetailed({
          instrumentId: gold.id,
          environment: 'REAL',
          sessionId: 'sess-1',
          requireActiveSession: true,
          bid: 2650,
          ask: 2650.2,
          sourceTimestampMs: now - 50,
        }).ok,
        false
      );

      // Inactive/mismatched session
      const badSess = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'wrong-sess',
        requireActiveSession: true,
        bid: 2650,
        ask: 2650.2,
        sourceTimestampMs: now - 50,
      });
      assert.equal(badSess.ok, false);
      if (!badSess.ok) assert.equal(badSess.reason, 'INACTIVE_SESSION');

      // Unknown instrument
      const unk = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: 'nope',
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650,
        ask: 2650.2,
        sourceTimestampMs: now - 50,
      });
      assert.equal(unk.ok, false);
      if (!unk.ok) assert.equal(unk.reason, 'UNKNOWN_INSTRUMENT');

      // Unregistered broker symbol
      const unconf = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: tec.id,
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 21000,
        ask: 21001,
        sourceTimestampMs: now - 50,
      });
      assert.equal(unconf.ok, false);
      if (!unconf.ok) assert.equal(unconf.reason, 'UNREGISTERED_BROKER_SYMBOL');

      // Symbol mismatch
      const symMismatch = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        brokerSymbol: 'XAUUSDc',
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650,
        ask: 2650.2,
        sourceTimestampMs: now - 50,
      });
      assert.equal(symMismatch.ok, false);
      if (!symMismatch.ok) assert.equal(symMismatch.reason, 'SYMBOL_MISMATCH');

      // Zero/negative/non-finite price
      const badPrice = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: -1,
        ask: 2650.2,
        sourceTimestampMs: now - 50,
      });
      assert.equal(badPrice.ok, false);
      if (!badPrice.ok) assert.equal(badPrice.reason, 'INVALID_PRICE');

      // Inverted quote (ask < bid)
      const inverted = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650.5,
        ask: 2650.2,
        sourceTimestampMs: now - 50,
      });
      assert.equal(inverted.ok, false);
      if (!inverted.ok) assert.equal(inverted.reason, 'INVERTED_QUOTE');

      // Future timestamp beyond tolerance
      const future = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650,
        ask: 2650.2,
        sourceTimestampMs: now + EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS + 1000,
      });
      assert.equal(future.ok, false);
      if (!future.ok) assert.equal(future.reason, 'FUTURE_TIMESTAMP');

      // Confirm rejected ticks never activated exnessBridgeActive or wrote lastQuote
      const telBefore = marketFeedHub.getTelemetry(gold, 'M1');
      assert.equal(telBefore.providerType, 'PUBLIC_PROXY');
      assert.equal(telBefore.lastQuote, null);

      // Valid tick for GOLD at now - 50
      const okGold = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        brokerSymbol: 'XAUUSDm',
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650.10,
        ask: 2650.30,
        sourceTimestampMs: now - 50,
        tickId: 't-100',
      });
      assert.equal(okGold.ok, true);

      // Duplicate tickId rejected
      const dupId = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650.15,
        ask: 2650.35,
        sourceTimestampMs: now - 40,
        tickId: 't-100',
      });
      assert.equal(dupId.ok, false);
      if (!dupId.ok) assert.equal(dupId.reason, 'DUPLICATE');

      // Duplicate payload key rejected
      const dupKey = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650.10,
        ask: 2650.30,
        sourceTimestampMs: now - 50,
      });
      assert.equal(dupKey.ok, false);
      if (!dupKey.ok) assert.equal(dupKey.reason, 'DUPLICATE');

      // Out-of-order on GOLD rejected
      const ooo = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 2650.05,
        ask: 2650.25,
        sourceTimestampMs: now - 200,
      });
      assert.equal(ooo.ok, false);
      if (!ooo.ok) assert.equal(ooo.reason, 'OUT_OF_ORDER');

      // Per-instrument isolation: earlier valid timestamp on EUR/USD MUST succeed!
      const okEur = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: eur.id,
        brokerSymbol: 'EURUSDm',
        environment: 'DEMO',
        sessionId: 'sess-1',
        requireActiveSession: true,
        bid: 1.07100,
        ask: 1.07108,
        sourceTimestampMs: now - 500,
      });
      assert.equal(okEur.ok, true);

      // Reconnect resets watermarks safely
      marketFeedHub.activateExnessBridgeSession('sess-2', now);
      const okGoldReconnect = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        brokerSymbol: 'XAUUSDm',
        environment: 'DEMO',
        sessionId: 'sess-2',
        requireActiveSession: true,
        bid: 2650.20,
        ask: 2650.40,
        sourceTimestampMs: now - 200,
      });
      assert.equal(okGoldReconnect.ok, true);

      marketFeedHub.deactivateExnessBridge();
    });

    // 5. Independent Exness heartbeat vs stale ticks vs mt5Connected=false
    await test('5. Independent Exness heartbeat never masks STALE ticks or depends on Binance/OANDA', () => {
      setFeedThresholds({ freshMs: 1000, delayedMs: 3000, disconnectMs: 12000 });
      const gold = makeInstrument({ id: 'p1-hb-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
      marketFeedHub.syncInstruments([gold], false, false); // Binance chart observation OFF
      const now = Date.now();
      marketFeedHub.activateExnessBridgeSession('hb-sess', now);

      // Stale tick (5s old) WITH fresh heartbeat -> MUST report STALE (never FRESH!)
      const staleTick = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'hb-sess',
        requireActiveSession: true,
        bid: 2650.0,
        ask: 2650.2,
        sourceTimestampMs: now - 5000,
      });
      assert.equal(staleTick.ok, true);
      marketFeedHub.recordExnessHeartbeat(now, 'hb-sess', true);
      assert.equal(marketFeedHub.getTelemetry(gold, 'M1').feedStatus, 'STALE');

      // Fresh tick (100ms old) with Binance OFF -> MUST report FRESH independently
      const freshTick = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'hb-sess',
        requireActiveSession: true,
        bid: 2650.1,
        ask: 2650.3,
        sourceTimestampMs: now - 100,
      });
      assert.equal(freshTick.ok, true);
      assert.equal(marketFeedHub.getTelemetry(gold, 'M1').feedStatus, 'FRESH');

      // Heartbeat reports MT5 terminal disconnected -> MUST deactivate feed & report DISCONNECTED
      marketFeedHub.recordExnessHeartbeat(now, 'hb-sess', false);
      const telAfterDisconnect = marketFeedHub.getTelemetry(gold, 'M1');
      assert.equal(telAfterDisconnect.feedStatus, 'DISCONNECTED');
      assert.equal(telAfterDisconnect.exnessBridgeConnected, false);
      assert.equal(telAfterDisconnect.providerType, 'PUBLIC_PROXY');

      marketFeedHub.deactivateExnessBridge();
    });

    // 6. Exness quote-only vs genuine brokerTickVolume vs genuine trade separation
    await test('6. Exness bar aggregation never fabricates volume on quote-only updates', () => {
      const bars: CandleBar[] = [];
      const t0 = Date.UTC(2026, 11, 18, 17, 0, 1);

      aggregateEventIntoBars({
        bars,
        timeframe: 'M1',
        eventType: 'EXNESS_BRIDGE',
        providerType: 'EXNESS_BRIDGE',
        price: 2650.0,
        tradeQty: 0,
        sourceTimestampMs: t0,
        barSource: 'EXNESS_BRIDGE',
      });
      assert.equal(bars[0].quoteCount, 1);
      assert.equal(bars[0].tradeCount, 0);
      assert.equal(bars[0].volume, 0);
      assert.equal(bars[0].volumeAvailable, false);
      assert.equal(bars[0].volumeSourceType, 'UNAVAILABLE');

      aggregateEventIntoBars({
        bars,
        timeframe: 'M1',
        eventType: 'EXNESS_BRIDGE',
        providerType: 'EXNESS_BRIDGE',
        price: 2650.5,
        tradeQty: 1.5,
        isGenuineTrade: true,
        sourceTimestampMs: t0 + 1000,
        barSource: 'EXNESS_BRIDGE',
      });
      assert.equal(bars[0].quoteCount, 2);
      assert.equal(bars[0].tradeCount, 1);
      assert.equal(bars[0].exchangeVolume, 1.5);
      assert.equal(bars[0].volume, 1.5);
      assert.equal(bars[0].volumeAvailable, true);
      assert.equal(bars[0].volumeSourceType, 'EXCHANGE_TRADE_VOLUME');
    });

    // 7. Bridge-reported instrument specification validation helper
    await test('7. validateBrokerReportedSpec catches symbol, tickSize, contractSize, and currency mismatches', () => {
      const gold = makeInstrument({ id: 'spec-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
      const ok = validateBrokerReportedSpec(gold, {
        brokerSymbol: 'XAUUSDm',
        tickSize: 0.01,
        contractSize: 100,
        minLot: 0.01,
        maxLot: 50,
        lotStep: 0.01,
        currencyProfit: 'USD',
      });
      assert.equal(ok.matched, true);
      assert.equal(ok.mismatches.length, 0);

      const bad = validateBrokerReportedSpec(gold, {
        brokerSymbol: 'XAUUSD',
        tickSize: 0.001,
        contractSize: 10,
        currencyProfit: 'EUR',
      });
      assert.equal(bad.matched, false);
      assert.equal(bad.mismatches.length, 4);
    });

    // 8. Phase 1B: Bounded FIFO non-adjacent replay cache & reset on reconnect
    await test('8. Bounded replay cache catches non-adjacent duplicates, evicts cleanly past limit, and isolates instruments', () => {
      const gold = makeInstrument({ id: 'p1b-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
      const eur = makeInstrument({ id: 'p1b-eur', requestedLabel: 'EUR/USD', brokerSymbol: 'EURUSDm', tickSize: 0.00001 });
      marketFeedHub.syncInstruments([gold, eur], false, false);
      const now = Date.now();
      marketFeedHub.activateExnessBridgeSession('replay-sess-1', now);

      const baseTs = now - 2000;
      const t1 = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-1',
        requireActiveSession: true,
        bid: 2650.0,
        ask: 2650.2,
        sourceTimestampMs: baseTs,
        tickId: 'gid-0',
      });
      assert.equal(t1.ok, true);

      // GOLD tick must NOT mark unrelated EUR/USD as exnessBridgeConnected: true
      assert.equal(marketFeedHub.getTelemetry(gold, 'M1').exnessBridgeConnected, true);
      assert.equal(marketFeedHub.getTelemetry(eur, 'M1').exnessBridgeConnected, false);

      // Interleave tick gid-1
      const t2 = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-1',
        requireActiveSession: true,
        bid: 2650.1,
        ask: 2650.3,
        sourceTimestampMs: baseTs + 1,
        tickId: 'gid-1',
      });
      assert.equal(t2.ok, true);

      // Non-adjacent replay of gid-0 (even with newer timestamp) MUST be rejected as DUPLICATE
      const nonAdjacentDupId = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-1',
        requireActiveSession: true,
        bid: 2650.2,
        ask: 2650.4,
        sourceTimestampMs: baseTs + 2,
        tickId: 'gid-0',
      });
      assert.equal(nonAdjacentDupId.ok, false);
      if (!nonAdjacentDupId.ok) assert.equal(nonAdjacentDupId.reason, 'DUPLICATE');

      // Non-adjacent replay of exact earlier payload key (same ts as baseTs, WAIT: same ts is not < lastExnessSourceTsMs only if ts === last; test payload key dedup at same ts!)
      const sameTs = baseTs + 10;
      const pA = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-1',
        requireActiveSession: true,
        bid: 2651.0,
        ask: 2651.2,
        sourceTimestampMs: sameTs,
      });
      const pB = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-1',
        requireActiveSession: true,
        bid: 2651.1,
        ask: 2651.3,
        sourceTimestampMs: sameTs,
      });
      assert.equal(pA.ok, true);
      assert.equal(pB.ok, true);
      const nonAdjacentDupKey = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-1',
        requireActiveSession: true,
        bid: 2651.0,
        ask: 2651.2,
        sourceTimestampMs: sameTs,
      });
      assert.equal(nonAdjacentDupKey.ok, false);
      if (!nonAdjacentDupKey.ok) assert.equal(nonAdjacentDupKey.reason, 'DUPLICATE');

      // Eviction: push EXNESS_REPLAY_CACHE_LIMIT new distinct tickIds so 'gid-0' is evicted cleanly
      for (let i = 1; i <= EXNESS_REPLAY_CACHE_LIMIT; i += 1) {
        const res = marketFeedHub.ingestExternalExnessTickDetailed({
          instrumentId: gold.id,
          environment: 'DEMO',
          sessionId: 'replay-sess-1',
          requireActiveSession: true,
          bid: 2652.0 + i * 0.01,
          ask: 2652.2 + i * 0.01,
          sourceTimestampMs: sameTs + 1 + i,
          tickId: `evict-${i}`,
        });
        assert.equal(res.ok, true);
      }
      const afterEvict = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-1',
        requireActiveSession: true,
        bid: 2660.0,
        ask: 2660.2,
        sourceTimestampMs: sameTs + EXNESS_REPLAY_CACHE_LIMIT + 10,
        tickId: 'gid-0',
      });
      assert.equal(afterEvict.ok, true);

      // Reconnect session resets replay cache AND clears active flag until a genuine tick arrives
      marketFeedHub.activateExnessBridgeSession('replay-sess-2', now + 1000);
      assert.equal(marketFeedHub.getTelemetry(gold, 'M1').exnessBridgeConnected, false);
      const reusedAfterReconnect = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'replay-sess-2',
        requireActiveSession: true,
        bid: 2650.0,
        ask: 2650.2,
        sourceTimestampMs: now,
        tickId: 'gid-0',
      });
      assert.equal(reusedAfterReconnect.ok, true);
      assert.equal(marketFeedHub.getTelemetry(gold, 'M1').exnessBridgeConnected, true);
      marketFeedHub.deactivateExnessBridge();
    });

    // 9. Phase 1B: Reject excessively old first-session tick (STALE_TICK_AGE)
    await test('9. Excessively old first-session ticks are rejected with STALE_TICK_AGE', () => {
      delete process.env.EXNESS_MAX_TICK_AGE_MS;
      assert.equal(getExnessMaxTickAgeMs(), DEFAULT_EXNESS_MAX_TICK_AGE_MS);

      const gold = makeInstrument({ id: 'p1b-age-gold', requestedLabel: 'GOLD/USD', brokerSymbol: 'XAUUSDm' });
      marketFeedHub.syncInstruments([gold], false, false);
      const now = Date.now();
      marketFeedHub.activateExnessBridgeSession('age-sess', now);

      const tooOld = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'age-sess',
        requireActiveSession: true,
        bid: 2650.0,
        ask: 2650.2,
        sourceTimestampMs: now - DEFAULT_EXNESS_MAX_TICK_AGE_MS - 5000,
      });
      assert.equal(tooOld.ok, false);
      if (!tooOld.ok) assert.equal(tooOld.reason, 'STALE_TICK_AGE');
      assert.equal(marketFeedHub.getTelemetry(gold, 'M1').lastQuote, null);
      assert.equal(marketFeedHub.getTelemetry(gold, 'M1').exnessBridgeConnected, false);

      // Configurable override works
      process.env.EXNESS_MAX_TICK_AGE_MS = '5000';
      assert.equal(getExnessMaxTickAgeMs(), 5000);
      const tooOldCustom = marketFeedHub.ingestExternalExnessTickDetailed({
        instrumentId: gold.id,
        environment: 'DEMO',
        sessionId: 'age-sess',
        requireActiveSession: true,
        bid: 2650.0,
        ask: 2650.2,
        sourceTimestampMs: now - 8000,
      });
      assert.equal(tooOldCustom.ok, false);
      if (!tooOldCustom.ok) assert.equal(tooOldCustom.reason, 'STALE_TICK_AGE');

      delete process.env.EXNESS_MAX_TICK_AGE_MS;
      marketFeedHub.deactivateExnessBridge();
    });

    // 10. Phase 1B: Fail-closed owner authorization unit checks
    await test('10. verifyOwnerAuth and session lifecycle fail closed (503 unset, 401 missing/expired, 403 wrong)', () => {
      delete process.env.CABNEXA_OWNER_ACCESS_TOKEN;
      const unset = verifyOwnerAuth(undefined, undefined);
      assert.equal(unset.ok, false);
      if (!unset.ok) assert.equal(unset.status, 503);

      const createUnset = createOwnerSession('anything');
      assert.equal(createUnset.ok, false);
      if (!createUnset.ok) assert.equal(createUnset.status, 503);

      process.env.CABNEXA_OWNER_ACCESS_TOKEN = 'test-only-owner-secret-phase1b';
      const missing = verifyOwnerAuth(undefined, undefined);
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.status, 401);

      const wrongBearer = verifyOwnerAuth('Bearer wrong', undefined);
      assert.equal(wrongBearer.ok, false);
      if (!wrongBearer.ok) assert.equal(wrongBearer.status, 403);

      const okBearer = verifyOwnerAuth('Bearer test-only-owner-secret-phase1b', undefined);
      assert.deepEqual(okBearer, { ok: true, method: 'BEARER' });

      const badLogin = createOwnerSession('wrong');
      assert.equal(badLogin.ok, false);
      if (!badLogin.ok) assert.equal(badLogin.status, 403);

      const session = createOwnerSession('test-only-owner-secret-phase1b');
      assert.equal(session.ok, true);
      if (session.ok) {
        const cookieHdr = `${OWNER_SESSION_COOKIE}=${encodeURIComponent(session.sessionToken)}`;
        assert.deepEqual(verifyOwnerAuth(undefined, cookieHdr), { ok: true, method: 'COOKIE' });
        revokeOwnerSession(cookieHdr);
        const revoked = verifyOwnerAuth(undefined, cookieHdr);
        assert.equal(revoked.ok, false);
        if (!revoked.ok) assert.equal(revoked.status, 401);
      }
    });
  } finally {
    restoreEnv();
  }

  console.log(`\nMT5 Phase 1B Security Tests Summary: ${passed}/${passed + failed} passed.`);
  if (failed > 0) process.exit(1);
}

void run();
