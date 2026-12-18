import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { GoogleGenAI } from '@google/genai';
import { appendAudit, loadState, saveState } from './server/store.ts';
import {
  calculatePositionRisk,
  generateMarketSeriesAsync,
  isInstrumentValidated,
  scanInstrumentForCabSetups,
} from './server/marketEngine.ts';
import {
  isChecklistComplete,
  marketFeedHub,
  SOURCE_SYMBOL_MAP,
  TIMEFRAME_SECONDS,
} from './server/marketFeed.ts';
import type {
  AppStateSnapshot,
  CapitalEvent,
  FeedStatus,
  InstrumentSpec,
  MarketTick,
  MarketWsServerMessage,
  Timeframe,
} from './src/types/cabnexa.ts';
import type { ChartDrawing } from './src/types/drawings.ts';

const PORT = Number(process.env.PORT || 3000);

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Configure it in Settings > Secrets to run AI analysis.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

async function runFullScan(state: ReturnType<typeof loadState>, timeframe: Timeframe = 'M15') {
  const allDecisions = [];
  for (const inst of state.instruments) {
    if (inst.status === 'Disabled') continue;
    let preloadedSeries;
    if (inst.status === 'Active' && isInstrumentValidated(inst)) {
      try {
        preloadedSeries = await generateMarketSeriesAsync(inst, timeframe, 140);
      } catch {
        // Fallback to cached series if upstream REST is momentarily unavailable
      }
    }
    const { decisions } = scanInstrumentForCabSetups({
      instrument: inst,
      timeframe,
      account: state.account,
      autopilot: state.autopilot,
      riskSettings: state.riskSettings,
      openPositions: state.positions,
      preloadedSeries,
    });
    allDecisions.push(...decisions);
  }
  state.setups = allDecisions;
  state.autopilot.lastScanAt = new Date().toISOString();
}

