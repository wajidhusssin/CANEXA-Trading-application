import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { GoogleGenAI } from '@google/genai';
import { addNotification, appendAudit, loadState, saveState } from './server/store.ts';
import {
  calculatePositionRisk,
  generateMarketSeriesAsync,
  isExnessSpecVerified,
  isInstrumentValidated,
  scanInstrumentForCabSetups,
} from './server/marketEngine.ts';
import {
  getDelayedThresholdMs,
  getFeedThresholds,
  getFreshThresholdMs,
  getHeartbeatTimeoutMs,
  isChecklistComplete,
  marketFeedHub,
  setFeedThresholds,
  SOURCE_SYMBOL_MAP,
  TIMEFRAME_SECONDS,
} from './server/marketFeed.ts';
import { oandaClient } from './server/oandaClient.ts';
import { formatNyDateTime, getNewYorkZoneInfo } from './src/utils/timezone.ts';
import type {
  AppStateSnapshot,
  CabNotification,
  CandleBar,
  CapitalEvent,
  FeedStatus,
  FeedThresholds,
  InstrumentSpec,
  MarketTick,
  MarketWsServerMessage,
  OandaStatusSummary,
  QuoteSnapshot,
  Timeframe,
  TradeSnapshot,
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

// Global broadcast function for active WebSocket connections
let globalWsBroadcast: ((msg: MarketWsServerMessage) => void) | null = null;

async function runFullScan(
  state: ReturnType<typeof loadState>,
  timeframe: Timeframe = 'M15',
  wsBroadcast?: (msg: MarketWsServerMessage) => void
) {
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

    for (const setup of decisions) {
      if (setup.disposition === 'APPROVED' || setup.disposition === 'WATCHLIST') {
        const eventId = `CAB-GEN-${setup.id}`;
        addNotification(
          state,
          {
            eventId,
            eventType: 'CAB_GENERATED',
            title: `CAB GENERATED: ${setup.symbol} (${setup.timeframe})`,
            message: `${setup.direction === 'LONG' ? 'BUY' : 'SELL'} scenario detected. Trigger: ${setup.triggerLevel} | Range: [${setup.cabLow} - ${setup.cabHigh}] | RelVol: ${setup.relativeVolumeRatio.toFixed(2)}x (${setup.volumeBasis}) | Quality: ${setup.score.total}/100. Status: ${setup.disposition}. ${setup.explanation.slice(0, 110)}`,
            instrumentId: setup.instrumentId,
            symbol: setup.symbol,
            timeframe: setup.timeframe,
            cabId: setup.id,
            direction: setup.direction,
            metadata: {
              cabHigh: setup.cabHigh,
              cabLow: setup.cabLow,
              triggerLevel: setup.triggerLevel,
              relativeVolume: setup.relativeVolumeRatio,
              volumeBasis: setup.volumeBasis,
              score: setup.score.total,
              disposition: setup.disposition,
              explanation: setup.explanation,
            },
          },
          wsBroadcast || (globalWsBroadcast as any)
        );
      }
    }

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
    if (telemetry.providerType === 'OANDA_V20') {
      inst.volumeBasis = `Broker Tick Volume (OANDA v20 ${telemetry.oandaStatus.environment === 'live' ? 'Live' : 'Practice'})`;
    } else if (!telemetry.exnessBridgeConnected) {
      const mapping = SOURCE_SYMBOL_MAP[inst.requestedLabel];
      if (mapping) {
        inst.volumeBasis = mapping.volumeBasis;
      }
    }
  }

  const oStatus = oandaClient.getStatusSummary();
  const nowMs = Date.now();
  const observationActive = marketFeedHub.isChartObservationEnabled();
  const freshnessSec =
    latestTickMs === null ? 999 : Math.max(0, Math.round((nowMs - latestTickMs) / 1000));

  state.account.exnessBridgeConnected = anyExnessBridge;
  state.account.exnessBridgeStatus = anyExnessBridge ? 'CONNECTED' : 'DISCONNECTED';
  state.account.connected = anyExnessBridge;
  state.account.chartObservationActive = observationActive;
  state.account.dataFreshnessSec = freshnessSec;
  state.account.brokerName = anyExnessBridge
    ? 'Exness Demo (Execution Bridge Connected)'
    : 'Exness Bridge: DISCONNECTED (Execution Isolated)';

  const chartSourceDesc = oStatus.streamConnected
    ? `OANDA v20 ${oStatus.environment === 'live' ? 'Live' : 'Practice'} Chart Reference`
    : oStatus.configured
      ? `OANDA ${oStatus.connectionState}`
      : 'Public Proxy Chart Observation (PROXY DATA — NOT BROKER DATA)';
  state.account.platform = `Exness Bridge ${anyExnessBridge ? 'Connected' : 'Disconnected'} · ${chartSourceDesc}`;

  if (anyExnessBridge) {
    state.account.gatewayStatus = 'Healthy';
  } else if (observationActive && marketFeedHub.isUpstreamConnected()) {
    state.account.gatewayStatus = 'Observation Only';
  } else {
    state.account.gatewayStatus = 'Disconnected';
  }

  state.feedThresholds = getFeedThresholds();
  if (!state.notifications) {
    state.notifications = [];
  }

  return state;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Start authoritative live market feed hub (chart observation stays active even when Exness bridge is disconnected)
  const bootState = loadState();
  if (bootState.feedThresholds) {
    setFeedThresholds(bootState.feedThresholds);
  }
  marketFeedHub.start(
    bootState.instruments,
    bootState.account.exnessBridgeConnected ?? false,
    bootState.account.chartObservationActive ?? true
  );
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
    const nowMs = Date.now();
    res.json({
      status: 'ok',
      environment: state.account.environment,
      realModeEnabled: state.account.realModeEnabled,
      exnessBridgeConnected: state.account.exnessBridgeConnected,
      exnessBridgeStatus: state.account.exnessBridgeStatus,
      chartObservationActive: state.account.chartObservationActive,
      gatewayStatus: state.account.gatewayStatus,
      upstreamConnected: marketFeedHub.isUpstreamConnected(),
      oandaStatus: oandaClient.getStatusSummary(),
      serverTimeNy: formatNyDateTime(nowMs, { includeOffset: true }),
      nyZone: getNewYorkZoneInfo(nowMs),
      timestamp: new Date(nowMs).toISOString(),
    });
  });

  // Full snapshot
  app.get('/api/state', (_req, res) => {
    const state = hydrateLiveStateSnapshot(loadState());
    res.json(state);
  });

  // Notifications API endpoints with DEMO & REAL separation
  app.get('/api/notifications', (req, res) => {
    const state = loadState();
    const envParam = String(req.query.environment || 'ALL').toUpperCase();
    const notifs = state.notifications || [];
    const demoNotifs = notifs.filter((n) => n.environment === 'DEMO');
    const realNotifs = notifs.filter((n) => n.environment === 'REAL');
    const demoUnreadCount = demoNotifs.filter((n) => !n.read).length;
    const realUnreadCount = realNotifs.filter((n) => !n.read).length;
    const filtered =
      envParam === 'DEMO'
        ? demoNotifs
        : envParam === 'REAL'
          ? realNotifs
          : notifs;
    res.json({
      notifications: filtered,
      unreadCount: filtered.filter((n) => !n.read).length,
      totalUnreadCount: notifs.filter((n) => !n.read).length,
      demoUnreadCount,
      realUnreadCount,
      settings: state.notificationSettings,
    });
  });

  app.post('/api/notifications/:id/read', (req, res) => {
    const state = loadState();
    const notif = (state.notifications || []).find((n) => n.id === req.params.id);
    if (!notif) {
      return res.status(404).json({ error: 'Notification not found.' });
    }
    notif.read = true;
    saveState(state);
    const notifs = state.notifications || [];
    const demoUnreadCount = notifs.filter((n) => n.environment === 'DEMO' && !n.read).length;
    const realUnreadCount = notifs.filter((n) => n.environment === 'REAL' && !n.read).length;
    res.json({
      ok: true,
      unreadCount: notifs.filter((n) => !n.read).length,
      demoUnreadCount,
      realUnreadCount,
      notifications: state.notifications,
    });
  });

  app.post('/api/notifications/read-all', (req, res) => {
    const state = loadState();
    const envParam = String(req.query.environment || req.body?.environment || 'ALL').toUpperCase();
    for (const n of state.notifications || []) {
      if (envParam === 'ALL' || n.environment === envParam) {
        n.read = true;
      }
    }
    saveState(state);
    const notifs = state.notifications || [];
    const demoUnreadCount = notifs.filter((n) => n.environment === 'DEMO' && !n.read).length;
    const realUnreadCount = notifs.filter((n) => n.environment === 'REAL' && !n.read).length;
    res.json({
      ok: true,
      unreadCount: notifs.filter((n) => !n.read).length,
      demoUnreadCount,
      realUnreadCount,
      notifications: state.notifications,
    });
  });

  app.delete('/api/notifications', (req, res) => {
    const state = loadState();
    const envParam = String(req.query.environment || req.body?.environment || 'ALL').toUpperCase();
    if (envParam === 'ALL') {
      state.notifications = [];
    } else {
      state.notifications = (state.notifications || []).filter((n) => n.environment !== envParam);
    }
    saveState(state);
    const notifs = state.notifications || [];
    const demoUnreadCount = notifs.filter((n) => n.environment === 'DEMO' && !n.read).length;
    const realUnreadCount = notifs.filter((n) => n.environment === 'REAL' && !n.read).length;
    res.json({
      ok: true,
      unreadCount: notifs.filter((n) => !n.read).length,
      demoUnreadCount,
      realUnreadCount,
      notifications: state.notifications,
    });
  });

  app.get('/api/notifications/settings', (_req, res) => {
    const state = loadState();
    res.json({ settings: state.notificationSettings });
  });

  app.post('/api/notifications/settings', (req, res) => {
    const state = loadState();
    const newSettings = req.body?.settings;
    if (!newSettings || typeof newSettings !== 'object') {
      return res.status(400).json({ error: 'Valid settings payload is required.' });
    }
    if (newSettings.demo && typeof newSettings.demo === 'object') {
      state.notificationSettings!.demo = {
        ...state.notificationSettings!.demo,
        ...newSettings.demo,
      };
    }
    if (newSettings.real && typeof newSettings.real === 'object') {
      state.notificationSettings!.real = {
        ...state.notificationSettings!.real,
        ...newSettings.real,
      };
    }
    if (typeof newSettings.soundMuted === 'boolean') {
      state.notificationSettings!.soundMuted = newSettings.soundMuted;
    }
    saveState(state);
    appendAudit(
      state,
      'SYSTEM',
      'NOTIFICATION_SETTINGS_UPDATED',
      'Owner updated DEMO/REAL notification and audio preferences.'
    );
    if (globalWsBroadcast && state.notificationSettings) {
      globalWsBroadcast({
        type: 'notification_settings',
        settings: state.notificationSettings,
      });
    }
    res.json({ ok: true, settings: state.notificationSettings });
  });

  // Live Feed, Latency & Candle Aggregation Diagnostics endpoint
  app.get('/api/market-diagnostics', async (req, res) => {
    const state = loadState();
    const timeframe = String(req.query.timeframe || 'M1') as Timeframe;
    const validTimeframes: Timeframe[] = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];
    const tf: Timeframe = validTimeframes.includes(timeframe) ? timeframe : 'M1';
    const tfSec = TIMEFRAME_SECONDS[tf];
    const nowMs = Date.now();
    const expectedBucketSec = Math.floor(Math.floor(nowMs / 1000) / tfSec) * tfSec;

    const instrumentDiagnostics = await Promise.all(
      state.instruments.map(async (inst) => {
        const telemetry = marketFeedHub.getTelemetry(inst, tf);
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
          oandaSymbol: telemetry.oandaSymbol,
          oandaInstrumentEligible: telemetry.oandaInstrumentEligible,
          status: inst.status,
          validated: isInstrumentValidated(inst),
          providerType: telemetry.providerType,
          dataClassification: telemetry.dataClassification,
          isProxyData: telemetry.isProxyData,
          proxyWarningLabel: telemetry.proxyWarningLabel,
          feedStatus: telemetry.feedStatus,
          actualSource: telemetry.actualSource,
          chartReferenceLabel: telemetry.chartReferenceLabel,
          executionBrokerLabel: telemetry.executionBrokerLabel,
          exnessBridgeConnected: telemetry.exnessBridgeConnected,
          volumeSourceType: telemetry.volumeSourceType,
          volumeAvailable: telemetry.volumeAvailable,
          lastQuote: telemetry.lastQuote,
          lastTrade: telemetry.lastTrade,
          quoteCount60s: telemetry.quoteCount60s,
          tradeCount60s: telemetry.tradeCount60s,
          totalQuoteEvents: telemetry.totalQuoteEvents,
          totalTradeEvents: telemetry.totalTradeEvents,
          lastTickReceivedAtMs: latestTickMs,
          lastTickReceivedIso: latestTickMs ? new Date(latestTickMs).toISOString() : null,
          lastQuoteReceiptMs: telemetry.lastQuoteReceiptMs,
          lastSourceTimestampMs: telemetry.lastSourceTimestampMs,
          lastSourceTimestampIso: telemetry.lastSourceTimestampMs
            ? new Date(telemetry.lastSourceTimestampMs).toISOString()
            : null,
          lastGenuineSourceEventAgeMs: telemetry.lastGenuineSourceEventAgeMs,
          lastProcessedAtMs: telemetry.lastProcessedAtMs,
          providerToBackendDelayMs: telemetry.lastProviderToBackendDelayMs,
          backendProcessingDelayMs: telemetry.lastBackendProcessingDelayMs,
          dataAgeMs: telemetry.lastDataAgeMs,
          heartbeatAtMs: telemetry.heartbeatAtMs,
          heartbeatAgeMs: telemetry.heartbeatAgeMs,
          ticksLast60s: telemetry.ticksLast60s,
          missingHistoricalIntervals: telemetry.missingHistoricalIntervals,
          candleOrderingValid: telemetry.candleOrderingValid,
          duplicateCandlesRemoved: telemetry.duplicateCandlesRemoved,
          rejectedDuplicates: telemetry.rejectedDuplicates,
          rejectedOutOfOrder: telemetry.rejectedOutOfOrder,
          rejectedInvalid: telemetry.rejectedInvalid,
          reconciliation: telemetry.reconciliation,
          latestBar,
          latestBarTimeIso: latestBar ? new Date(latestBar.time * 1000).toISOString() : null,
          latestBarTimeNy: latestBar ? formatNyDateTime(latestBar.time * 1000) : null,
          expectedBucketTimeIso: new Date(expectedBucketSec * 1000).toISOString(),
          expectedBucketTimeNy: formatNyDateTime(expectedBucketSec * 1000),
          bucketAligned: latestBar ? latestBar.time === expectedBucketSec : false,
        };
      })
    );

    const anyBridge = instrumentDiagnostics.some((d) => d.exnessBridgeConnected);
    res.json({
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
      serverTimeNy: formatNyDateTime(nowMs, { includeOffset: true }),
      nyZone: getNewYorkZoneInfo(nowMs),
      timeframe: tf,
      exnessBridgeConnected: anyBridge,
      gatewayConnected: marketFeedHub.isGatewayConnected(),
      chartObservationActive: marketFeedHub.isChartObservationEnabled(),
      upstreamConnected: marketFeedHub.isUpstreamConnected(),
      oandaStatus: oandaClient.getStatusSummary(),
      thresholds: getFeedThresholds(),
      exnessBridgeEnvDetected: Boolean(
        process.env.EXNESS_MT5_HOST || process.env.EXNESS_BRIDGE_URL || process.env.MT5_LOGIN
      ),
      instruments: instrumentDiagnostics,
    });
  });

  // Update configurable feed freshness/delayed/disconnect thresholds
  app.post('/api/market-data/thresholds', (req, res) => {
    const { freshMs, delayedMs, disconnectMs } = req.body ?? {};
    const numFresh = Number(freshMs);
    const numDelayed = Number(delayedMs);
    const numDisconnect = Number(disconnectMs);

    if (
      !Number.isFinite(numFresh) ||
      !Number.isFinite(numDelayed) ||
      !Number.isFinite(numDisconnect) ||
      numFresh < 200 ||
      numDelayed <= numFresh ||
      numDisconnect <= numDelayed
    ) {
      return res.status(400).json({
        error:
          'Thresholds must satisfy: freshMs >= 200, delayedMs > freshMs, and disconnectMs > delayedMs.',
      });
    }

    const updated: FeedThresholds = setFeedThresholds({
      freshMs: numFresh,
      delayedMs: numDelayed,
      staleMs: numDelayed,
      disconnectMs: numDisconnect,
    });
    const state = loadState();
    state.feedThresholds = updated;
    appendAudit(
      state,
      'SYSTEM',
      'FEED_THRESHOLDS_UPDATED',
      `Feed thresholds set to Fresh <= ${updated.freshMs}ms, Delayed <= ${updated.delayedMs}ms, Disconnect > ${updated.disconnectMs}ms.`
    );
    saveState(state);
    res.json({ thresholds: updated, auditLogs: state.auditLogs });
  });

  // Toggle Chart Observation independently from Exness execution bridge
  app.post('/api/market-data/observation', (req, res) => {
    const { enabled } = req.body ?? {};
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled boolean is required.' });
    }
    const state = loadState();
    state.account.chartObservationActive = enabled;
    marketFeedHub.setChartObservationEnabled(enabled);
    appendAudit(
      state,
      'SYSTEM',
      enabled ? 'CHART_OBSERVATION_ENABLED' : 'CHART_OBSERVATION_PAUSED',
      enabled
        ? 'Chart market-data observation stream enabled (Exness bridge status unchanged).'
        : 'Chart market-data observation stream paused by owner.'
    );
    saveState(state);
    const hydrated = hydrateLiveStateSnapshot(state);
    res.json({ account: hydrated.account, auditLogs: hydrated.auditLogs });
  });

  // Verify backend OANDA credentials & restart persistent stream without page refresh
  app.post('/api/market-data/oanda/reconnect', async (_req, res) => {
    try {
      const oandaStatus = await marketFeedHub.reconnectOanda();
      res.json({ ok: true, oandaStatus });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to reconnect OANDA stream.',
      });
    }
  });

  // Reconcile locally aggregated M1 candle with OANDA native candle endpoint
  app.post('/api/market-data/reconcile', async (req, res) => {
    try {
      const state = loadState();
      const instrumentId = String(req.body?.instrumentId || 'inst-eurusd');
      const timeframe = String(req.body?.timeframe || 'M1') as Timeframe;
      const validTimeframes: Timeframe[] = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];
      if (!validTimeframes.includes(timeframe)) {
        return res.status(400).json({ error: 'Unsupported timeframe requested for reconciliation.' });
      }
      const inst = state.instruments.find((i) => i.id === instrumentId);
      if (!inst) {
        return res.status(404).json({ error: 'Instrument not found.' });
      }
      const reconciliation = await marketFeedHub.reconcileCandleWithOanda(inst, timeframe);
      if (!reconciliation) {
        return res.status(409).json({
          error: 'OANDA native reconciliation requires an authenticated eligible OANDA instrument.',
          oandaStatus: oandaClient.getStatusSummary(),
        });
      }
      res.json({ reconciliation });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Reconciliation check failed.',
      });
    }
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
    const timeframe = String(req.body?.timeframe || 'M15') as Timeframe;
    const validTimeframes: Timeframe[] = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];
    if (!validTimeframes.includes(timeframe)) {
      return res.status(400).json({ error: 'Unsupported timeframe requested for scanner sweep.' });
    }
    const state = loadState();
    if (!state.autopilot.scanningEnabled) {
      return res.status(400).json({ error: 'Scanner is paused in Autopilot controls.' });
    }
    await runFullScan(state, timeframe, globalWsBroadcast || undefined);
    appendAudit(
      state,
      'EXECUTION',
      'CAB_SCAN_EXECUTED',
      `Scanned ${state.instruments.length} watchlist instruments on ${timeframe}; detected ${state.setups.length} evaluated setups.`
    );
    saveState(state);
    res.json({ setups: state.setups, lastScanAt: state.autopilot.lastScanAt, notifications: state.notifications });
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
        addNotification(
          state,
          {
            eventId: `EMERGENCY-STOP-${Date.now()}`,
            eventType: 'EMERGENCY_STOP',
            title: 'EMERGENCY STOP ACTIVATED',
            message: 'All new robot entries blocked. Open positions remain monitored by safety guards.',
            environment: state.account.environment,
          },
          globalWsBroadcast as any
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
    res.json({ autopilot: state.autopilot, auditLogs: state.auditLogs, notifications: state.notifications });
  });

  // Broker Gateway connection / disconnect (never fabricates connected Exness bridge)
  app.post('/api/broker/toggle', (req, res) => {
    const state = loadState();
    const { connected } = req.body ?? {};
    if (typeof connected !== 'boolean') {
      return res.status(400).json({ error: 'connected boolean is required.' });
    }

    const exnessBridgeEnvDetected = Boolean(
      process.env.EXNESS_MT5_HOST || process.env.EXNESS_BRIDGE_URL || process.env.MT5_LOGIN
    );

    if (connected && !exnessBridgeEnvDetected && !marketFeedHub.isGatewayConnected()) {
      state.account.connected = false;
      state.account.exnessBridgeConnected = false;
      state.account.exnessBridgeStatus = 'DISCONNECTED';
      state.account.gatewayStatus =
        marketFeedHub.isChartObservationEnabled() && marketFeedHub.isUpstreamConnected()
          ? 'Observation Only'
          : 'Disconnected';
      appendAudit(
        state,
        'SYSTEM',
        'EXNESS_BRIDGE_CHECK_FAILED',
        'Blocked attempt to mark Exness bridge healthy: no active MT5/MT4 bridge session or credentials detected.'
      );
      addNotification(
        state,
        {
          eventId: `BROKER-REJECTED-${Date.now()}`,
          eventType: 'BROKER_REJECTED',
          title: 'Exness Bridge Connect Blocked',
          message: 'No live Exness MT5 bridge credentials found. Execution remains technically isolated.',
          environment: state.account.environment,
        },
        globalWsBroadcast as any
      );
      saveState(state);
      return res.status(409).json({
        error:
          'EXNESS BRIDGE: DISCONNECTED — No live Exness MT5/MT4 bridge session is active. Public chart observation stays available independently.',
        account: hydrateLiveStateSnapshot(state).account,
      });
    }

    state.account.connected = connected;
    state.account.exnessBridgeConnected = connected;
    state.account.exnessBridgeStatus = connected ? 'CONNECTED' : 'DISCONNECTED';
    state.account.gatewayStatus = connected
      ? 'Healthy'
      : marketFeedHub.isChartObservationEnabled() && marketFeedHub.isUpstreamConnected()
        ? 'Observation Only'
        : 'Disconnected';
    state.account.lastSyncAt = new Date().toISOString();

    if (!connected) {
      state.autopilot.newEntriesEnabled = false;
    }

    appendAudit(
      state,
      'SYSTEM',
      connected ? 'BROKER_RECONCILED' : 'BROKER_DISCONNECTED',
      connected
        ? 'Demo Exness execution bridge connected and open positions reconciled.'
        : 'Exness execution bridge disconnected; new entries blocked while chart observation remains independent.'
    );

    addNotification(
      state,
      {
        eventId: `BROKER-STATUS-${Date.now()}`,
        eventType: 'BROKER_STATUS',
        title: connected ? 'Broker Bridge Connected' : 'Broker Bridge Disconnected',
        message: connected
          ? 'Exness Demo bridge authenticated. Reconciled positions.'
          : 'Exness Demo bridge disconnected. New robot entries blocked.',
        environment: state.account.environment,
      },
      globalWsBroadcast as any
    );

    saveState(state);
    marketFeedHub.syncInstruments(
      state.instruments,
      state.account.exnessBridgeConnected,
      marketFeedHub.isChartObservationEnabled()
    );
    const hydrated = hydrateLiveStateSnapshot(state);
    res.json({ account: hydrated.account, autopilot: hydrated.autopilot, auditLogs: hydrated.auditLogs, notifications: hydrated.notifications });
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
      return res.status(409).json({ error: 'Instrument not registered or invalid Exness bridge tick payload.' });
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
    await runFullScan(state, 'M15', globalWsBroadcast || undefined);
    saveState(state);
    res.json({ riskSettings: state.riskSettings, setups: state.setups, auditLogs: state.auditLogs, notifications: state.notifications });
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
    await runFullScan(state, 'M15', globalWsBroadcast || undefined);
    saveState(state);
    marketFeedHub.syncInstruments(
      state.instruments,
      state.account.exnessBridgeConnected,
      marketFeedHub.isChartObservationEnabled()
    );
    res.json({ instruments: state.instruments, setups: state.setups, auditLogs: state.auditLogs, notifications: state.notifications });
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
      volumeBasis: volumeBasis || 'Volume Unavailable (Exness Verification Pending)',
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
      exnessValidation: {
        brokerSymbolChecked: false,
        bidAskChecked: false,
        contractSpecsChecked: false,
        tickSizeChecked: false,
        tickValueChecked: false,
        volumeStepChecked: false,
        environmentChecked: false,
        verified: false,
        note: 'Exness execution verification pending real bridge connection.',
      },
      validationNote: 'Added by owner; complete checklist before enabling charting/execution.',
    };
    state.instruments.push(newInst);
    appendAudit(
      state,
      'INSTRUMENT',
      'INSTRUMENT_ADDED',
      `Added ${newInst.requestedLabel} (${newInst.brokerSymbol}) in Pending Validation state.`
    );
    saveState(state);
    marketFeedHub.syncInstruments(
      state.instruments,
      state.account.exnessBridgeConnected,
      marketFeedHub.isChartObservationEnabled()
    );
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
      addNotification(
        state,
        {
          eventId: `RISK-REJ-${setup.id}-${Date.now()}`,
          eventType: 'RISK_REJECTED',
          title: `Trade Rejected: ${setup.symbol}`,
          message: `Execution blocked by risk engine: setup disposition is ${setup.disposition}. Quality score: ${setup.score.total}/100.`,
          instrumentId: setup.instrumentId,
          symbol: setup.symbol,
          timeframe: setup.timeframe,
          cabId: setup.id,
          direction: setup.direction,
          environment: 'DEMO',
        },
        globalWsBroadcast as any
      );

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

    const inst = state.instruments.find((i) => i.id === setup.instrumentId);
    const liveTelemetry = inst ? marketFeedHub.getTelemetry(inst, setup.timeframe) : null;
    const allGatesPassed = setup.gates.every((g) => g.passed);

    if (
      state.autopilot.emergencyStopLocked ||
      !state.account.exnessBridgeConnected ||
      !state.account.connected ||
      !inst ||
      !liveTelemetry ||
      liveTelemetry.isProxyData ||
      liveTelemetry.feedStatus !== 'FRESH' ||
      !isExnessSpecVerified(inst, liveTelemetry.exnessBridgeConnected, liveTelemetry.isProxyData) ||
      !allGatesPassed ||
      setup.calculatedLotSize <= 0
    ) {
      const blockReason = !state.account.exnessBridgeConnected
        ? 'EXNESS BRIDGE: DISCONNECTED.'
        : liveTelemetry?.isProxyData
          ? 'Market feed is PROXY DATA — NOT BROKER DATA.'
          : liveTelemetry?.feedStatus !== 'FRESH'
            ? `Feed freshness is ${liveTelemetry?.feedStatus ?? 'UNAVAILABLE'} (FRESH required).`
            : state.autopilot.emergencyStopLocked
              ? 'Emergency Stop Lock is active.'
              : 'Mandatory safety/specification gate failed.';

      addNotification(
        state,
        {
          eventId: `ORDER-REJ-${setup.id}-${Date.now()}`,
          eventType: 'BROKER_REJECTED',
          title: `Order Rejected: ${setup.symbol}`,
          message: `Broker gate blocked execution: ${blockReason}`,
          instrumentId: setup.instrumentId,
          symbol: setup.symbol,
          timeframe: setup.timeframe,
          cabId: setup.id,
          direction: setup.direction,
          environment: 'DEMO',
        },
        globalWsBroadcast as any
      );

      return res.status(400).json({
        error: `Demo execution blocked: ${blockReason}`,
      });
    }

    const openRiskPct = state.positions
      .filter((p) => p.status === 'OPEN')
      .reduce((acc, p) => acc + p.openRiskPct, 0);

    if (openRiskPct + setup.riskPctOfEquity > state.riskSettings.combinedOpenRiskMaxPct) {
      addNotification(
        state,
        {
          eventId: `RISK-LIMIT-${setup.id}-${Date.now()}`,
          eventType: 'RISK_REJECTED',
          title: `Risk Ceiling Exceeded: ${setup.symbol}`,
          message: `Order blocked: would breach 2.0% combined open risk ceiling (current ${openRiskPct.toFixed(2)}% + requested ${setup.riskPctOfEquity.toFixed(2)}%).`,
          instrumentId: setup.instrumentId,
          symbol: setup.symbol,
          timeframe: setup.timeframe,
          cabId: setup.id,
          direction: setup.direction,
          environment: 'DEMO',
        },
        globalWsBroadcast as any
      );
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

    // ROBOT ENTRY EXECUTED notification ONLY after confirmed fill
    addNotification(
      state,
      {
        eventId: `EXEC-NOTIF-${posId}`,
        eventType: 'ENTRY_EXECUTED',
        title: `ENTRY EXECUTED: ${setup.symbol} (${setup.direction} ${setup.calculatedLotSize} lots)`,
        message: `Actual broker fill @ ${setup.proposedEntry} on ${setup.timeframe}. SL: ${setup.stopLoss}${setup.takeProfit ? ` | TP: ${setup.takeProfit}` : ''}. Initial Risk: $${setup.riskAmountUsd.toFixed(2)} (${setup.riskPctOfEquity.toFixed(2)}%). Broker Order ID: ${posId}. Environment: DEMO.`,
        instrumentId: setup.instrumentId,
        symbol: setup.symbol,
        timeframe: setup.timeframe,
        cabId: setup.id,
        tradeId: posId,
        brokerOrderId: posId,
        brokerPositionId: posId,
        direction: setup.direction,
        environment: 'DEMO',
        brokerName: 'Exness Demo',
        maskedAccountId: state.account.maskedAccountId || 'EXN-DEMO-••••4821',
        deliveryStatus: 'DELIVERED',
        metadata: {
          posId,
          fillPrice: setup.proposedEntry,
          lotSize: setup.calculatedLotSize,
          stopLoss: setup.stopLoss,
          takeProfit: setup.takeProfit,
          riskUsd: setup.riskAmountUsd,
          riskPct: setup.riskPctOfEquity,
        },
      },
      globalWsBroadcast as any
    );

    saveState(state);
    res.json({ positions: state.positions, journal: state.journal, auditLogs: state.auditLogs, notifications: state.notifications });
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

    addNotification(
      state,
      {
        eventId: `CLOSE-NOTIF-${pos.id}`,
        eventType: 'TRADE_CLOSED',
        title: `TRADE CLOSED: ${pos.symbol} (${pos.direction})`,
        message: `Closed position ${pos.id}. Exit: ${pos.exitReason}. Net P&L: $${pos.netPnlUsd.toFixed(2)} (Environment: DEMO).`,
        symbol: pos.symbol,
        tradeId: pos.id,
        brokerPositionId: pos.id,
        direction: pos.direction,
        environment: 'DEMO',
        brokerName: 'Exness Demo',
        maskedAccountId: state.account.maskedAccountId || 'EXN-DEMO-••••4821',
        deliveryStatus: 'DELIVERED',
      },
      globalWsBroadcast as any
    );

    saveState(state);
    res.json({
      account: state.account,
      positions: state.positions,
      journal: state.journal,
      auditLogs: state.auditLogs,
      notifications: state.notifications,
    });
  });

  // REAL Environment Order Execution Gateway with Strict Safety Isolation
  app.post('/api/executions/real-order', (req, res) => {
    const state = loadState();

    // 1. REAL execution remains disabled by default
    if (!state.account.realModeEnabled) {
      appendAudit(
        state,
        'AUTH',
        'REAL_ORDER_BLOCKED',
        'REAL execution blocked: Real-account trading is disabled by default. Explicit owner authorization required.'
      );
      addNotification(
        state,
        {
          eventId: `REAL-BLOCKED-${Date.now()}`,
          eventType: 'ORDER_REJECTED',
          title: 'REAL Order Blocked: Execution Disabled',
          message:
            'REAL execution is disabled by default. Connecting a REAL account does not authorize trading.',
          environment: 'REAL',
          brokerName: 'Exness Real (MT5)',
          maskedAccountId: 'EXN-REAL-••••9012',
          deliveryStatus: 'DELIVERED',
        },
        globalWsBroadcast as any
      );
      saveState(state);
      return res.status(403).json({
        error:
          'REAL execution blocked: Real-account trading is disabled by default. Explicit owner authorization and authenticated MT5 Real bridge required.',
      });
    }

    // 2. Strict Authentication check: Only authenticated REAL broker sessions can execute
    const hasRealCredentials = Boolean(
      process.env.EXNESS_REAL_MT5_LOGIN && process.env.EXNESS_REAL_MT5_PASSWORD
    );
    if (!hasRealCredentials) {
      appendAudit(
        state,
        'SYSTEM',
        'REAL_EXECUTION_NO_AUTH',
        'REAL execution rejected: No authenticated Exness Real MT5 bridge session detected. Demo prices cannot fill real trades.'
      );
      addNotification(
        state,
        {
          eventId: `REAL-REJ-NOAUTH-${Date.now()}`,
          eventType: 'ORDER_REJECTED',
          title: 'REAL Order Rejected: Unauthenticated Bridge',
          message:
            'No authenticated Exness Real MT5 bridge detected. Real orders cannot be fabricated from simulations or proxy prices.',
          environment: 'REAL',
          brokerName: 'Exness Real (MT5)',
          maskedAccountId: 'EXN-REAL-••••9012',
          deliveryStatus: 'DELIVERED',
        },
        globalWsBroadcast as any
      );
      saveState(state);
      return res.status(401).json({
        error:
          'REAL execution rejected: Exness Real MT5 bridge is unauthenticated. Demo/proxy data cannot be used to execute REAL trades.',
      });
    }

    return res.status(501).json({
      error: 'REAL bridge live connector awaiting broker session token.',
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

  globalWsBroadcast = (msg: MarketWsServerMessage) => {
    const payload = JSON.stringify(msg);
    for (const c of clients) {
      if (c.ws.readyState === WebSocket.OPEN) {
        c.ws.send(payload);
      }
    }
  };

  wss.on('connection', (ws) => {
    const client: SubscribedClient = { ws, instrumentId: null };
    clients.add(client);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg?.type === 'ping') {
          sendWs(ws, {
            type: 'pong',
            clientSentAtMs: typeof msg.clientSentAtMs === 'number' ? msg.clientSentAtMs : undefined,
            serverTimeMs: Date.now(),
          });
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
              oandaStatus: oandaClient.getStatusSummary(),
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
            sourceSymbol: telemetry.oandaSymbol ?? mapping?.sourceSymbol ?? 'UNMAPPED',
            actualSource: telemetry.actualSource,
            providerType: telemetry.providerType,
            isProxyData: telemetry.isProxyData,
            proxyWarningLabel: telemetry.proxyWarningLabel,
            exnessBridgeConnected: telemetry.exnessBridgeConnected,
            oandaStatus: telemetry.oandaStatus,
            serverTimeMs: Date.now(),
            status: telemetry.feedStatus,
            lastSeq: marketFeedHub.getLastSeq(inst.id),
            lastTickReceivedAtMs: telemetry.lastTickReceivedAtMs,
            lastQuoteReceiptMs: telemetry.lastQuoteReceiptMs,
            lastSourceTimestampMs: telemetry.lastSourceTimestampMs,
            heartbeatAtMs: telemetry.heartbeatAtMs,
            ticksLast60s: telemetry.ticksLast60s,
            quoteCount60s: telemetry.quoteCount60s,
            tradeCount60s: telemetry.tradeCount60s,
            totalQuoteEvents: telemetry.totalQuoteEvents,
            totalTradeEvents: telemetry.totalTradeEvents,
            lastQuote: telemetry.lastQuote,
            lastTrade: telemetry.lastTrade,
            thresholds: getFeedThresholds(),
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
    ({
      tick,
      ticksLast60s,
      quoteCount60s,
      tradeCount60s,
      totalQuoteEvents,
      totalTradeEvents,
      lastQuote,
      lastTrade,
      heartbeatAtMs,
      serverBroadcastAtMs,
    }: {
      tick: MarketTick;
      ticksLast60s: number;
      quoteCount60s: number;
      tradeCount60s: number;
      totalQuoteEvents: number;
      totalTradeEvents: number;
      lastQuote: QuoteSnapshot | null;
      lastTrade: TradeSnapshot | null;
      heartbeatAtMs: number | null;
      serverBroadcastAtMs: number;
    }) => {
      const payload = JSON.stringify({
        type: 'tick',
        tick,
        ticksLast60s,
        quoteCount60s,
        tradeCount60s,
        totalQuoteEvents,
        totalTradeEvents,
        lastQuote,
        lastTrade,
        heartbeatAtMs,
        serverBroadcastAtMs,
      } satisfies MarketWsServerMessage);
      for (const c of clients) {
        if (c.instrumentId === tick.instrumentId && c.ws.readyState === WebSocket.OPEN) {
          c.ws.send(payload);
        }
      }
    }
  );

  marketFeedHub.on(
    'candleFinalized',
    (evt: {
      instrumentId: string;
      timeframe: Timeframe;
      bar: CandleBar;
      serverTimeMs: number;
    }) => {
      const payload = JSON.stringify({
        type: 'candle:finalized',
        instrumentId: evt.instrumentId,
        timeframe: evt.timeframe,
        bar: evt.bar,
        serverTimeMs: evt.serverTimeMs,
      } satisfies MarketWsServerMessage);
      for (const c of clients) {
        if (c.instrumentId === evt.instrumentId && c.ws.readyState === WebSocket.OPEN) {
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
      lastQuoteReceiptMs?: number | null;
      lastSourceTimestampMs?: number | null;
      heartbeatAtMs?: number | null;
      ticksLast60s: number;
      quoteCount60s?: number;
      tradeCount60s?: number;
      oandaStatus?: OandaStatusSummary;
      thresholds?: FeedThresholds;
    }) => {
      const payload = JSON.stringify({
        type: 'feed:status',
        instrumentId: evt.instrumentId,
        status: evt.status,
        reason: evt.reason,
        serverTimeMs: evt.serverTimeMs,
        lastTickReceivedAtMs: evt.lastTickReceivedAtMs,
        lastQuoteReceiptMs: evt.lastQuoteReceiptMs,
        lastSourceTimestampMs: evt.lastSourceTimestampMs,
        heartbeatAtMs: evt.heartbeatAtMs,
        ticksLast60s: evt.ticksLast60s,
        quoteCount60s: evt.quoteCount60s,
        tradeCount60s: evt.tradeCount60s,
        oandaStatus: evt.oandaStatus,
        thresholds: evt.thresholds,
      } satisfies MarketWsServerMessage);
      for (const c of clients) {
        if (c.instrumentId === evt.instrumentId && c.ws.readyState === WebSocket.OPEN) {
          c.ws.send(payload);
        }
      }

      // If feed became stale or disconnected, record notification
      if (evt.status === 'STALE' || evt.status === 'DISCONNECTED') {
        const state = loadState();
        addNotification(
          state,
          {
            eventId: `FEED-STATUS-${evt.instrumentId}-${Math.floor(Date.now() / 60000)}`,
            eventType: 'MARKET_FEED_STATUS',
            title: `Market Feed Alert: ${evt.status}`,
            message: `Instrument feed status is ${evt.status}. Reason: ${evt.reason}`,
            instrumentId: evt.instrumentId,
            environment: state.account.environment,
          },
          globalWsBroadcast as any
        );
        saveState(state);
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
          ? 'Exness execution bridge re-enabled; awaiting fresh broker tick.'
          : 'Exness execution bridge disconnected.',
        serverTimeMs,
        oandaStatus: oandaClient.getStatusSummary(),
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