function hydrateLiveStateSnapshot(state: AppStateSnapshot): AppStateSnapshot {
  let latestTickMs: number | null = null;
  let anyExnessBridge = false;

  for (const inst of state.instruments) {
    if (inst.status !== 'Active') continue;
    const telemetry = marketFeedHub.getTelemetry(inst);
    if (telemetry.exnessBridgeConnected) {
      anyExnessBridge = true;
    }
    if (
      telemetry.lastTickReceivedAtMs !== null &&
      (latestTickMs === null || telemetry.lastTickReceivedAtMs > latestTickMs)
    ) {
      latestTickMs = telemetry.lastTickReceivedAtMs;
    }
    const mapping = SOURCE_SYMBOL_MAP[inst.requestedLabel];
    if (mapping && !telemetry.exnessBridgeConnected) {
      inst.volumeBasis = mapping.volumeBasis;
    }
  }

  const nowMs = Date.now();
  const freshnessSec =
    !state.account.connected || latestTickMs === null
      ? 999
      : Math.max(0, Math.round((nowMs - latestTickMs) / 1000));

  state.account.dataFreshnessSec = freshnessSec;
  state.account.brokerName = anyExnessBridge
    ? 'Exness (Demo Bridge)'
    : 'Exness Demo (Target · Bridge Pending)';
  state.account.platform = anyExnessBridge
    ? 'MT5 Bridge Connected (Direct Demo Push)'
    : 'MT5 Bridge Pending · Public Exchange Proxy Feed';
  if (!state.account.connected) {
    state.account.gatewayStatus = 'Disconnected';
  } else if (!marketFeedHub.isUpstreamConnected() && !anyExnessBridge) {
    state.account.gatewayStatus = 'Degraded';
  } else {
    state.account.gatewayStatus = 'Healthy';
  }

  return state;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Start authoritative live market feed hub (does not block server listening)
  const bootState = loadState();
  marketFeedHub.start(bootState.instruments, bootState.account.connected);
  if (bootState.setups.length === 0) {
    runFullScan(bootState, 'M15')
      .then(() => saveState(bootState))
      .catch(() => {
        // Initial scan will be retried on user request or next scanner run
      });
  }

  // Health endpoint
  app.get('/api/health', (_req, res) => {
    const state = hydrateLiveStateSnapshot(loadState());
    res.json({
      status: 'ok',
      environment: state.account.environment,
      realModeEnabled: state.account.realModeEnabled,
      gatewayStatus: state.account.gatewayStatus,
      upstreamConnected: marketFeedHub.isUpstreamConnected(),
      timestamp: new Date().toISOString(),
    });
  });

  // Full snapshot
  app.get('/api/state', (_req, res) => {
    const state = hydrateLiveStateSnapshot(loadState());
    res.json(state);
  });

  // Live Feed & Candle Aggregation Diagnostics endpoint
  app.get('/api/market-diagnostics', async (req, res) => {
    const state = loadState();
    const timeframe = (String(req.query.timeframe || 'M3') as Timeframe);
    const validTimeframes: Timeframe[] = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];
    const tf: Timeframe = validTimeframes.includes(timeframe) ? timeframe : 'M3';
    const tfSec = TIMEFRAME_SECONDS[tf];
    const nowMs = Date.now();
    const expectedBucketSec = Math.floor(Math.floor(nowMs / 1000) / tfSec) * tfSec;

    const instrumentDiagnostics = await Promise.all(
      state.instruments.map(async (inst) => {
        const telemetry = marketFeedHub.getTelemetry(inst);
        let latestBar = null;
        if (inst.status === 'Active' && isInstrumentValidated(inst)) {
          try {
            const series = await generateMarketSeriesAsync(inst, tf, 10);
            latestBar = series.bars[series.bars.length - 1] ?? null;
          } catch {
            latestBar = null;
          }
        }
        const latestTickMs = telemetry.lastTickReceivedAtMs;
        return {
          instrumentId: inst.id,
          requestedLabel: inst.requestedLabel,
          brokerSymbol: inst.brokerSymbol,
          status: inst.status,
          validated: isInstrumentValidated(inst),
          feedStatus: telemetry.feedStatus,
          actualSource: telemetry.actualSource,
          exnessBridgeConnected: telemetry.exnessBridgeConnected,
          lastTickReceivedAtMs: latestTickMs,
          lastTickReceivedIso: latestTickMs ? new Date(latestTickMs).toISOString() : null,
          lastSourceTimestampMs: telemetry.lastSourceTimestampMs,
          lastSourceTimestampIso: telemetry.lastSourceTimestampMs
            ? new Date(telemetry.lastSourceTimestampMs).toISOString()
            : null,
          tickAgeMs: latestTickMs !== null ? nowMs - latestTickMs : null,
          ticksLast60s: telemetry.ticksLast60s,
          latestBar,
          latestBarTimeIso: latestBar ? new Date(latestBar.time * 1000).toISOString() : null,
          expectedBucketTimeIso: new Date(expectedBucketSec * 1000).toISOString(),
          bucketAligned: latestBar ? latestBar.time === expectedBucketSec : false,
        };
      })
    );

    res.json({
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
      timeframe: tf,
      gatewayConnected: marketFeedHub.isGatewayConnected(),
      upstreamConnected: marketFeedHub.isUpstreamConnected(),
      exnessBridgeEnvDetected: Boolean(
        process.env.EXNESS_MT5_HOST || process.env.EXNESS_BRIDGE_URL || process.env.MT5_LOGIN
      ),
      instruments: instrumentDiagnostics,
    });
  });

  // Market data + CAB chart annotations for a given instrument and timeframe
  app.get('/api/market-data', async (req, res) => {
    try {
      const state = loadState();
      const instrumentId = String(req.query.instrumentId || 'inst-gold');
      const timeframe = (String(req.query.timeframe || 'M15') as Timeframe);
      const validTimeframes: Timeframe[] = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];

      if (!validTimeframes.includes(timeframe)) {
        return res.status(400).json({ error: 'Unsupported timeframe requested.' });
      }

      const inst = state.instruments.find((i) => i.id === instrumentId);
      if (!inst) {
        return res.status(404).json({ error: 'Instrument not found.' });
      }

      const series = await generateMarketSeriesAsync(inst, timeframe, 140);
      const { decisions, annotations } = scanInstrumentForCabSetups({
        instrument: inst,
        timeframe,
        account: state.account,
        autopilot: state.autopilot,
        riskSettings: state.riskSettings,
        openPositions: state.positions,
        preloadedSeries: series,
      });

      res.json({
        instrument: inst,
        timeframe,
        validated: isInstrumentValidated(inst),
        ...series,
        decisions,
        annotations,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to retrieve upstream market bars.';
      res.status(502).json({ error: msg });
    }
  });

  // Persistent chart drawings per instrument + timeframe
  app.get('/api/drawings', (req, res) => {
    const state = loadState();
    const instrumentId = String(req.query.instrumentId || 'inst-gold');
    const timeframe = String(req.query.timeframe || 'M15');
    const key = `${instrumentId}::${timeframe}`;
    res.json({
      key,
      drawings: state.drawings?.[key] ?? [],
    });
  });

  app.put('/api/drawings', (req, res) => {
    const state = loadState();
    const { instrumentId, timeframe, drawings } = req.body ?? {};
    if (typeof instrumentId !== 'string' || typeof timeframe !== 'string' || !Array.isArray(drawings)) {
      return res.status(400).json({ error: 'instrumentId, timeframe, and drawings array are required.' });
    }
    const key = `${instrumentId}::${timeframe}`;
    if (!state.drawings) state.drawings = {};
    state.drawings[key] = (drawings as ChartDrawing[]).slice(0, 250);
    saveState(state);
    res.json({ key, count: state.drawings[key].length });
  });

  // Trigger manual CAB scanner sweep across watchlist
  app.post('/api/scanner/run', async (req, res) => {
    const timeframe = (String(req.body?.timeframe || 'M15') as Timeframe);
    const state = loadState();
    if (!state.autopilot.scanningEnabled) {
      return res.status(400).json({ error: 'Scanner is paused in Autopilot controls.' });
    }
    await runFullScan(state, timeframe);
    appendAudit(
      state,
      'EXECUTION',
      'CAB_SCAN_EXECUTED',
      `Scanned ${state.instruments.length} watchlist instruments on ${timeframe}; detected ${state.setups.length} evaluated setups.`
    );
    saveState(state);
    res.json({ setups: state.setups, lastScanAt: state.autopilot.lastScanAt });
  });

  // Autopilot & Emergency Stop Controls
  app.post('/api/autopilot/update', (req, res) => {
    const state = loadState();
    const {
      scanningEnabled,
      newEntriesEnabled,
      positionManagementActive,
      emergencyStopLocked,
      lockReason,
    } = req.body ?? {};

    if (typeof emergencyStopLocked === 'boolean') {
      state.autopilot.emergencyStopLocked = emergencyStopLocked;
      if (emergencyStopLocked) {
        state.autopilot.newEntriesEnabled = false;
        const reason = lockReason || 'Owner triggered Emergency Stop Lock.';
        state.autopilot.lockReason = reason;
        appendAudit(
          state,
          'AUTOPILOT',
          'EMERGENCY_STOP_LOCKED',
          reason
        );
      } else {
        state.autopilot.lockReason = undefined;
        appendAudit(
          state,
          'AUTOPILOT',
          'EMERGENCY_STOP_CLEARED',
          'Owner explicitly cleared Emergency Stop Lock. New entries remain gated.'
        );
      }
    }

    if (typeof scanningEnabled === 'boolean') {
      state.autopilot.scanningEnabled = scanningEnabled;
      appendAudit(
        state,
        'AUTOPILOT',
        scanningEnabled ? 'SCANNING_RESUMED' : 'SCANNING_PAUSED',
        `Market scanning ${scanningEnabled ? 'enabled' : 'paused'} by owner.`
      );
    }

    if (typeof newEntriesEnabled === 'boolean') {
      if (state.autopilot.emergencyStopLocked && newEntriesEnabled) {
        return res.status(400).json({
          error: 'Cannot enable new entries while Emergency Stop Lock is active.',
        });
      }
      state.autopilot.newEntriesEnabled = newEntriesEnabled;
      appendAudit(
        state,
        'AUTOPILOT',
        newEntriesEnabled ? 'NEW_ENTRIES_ENABLED' : 'NEW_ENTRIES_PAUSED',
        `Demo new-entry permission set to ${newEntriesEnabled}.`
      );
    }

    if (typeof positionManagementActive === 'boolean') {
      state.autopilot.positionManagementActive = positionManagementActive;
    }

    saveState(state);
    res.json({ autopilot: state.autopilot, auditLogs: state.auditLogs });
  });

  // Broker Gateway connection / reconciliation simulation (Demo only)
  app.post('/api/broker/toggle', (req, res) => {
    const state = loadState();
    const { connected } = req.body ?? {};
    if (typeof connected !== 'boolean') {
      return res.status(400).json({ error: 'connected boolean is required.' });
    }
    state.account.connected = connected;
    state.account.gatewayStatus = connected ? 'Healthy' : 'Disconnected';
    state.account.lastSyncAt = new Date().toISOString();
    state.account.dataFreshnessSec = connected ? 2 : 999;

    if (!connected) {
      state.autopilot.newEntriesEnabled = false;
    }

    appendAudit(
      state,
      'SYSTEM',
      connected ? 'BROKER_RECONCILED' : 'BROKER_DISCONNECTED',
      connected
        ? 'Demo broker gateway connected and open positions reconciled.'
        : 'Demo broker gateway disconnected; new entries automatically blocked.'
    );
    saveState(state);
    marketFeedHub.syncInstruments(state.instruments, state.account.connected);
    res.json({ account: state.account, autopilot: state.autopilot, auditLogs: state.auditLogs });
  });

  // Optional direct push endpoint for a real Exness MT5/MT4 EA bridge (Demo only)
  app.post('/api/broker/ingest-tick', (req, res) => {
    const { instrumentId, bid, ask, sourceTimestampMs, tradeQty } = req.body ?? {};
    const numBid = Number(bid);
    const numAsk = Number(ask);
    if (typeof instrumentId !== 'string' || !Number.isFinite(numBid) || !Number.isFinite(numAsk) || numBid <= 0 || numAsk <= 0) {
      return res.status(400).json({ error: 'Valid instrumentId, positive bid, and positive ask are required.' });
    }
    const tick = marketFeedHub.ingestExternalExnessTick({
      instrumentId,
      bid: numBid,
      ask: numAsk,
      sourceTimestampMs: Number.isFinite(Number(sourceTimestampMs)) ? Number(sourceTimestampMs) : undefined,
      tradeQty: Number.isFinite(Number(tradeQty)) ? Number(tradeQty) : undefined,
    });
    if (!tick) {
      return res.status(409).json({ error: 'Instrument not registered or broker gateway disconnected.' });
    }
    res.json({ ok: true, tick });
  });

  // Update Risk Settings with Hard 2% Combined Open Risk Invariant
  app.post('/api/risk/settings', async (req, res) => {
    const state = loadState();
    const body = req.body ?? {};

    const perTradeRiskPct = Number(body.perTradeRiskPct ?? state.riskSettings.perTradeRiskPct);
    const combinedOpenRiskMaxPct = Number(
      body.combinedOpenRiskMaxPct ?? state.riskSettings.combinedOpenRiskMaxPct
    );
    const dailyLossLimitPct = Number(body.dailyLossLimitPct ?? state.riskSettings.dailyLossLimitPct);
    const drawdownWarningPct = Number(
      body.drawdownWarningPct ?? state.riskSettings.drawdownWarningPct
    );
    const drawdownPausePct = Number(body.drawdownPausePct ?? state.riskSettings.drawdownPausePct);
    const maxSimultaneousPositions = Number(
      body.maxSimultaneousPositions ?? state.riskSettings.maxSimultaneousPositions
    );
    const minMarginLevelPct = Number(body.minMarginLevelPct ?? state.riskSettings.minMarginLevelPct);
    const capitalProtectionMode =
      typeof body.capitalProtectionMode === 'boolean'
        ? body.capitalProtectionMode
        : state.riskSettings.capitalProtectionMode;

    if (combinedOpenRiskMaxPct > 2.0) {
      return res.status(400).json({
        error:
          'Hard invariant violation (PRD §12.3): Combined open-risk ceiling cannot be raised above 2.0% of current equity.',
      });
    }
    if (perTradeRiskPct <= 0 || perTradeRiskPct > combinedOpenRiskMaxPct) {
      return res.status(400).json({
        error: 'Per-trade risk must be > 0% and <= combined open-risk ceiling.',
      });
    }

    state.riskSettings = {
      ...state.riskSettings,
      perTradeRiskPct,
      combinedOpenRiskMaxPct,
      dailyLossLimitPct,
      drawdownWarningPct,
      drawdownPausePct,
      maxSimultaneousPositions,
      minMarginLevelPct,
      capitalProtectionMode,
      updatedAt: new Date().toISOString(),
      version: state.riskSettings.version + 1,
    };

    appendAudit(
      state,
      'RISK',
      'RISK_SETTINGS_UPDATED',
      `v${state.riskSettings.version}: Per-trade ${perTradeRiskPct}%, Combined Max ${combinedOpenRiskMaxPct}%, Daily Limit ${dailyLossLimitPct}%, Capital Protection ${capitalProtectionMode ? 'ON' : 'OFF'}.`
    );
    await runFullScan(state, 'M15');
    saveState(state);
    res.json({ riskSettings: state.riskSettings, setups: state.setups, auditLogs: state.auditLogs });
  });

  // Position Risk Calculator
  app.post('/api/risk/calculate', (req, res) => {
    const state = loadState();
    const { instrumentId, entryPrice, stopLoss, desiredRiskPct } = req.body ?? {};
    const inst = state.instruments.find((i) => i.id === instrumentId);
    if (!inst) {
      return res.status(404).json({ error: 'Instrument not found.' });
    }
    const calc = calculatePositionRisk({
      accountEquity: state.account.equity,
      instrument: inst,
      entryPrice: Number(entryPrice),
      stopLoss: Number(stopLoss),
      desiredRiskPct: Number(desiredRiskPct ?? state.riskSettings.perTradeRiskPct),
      existingOpenPositions: state.positions,
      combinedOpenRiskMaxPct: state.riskSettings.combinedOpenRiskMaxPct,
    });
    res.json(calc);
  });

  // Capital Events (Allocations, Deposits, Withdrawals)
  app.post('/api/capital/events', (req, res) => {
    const state = loadState();
    const { type, amount, effectiveDate, reference, notes } = req.body ?? {};
    const numericAmount = Number(amount);
    if (!['ALLOCATION', 'DEPOSIT', 'WITHDRAWAL'].includes(type)) {
      return res.status(400).json({ error: 'Invalid capital event type.' });
    }
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: 'Amount must be a positive number.' });
    }

    const event: CapitalEvent = {
      id: `CAP-${Date.now().toString().slice(-4)}`,
      environment: state.account.environment,
      type,
      amount: numericAmount,
      currency: state.account.currency,
      effectiveDate: effectiveDate || new Date().toISOString().slice(0, 10),
      reference: reference || `OWNER-${type}-${Date.now().toString().slice(-4)}`,
      notes: notes || '',
      reconciled: false,
      createdAt: new Date().toISOString(),
    };

    state.capitalEvents.unshift(event);
    appendAudit(
      state,
      'CAPITAL',
      `CAPITAL_EVENT_${type}`,
      `Recorded ${type} of ${numericAmount} ${event.currency} (Ref: ${event.reference}). Broker equity not overwritten until reconciled.`
    );
    saveState(state);
    res.json({ capitalEvents: state.capitalEvents, auditLogs: state.auditLogs });
  });

  // Reconcile capital event with demo broker balance
  app.post('/api/capital/events/:id/reconcile', (req, res) => {
    const state = loadState();
    const event = state.capitalEvents.find((c) => c.id === req.params.id);
    if (!event) {
      return res.status(404).json({ error: 'Capital event not found.' });
    }
    if (event.reconciled) {
      return res.json({ capitalEvents: state.capitalEvents, account: state.account });
    }

    event.reconciled = true;
    if (event.type === 'DEPOSIT') {
      state.account.balance = Math.round((state.account.balance + event.amount) * 100) / 100;
      state.account.equity = Math.round((state.account.equity + event.amount) * 100) / 100;
      state.account.freeMargin = Math.round((state.account.freeMargin + event.amount) * 100) / 100;
    } else if (event.type === 'WITHDRAWAL') {
      state.account.balance = Math.max(0, Math.round((state.account.balance - event.amount) * 100) / 100);
      state.account.equity = Math.max(0, Math.round((state.account.equity - event.amount) * 100) / 100);
      state.account.freeMargin = Math.max(0, Math.round((state.account.freeMargin - event.amount) * 100) / 100);
    }

    appendAudit(
      state,
      'CAPITAL',
      'CAPITAL_EVENT_RECONCILED',
      `Reconciled ${event.id} (${event.type} ${event.amount} ${event.currency}). Demo equity updated to ${state.account.equity}.`
    );
    saveState(state);
    res.json({
      capitalEvents: state.capitalEvents,
      account: state.account,
      auditLogs: state.auditLogs,
    });
  });

  // Instrument Checklist & Status Update
  app.post('/api/instruments/:id/update', async (req, res) => {
    const state = loadState();
    const inst = state.instruments.find((i) => i.id === req.params.id);
    if (!inst) {
      return res.status(404).json({ error: 'Instrument not found.' });
    }

    const { brokerSymbol, assetClass, status, checklist, validationNote } = req.body ?? {};
    if (typeof brokerSymbol === 'string' && brokerSymbol.trim()) {
      inst.brokerSymbol = brokerSymbol.trim();
    }
    if (typeof assetClass === 'string') {
      inst.assetClass = assetClass as InstrumentSpec['assetClass'];
    }
    if (checklist && typeof checklist === 'object') {
      inst.checklist = { ...inst.checklist, ...checklist };
    }
    if (typeof validationNote === 'string') {
      inst.validationNote = validationNote;
    }

    const fullyValidated = isInstrumentValidated(inst);
    if (status === 'Active' && !fullyValidated) {
      return res.status(400).json({
        error:
          'Instrument cannot be set Active until all 6 validation checklist items are verified.',
      });
    }
    if (status) {
      inst.status = status;
    } else if (fullyValidated && inst.status === 'Pending Validation') {
      inst.status = 'Active';
    }

    appendAudit(
      state,
      'INSTRUMENT',
      'INSTRUMENT_UPDATED',
      `${inst.requestedLabel} (${inst.brokerSymbol}) -> status: ${inst.status}, validated: ${fullyValidated}.`
    );
    await runFullScan(state, 'M15');
    saveState(state);
    marketFeedHub.syncInstruments(state.instruments, state.account.connected);
    res.json({ instruments: state.instruments, setups: state.setups, auditLogs: state.auditLogs });
  });

  // Add new dynamic watchlist instrument
  app.post('/api/instruments', (req, res) => {
    const state = loadState();
    const { requestedLabel, brokerSymbol, assetClass, contractSize, tickSize, tickValueUsd, volumeBasis } =
      req.body ?? {};
    if (!requestedLabel || !brokerSymbol) {
      return res.status(400).json({ error: 'Requested label and broker symbol are required.' });
    }
    const newInst: InstrumentSpec = {
      id: `inst-${Date.now().toString().slice(-5)}`,
      requestedLabel: String(requestedLabel).trim(),
      brokerSymbol: String(brokerSymbol).trim(),
      assetClass: assetClass || 'Forex',
      status: 'Pending Validation',
      contractSize: Number(contractSize) || 100000,
      minLot: 0.01,
      maxLot: 20,
      lotStep: 0.01,
      tickSize: Number(tickSize) || 0.0001,
      tickValueUsd: Number(tickValueUsd) || 1.0,
      profitCurrency: 'USD',
      volumeBasis: volumeBasis || 'Tick Volume (Exness Demo Feed)',
      typicalSpreadPoints: 15,
      maxAllowedSpreadPoints: 35,
      sessions: 'Owner Verification Pending',
      allowedTimeframes: ['M15', 'H1'],
      checklist: {
        brokerSymbolVerified: false,
        contractSpecsKnown: false,
        sessionsAndSpreadsKnown: false,
        marketDataAndVolumeIdentified: false,
        strategyTimeframeConfigured: false,
        historicalDataAvailable: false,
      },
      validationNote: 'Added by owner; complete 6-point checklist before enabling scanning.',
    };
    state.instruments.push(newInst);
    appendAudit(
      state,
      'INSTRUMENT',
      'INSTRUMENT_ADDED',
      `Added ${newInst.requestedLabel} (${newInst.brokerSymbol}) in Pending Validation state.`
    );
    saveState(state);
    marketFeedHub.syncInstruments(state.instruments, state.account.connected);
    res.json({ instruments: state.instruments, auditLogs: state.auditLogs });
  });

  // Execute approved CAB setup in Demo mode (strictly gated & idempotent)
  app.post('/api/executions/demo-order', (req, res) => {
    const state = loadState();
    const { setupId } = req.body ?? {};
    const setup = state.setups.find((s) => s.id === setupId);
    if (!setup) {
      return res.status(404).json({ error: 'Setup not found.' });
    }

    // Idempotency: prevent duplicate position for same setupId
    const existing = state.positions.find((p) => p.setupId === setupId && p.status === 'OPEN');
    if (existing) {
      return res.status(409).json({
        error: `Idempotency guard blocked duplicate order for setup ${setupId}.`,
      });
    }

    if (setup.disposition !== 'APPROVED') {
      // Log rejected attempt to journal
      state.journal.unshift({
        id: `JRN-${Date.now().toString().slice(-5)}`,
        environment: 'DEMO',
        setupId: setup.id,
        symbol: setup.symbol,
        direction: setup.direction,
        timeframe: setup.timeframe,
        strategyVersion: setup.strategyVersion,
        ruleIds: setup.ruleIds,
        decision: 'REJECTED',
        timestamp: new Date().toISOString(),
        proposedEntry: setup.proposedEntry,
        stopLoss: setup.stopLoss,
        takeProfit: setup.takeProfit,
        lotSize: 0,
        riskUsd: 0,
        riskPct: 0,
        combinedOpenRiskPctAtDecision: state.positions
          .filter((p) => p.status === 'OPEN')
          .reduce((a, b) => a + b.openRiskPct, 0),
        qualityScore: setup.score.total,
        failedGates: setup.gates.filter((g) => !g.passed).map((g) => g.gateId),
        explanation: `Execution blocked: setup disposition is ${setup.disposition}. ${setup.explanation}`,
      });
      saveState(state);
      return res.status(400).json({ error: `Cannot execute setup with disposition ${setup.disposition}.` });
    }

    if (state.autopilot.emergencyStopLocked || !state.account.connected) {
      return res.status(400).json({
        error: 'Execution blocked by Emergency Stop Lock or disconnected broker gateway.',
      });
    }

    const openRiskPct = state.positions
      .filter((p) => p.status === 'OPEN')
      .reduce((acc, p) => acc + p.openRiskPct, 0);

    if (openRiskPct + setup.riskPctOfEquity > state.riskSettings.combinedOpenRiskMaxPct) {
      return res.status(400).json({
        error: 'Execution blocked: would breach 2.0% combined open risk ceiling.',
      });
    }

    const posId = `POS-DEMO-${Date.now().toString().slice(-5)}`;
    const spreadCostUsd = Math.round(setup.calculatedLotSize * 18 * 100) / 100;
    const commissionUsd = Math.round(setup.calculatedLotSize * 7 * 100) / 100;

    state.positions.unshift({
      id: posId,
      environment: 'DEMO',
      setupId: setup.id,
      symbol: setup.symbol,
      direction: setup.direction,
      lotSize: setup.calculatedLotSize,
      entryPrice: setup.proposedEntry,
      currentPrice: setup.proposedEntry,
      stopLoss: setup.stopLoss,
      takeProfit: setup.takeProfit,
      openedAt: new Date().toISOString(),
      strategyVersion: setup.strategyVersion,
      openRiskUsd: setup.riskAmountUsd,
      openRiskPct: setup.riskPctOfEquity,
      grossPnlUsd: 0,
      spreadCostUsd,
      commissionUsd,
      swapUsd: 0,
      netPnlUsd: -(spreadCostUsd + commissionUsd),
      status: 'OPEN',
    });

    state.journal.unshift({
      id: `JRN-${Date.now().toString().slice(-5)}`,
      environment: 'DEMO',
      setupId: setup.id,
      symbol: setup.symbol,
      direction: setup.direction,
      timeframe: setup.timeframe,
      strategyVersion: setup.strategyVersion,
      ruleIds: setup.ruleIds,
      decision: 'EXECUTED_DEMO',
      timestamp: new Date().toISOString(),
      proposedEntry: setup.proposedEntry,
      actualFill: setup.proposedEntry,
      stopLoss: setup.stopLoss,
      takeProfit: setup.takeProfit,
      lotSize: setup.calculatedLotSize,
      riskUsd: setup.riskAmountUsd,
      riskPct: setup.riskPctOfEquity,
      combinedOpenRiskPctAtDecision: Math.round((openRiskPct + setup.riskPctOfEquity) * 100) / 100,
      qualityScore: setup.score.total,
      failedGates: [],
      explanation: `Demo execution confirmed with mandatory SL at ${setup.stopLoss}. ${setup.explanation}`,
    });

    appendAudit(
      state,
      'EXECUTION',
      'DEMO_ORDER_EXECUTED',
      `${posId}: ${setup.direction} ${setup.calculatedLotSize} lots ${setup.symbol} @ ${setup.proposedEntry}, SL ${setup.stopLoss} (Risk ${setup.riskPctOfEquity}%).`
    );
    saveState(state);
    res.json({ positions: state.positions, journal: state.journal, auditLogs: state.auditLogs });
  });

  // Close an open demo position
  app.post('/api/positions/:id/close', (req, res) => {
    const state = loadState();
    const pos = state.positions.find((p) => p.id === req.params.id && p.status === 'OPEN');
    if (!pos) {
      return res.status(404).json({ error: 'Open demo position not found.' });
    }
    pos.status = 'CLOSED';
    pos.closedAt = new Date().toISOString();
    pos.exitReason = req.body?.reason || 'Manual Owner Demo Close';

    state.account.balance = Math.round((state.account.balance + pos.netPnlUsd) * 100) / 100;
    state.account.equity = Math.round((state.account.equity + pos.netPnlUsd) * 100) / 100;

    state.journal.unshift({
      id: `JRN-${Date.now().toString().slice(-5)}`,
      environment: 'DEMO',
      setupId: pos.setupId,
      symbol: pos.symbol,
      direction: pos.direction,
      timeframe: 'M15',
      strategyVersion: pos.strategyVersion,
      ruleIds: ['CAB-RSK-06'],
      decision: 'CLOSED',
      timestamp: pos.closedAt,
      proposedEntry: pos.entryPrice,
      actualFill: pos.entryPrice,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      lotSize: pos.lotSize,
      riskUsd: pos.openRiskUsd,
      riskPct: pos.openRiskPct,
      combinedOpenRiskPctAtDecision: pos.openRiskPct,
      qualityScore: 88,
      failedGates: [],
      explanation: `Position closed (${pos.exitReason}). Net P&L after costs: $${pos.netPnlUsd.toFixed(2)}.`,
      grossPnlUsd: pos.grossPnlUsd,
      netPnlUsd: pos.netPnlUsd,
      rMultiple: pos.openRiskUsd > 0 ? Math.round((pos.netPnlUsd / pos.openRiskUsd) * 100) / 100 : 0,
    });

    appendAudit(
      state,
      'EXECUTION',
      'DEMO_POSITION_CLOSED',
      `Closed ${pos.id} (${pos.symbol}) — Net P&L $${pos.netPnlUsd.toFixed(2)}.`
    );
    saveState(state);
    res.json({
      account: state.account,
      positions: state.positions,
      journal: state.journal,
      auditLogs: state.auditLogs,
    });
  });

  // Gemini AI: Daily Market Bias & Scenario Narrative (PRD §11)
  app.post('/api/intelligence/daily-bias', async (req, res) => {
    try {
      const state = loadState();
      const instrumentId = String(req.body?.instrumentId || 'inst-gold');
      const sessionWindow = String(req.body?.sessionWindow || 'London / New York Overlap');
      const inst = state.instruments.find((i) => i.id === instrumentId);
      if (!inst) {
        return res.status(404).json({ error: 'Instrument not found.' });
      }

      const h1Series = await generateMarketSeriesAsync(inst, 'H1', 60);
      const recentBars = h1Series.bars.slice(-16).map((b) => ({
        timeUtc: new Date(b.time * 1000).toISOString(),
        o: b.open,
        h: b.high,
        l: b.low,
        c: b.close,
        vol: b.volume,
        relVol: b.relativeVolume,
        cab: b.isCabCandidate || false,
      }));

      const ai = getGeminiClient();
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        store: false,
        system_instruction:
          'You are the CABNEXA Market Intelligence Analyst. Generate a rigorous, evidence-grounded Daily Market Bias report following VSA/CAB principles. Never fabricate price data, news events, or win probabilities. Explicitly cite observable price/volume structure, conditional primary/alternative scenarios, explicit invalidation price/condition, and missing inputs.',
        input: JSON.stringify({
          instrument: inst.requestedLabel,
          brokerSymbol: inst.brokerSymbol,
          volumeBasis: inst.volumeBasis,
          sessionWindow,
          recentH1Bars: recentBars,
          activeRulebookStatus:
            'Bullish CAB rules provisional/verified; Bearish CAB symmetry UNRESOLVED and disabled.',
        }),
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              bias: {
                type: 'string',
                description:
                  'One of: Strong Bullish, Bullish, Neutral / Ranging, Bearish, Strong Bearish, Uncertain',
              },
              evidence: { type: 'string' },
              primaryScenario: { type: 'string' },
              alternativeScenario: { type: 'string' },
              invalidation: { type: 'string' },
              keyLevels: { type: 'array', items: { type: 'string' } },
              cabImplications: { type: 'string' },
              confidenceLabel: { type: 'string' },
              missingInputs: { type: 'string' },
            },
            required: [
              'bias',
              'evidence',
              'primaryScenario',
              'alternativeScenario',
              'invalidation',
              'keyLevels',
              'cabImplications',
              'confidenceLabel',
              'missingInputs',
            ],
          },
        },
      });

      const parsed = JSON.parse(interaction.output_text || '{}');
      const allowedBias = [
        'Strong Bullish',
        'Bullish',
        'Neutral / Ranging',
        'Bearish',
        'Strong Bearish',
        'Uncertain',
      ];
      const report = {
        id: `BIAS-${inst.brokerSymbol}-${Date.now().toString().slice(-5)}`,
        environment: state.account.environment,
        instrumentId: inst.id,
        symbol: inst.requestedLabel,
        createdAt: new Date().toISOString(),
        sessionWindow,
        bias: allowedBias.includes(parsed.bias) ? parsed.bias : 'Uncertain',
        evidence: parsed.evidence || 'Based on latest H1 OHLCV feed.',
        primaryScenario: parsed.primaryScenario || '',
        alternativeScenario: parsed.alternativeScenario || '',
        invalidation: parsed.invalidation || '',
        keyLevels: Array.isArray(parsed.keyLevels) ? parsed.keyLevels : [],
        cabImplications: parsed.cabImplications || '',
        confidenceLabel: parsed.confidenceLabel || 'Evidence-limited (Demo Feed)',
        dataFreshness: `Fresh (${inst.volumeBasis})`,
        missingInputs: parsed.missingInputs || 'External economic calendar feed not yet connected.',
        sourceModel: 'gemini-4-hydrogen',
      };

      state.biasReports.unshift(report);
      appendAudit(
        state,
        'SYSTEM',
        'DAILY_BIAS_GENERATED',
        `Generated ${report.bias} narrative for ${inst.requestedLabel} (${sessionWindow}).`
      );
      saveState(state);
      res.json({ report, biasReports: state.biasReports, auditLogs: state.auditLogs });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to generate daily bias report.';
      res.status(500).json({ error: message });
    }
  });

  // Gemini AI: Learning Centre Source Ingestion & Concept Extraction (PRD §15)
  app.post('/api/learning/ingest', async (req, res) => {
    try {
      const state = loadState();
      const { sourceType, title, authorOrCreator, sourceUrlOrRef, content } = req.body ?? {};
      if (!title || !content || String(content).trim().length < 20) {
        return res.status(400).json({
          error: 'Please provide a source title and at least 20 characters of owner-supplied notes/excerpt.',
        });
      }

      const ai = getGeminiClient();
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        store: false,
        system_instruction:
          'You are the CABNEXA Learning Intelligence Extractor. Process owner-supplied trading notes, excerpts, or transcripts. Strictly preserve provenance, never claim to have read an entire book or watched a video if only notes/excerpts were supplied, and tag extracted rule candidates conservatively as Provisional or Unresolved (never auto-verify live rules).',
        input: JSON.stringify({
          sourceType: sourceType || 'Owner Notes',
          title,
          authorOrCreator: authorOrCreator || 'Owner Supplied',
          sourceUrlOrRef: sourceUrlOrRef || 'Local Owner Input',
          excerptText: String(content).slice(0, 12000),
        }),
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              summary: { type: 'string' },
              concepts: { type: 'array', items: { type: 'string' } },
              ruleCandidates: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    claim: { type: 'string' },
                    tag: { type: 'string' },
                  },
                  required: ['claim', 'tag'],
                },
              },
              accessDisclosure: { type: 'string' },
            },
            required: ['summary', 'concepts', 'ruleCandidates', 'accessDisclosure'],
          },
        },
      });

      const parsed = JSON.parse(interaction.output_text || '{}');
      const item = {
        id: `KNW-${Date.now().toString().slice(-5)}`,
        sourceType: sourceType || 'Owner Notes',
        title: String(title).trim(),
        authorOrCreator: String(authorOrCreator || 'Owner Supplied').trim(),
        sourceUrlOrRef: String(sourceUrlOrRef || 'Owner Input').trim(),
        ingestedAt: new Date().toISOString(),
        accessDisclosure:
          parsed.accessDisclosure || 'Processed strictly from owner-supplied text/excerpt.',
        summary: parsed.summary || '',
        concepts: Array.isArray(parsed.concepts) ? parsed.concepts : [],
        ruleCandidates: Array.isArray(parsed.ruleCandidates)
          ? parsed.ruleCandidates.map((rc: { claim?: string; tag?: string }) => ({
              claim: rc.claim || '',
              tag: (['Verified', 'Provisional', 'Disputed', 'Unresolved'].includes(rc.tag || '')
                ? rc.tag
                : 'Provisional') as 'Verified' | 'Provisional' | 'Disputed' | 'Unresolved',
            }))
          : [],
        provenanceNote: 'Extracted via Learning Intelligence; requires backtest & owner approval before rule promotion.',
      };

      state.knowledgeLibrary.unshift(item);
      appendAudit(
        state,
        'STRATEGY',
        'LEARNING_SOURCE_INGESTED',
        `Ingested "${item.title}" (${item.sourceType}) with ${item.ruleCandidates.length} rule candidates.`
      );
      saveState(state);
      res.json({ item, knowledgeLibrary: state.knowledgeLibrary, auditLogs: state.auditLogs });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to ingest learning source.';
      res.status(500).json({ error: message });
    }
  });

  // Vite integration in development vs static serving in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Attach HTTP server and WebSocket market stream on the same port (3000)
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws/market' });

  interface SubscribedClient {
    ws: WebSocket;
    instrumentId: string | null;
  }
  const clients = new Set<SubscribedClient>();

  const sendWs = (ws: WebSocket, msg: MarketWsServerMessage) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  wss.on('connection', (ws) => {
    const client: SubscribedClient = { ws, instrumentId: null };
    clients.add(client);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg?.type === 'ping') {
          sendWs(ws, { type: 'pong', serverTimeMs: Date.now() });
          return;
        }
        if (msg?.type === 'subscribe' && typeof msg.instrumentId === 'string') {
          const state = loadState();
          const inst = state.instruments.find((i) => i.id === msg.instrumentId);
          if (!inst) {
            sendWs(ws, { type: 'error', error: 'Instrument not found for subscription.' });
            return;
          }
          if (inst.status !== 'Active' || !isChecklistComplete(inst)) {
            client.instrumentId = null;
            sendWs(ws, {
              type: 'feed:status',
              status: 'DISCONNECTED',
              reason: 'Instrument is pending validation or disabled.',
              serverTimeMs: Date.now(),
            });
            return;
          }
          // Replace any previous subscription on this socket (prevents duplicate subscriptions)
          client.instrumentId = inst.id;
          const telemetry = marketFeedHub.getTelemetry(inst);
          const mapping = SOURCE_SYMBOL_MAP[inst.requestedLabel];
          sendWs(ws, {
            type: 'subscribed',
            instrumentId: inst.id,
            brokerSymbol: inst.brokerSymbol,
            sourceSymbol: mapping?.sourceSymbol ?? 'UNMAPPED',
            actualSource: telemetry.actualSource,
            exnessBridgeConnected: telemetry.exnessBridgeConnected,
            serverTimeMs: Date.now(),
            status: telemetry.feedStatus,
            lastSeq: marketFeedHub.getLastSeq(inst.id),
            lastTickReceivedAtMs: telemetry.lastTickReceivedAtMs,
            ticksLast60s: telemetry.ticksLast60s,
          });
        }
      } catch {
        sendWs(ws, { type: 'error', error: 'Malformed WebSocket message.' });
      }
    });

    ws.on('close', () => {
      clients.delete(client);
    });
  });

  marketFeedHub.on(
    'tick',
    ({ tick, ticksLast60s }: { tick: MarketTick; ticksLast60s: number }) => {
      const payload = JSON.stringify({
        type: 'tick',
        tick,
        ticksLast60s,
      } satisfies MarketWsServerMessage);
      for (const c of clients) {
        if (c.instrumentId === tick.instrumentId && c.ws.readyState === WebSocket.OPEN) {
          c.ws.send(payload);
        }
      }
    }
  );

  marketFeedHub.on(
    'feedStatus',
    (evt: {
      instrumentId: string;
      status: FeedStatus;
      reason: string;
      serverTimeMs: number;
      lastTickReceivedAtMs: number | null;
      ticksLast60s: number;
    }) => {
      const payload = JSON.stringify({
        type: 'feed:status',
        instrumentId: evt.instrumentId,
        status: evt.status,
        reason: evt.reason,
        serverTimeMs: evt.serverTimeMs,
        lastTickReceivedAtMs: evt.lastTickReceivedAtMs,
        ticksLast60s: evt.ticksLast60s,
      } satisfies MarketWsServerMessage);
      for (const c of clients) {
        if (c.instrumentId === evt.instrumentId && c.ws.readyState === WebSocket.OPEN) {
          c.ws.send(payload);
        }
      }
    }
  );

  marketFeedHub.on(
    'gatewayStatus',
    ({ connected, serverTimeMs }: { connected: boolean; serverTimeMs: number }) => {
      const payload = JSON.stringify({
        type: 'feed:status',
        status: connected ? 'DELAYED' : 'DISCONNECTED',
        reason: connected
          ? 'Demo gateway re-enabled; awaiting fresh tick receipt.'
          : 'Demo broker gateway disconnected.',
        serverTimeMs,
      } satisfies MarketWsServerMessage);
      for (const c of clients) {
        if (c.ws.readyState === WebSocket.OPEN) {
          c.ws.send(payload);
        }
      }
    }
  );

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`CABNEXA server (HTTP + WS /ws/market) listening on http://localhost:${PORT}`);
  });
}

startServer();
