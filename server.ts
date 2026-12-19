import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { GoogleGenAI } from '@google/genai';
import { addNotification, appendAudit, loadState, saveState } from './server/store.ts';
import {
  applyEmergencyStop,
  enforceRealLockOnRestart,
  ensureEnvironmentControls,
  evaluateRealReadinessChecks,
  lockRealEnvironment,
  openRealEnvironment,
  setRealTradingAuthorization,
  toggleDemoEnvironment,
} from './server/environmentControls.ts';
import {
  clearBrokerEnvironmentHeartbeat,
  connectExnessMt5,
  createLocalDemoTerminalSession,
  markLocalDemoTerminalConnected,
  markLocalDemoTerminalDisconnected,
  stopLocalDemoTerminalSession,
  createOwnerSession,
  CSRF_HEADER_NAME,
  disconnectExnessMt5,
  getBridgeRequirements,
  getBrokerConnectionsResponse,
  getBrokerEnvironmentLastTickMs,
  getTrustedOrigins,
  isBrokerEnvironmentConnected,
  isOwnerAuthConfigured,
  OWNER_SESSION_COOKIE,
  recordBrokerEnvironmentHeartbeat,
  recordBrokerEnvironmentTick,
  resolveOwnerCookiePolicy,
  resolveTrustProxySetting,
  revokeOwnerSession,
  validateActiveBridgeSession,
  validateCsrfRequest,
  validateMt5ConnectInput,
  verifyBridgeBearerToken,
  verifyOwnerAuth,
} from './server/brokerConnections.ts';
import {
  calculatePositionRisk,
  generateMarketSeriesAsync,
  isExnessSpecVerified,
  isInstrumentValidated,
  scanInstrumentForCabSetups,
} from './server/marketEngine.ts';
import {
  EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS,
  getDelayedThresholdMs,
  getFeedThresholds,
  getFreshThresholdMs,
  getHeartbeatTimeoutMs,
  isChecklistComplete,
  marketFeedHub,
  sanitizeUpstreamErrorMessage,
  setFeedThresholds,
  SOURCE_SYMBOL_MAP,
  TIMEFRAME_SECONDS,
  UpstreamMarketDataError,
} from './server/marketFeed.ts';
import { oandaClient } from './server/oandaClient.ts';
import { exnessDirectClient } from './server/exnessDirectClient.ts';
import { formatNyDateTime, formatUtcHms, getNewYorkZoneInfo } from './src/utils/timezone.ts';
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
  UpstreamErrorMetadata,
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

function createSlidingWindowLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = buckets.get(key) ?? [];
    const recent = prev.filter((t) => t > cutoff);
    if (recent.length >= maxRequests) {
      buckets.set(key, recent);
      return false;
    }
    recent.push(now);
    buckets.set(key, recent);
    // Bound map growth
    if (buckets.size > 500) {
      for (const [k, v] of buckets.entries()) {
        if (v.length === 0 || v[v.length - 1] <= cutoff) {
          buckets.delete(k);
        }
      }
    }
    return true;
  };
}

async function startServer() {
  const app = express();
  const trustProxySetting = resolveTrustProxySetting();
  app.set('trust proxy', trustProxySetting);
  const trustedOrigins = getTrustedOrigins(PORT);
  // Strict small JSON body limit for external MT5 bridge push endpoints (mounted before global 2mb parser)
  const requireBridgeAuth: express.RequestHandler = (req, res, next) => {
    const auth = verifyBridgeBearerToken(req.headers.authorization);
    if (!auth.ok) {
      return res.status(auth.status).json({ error: auth.error });
    }
    return next();
  };
  const bridgeJsonErrorHandler: express.ErrorRequestHandler = (err, _req, res, next) => {
    if (!err) return next();
    if (err.type === 'entity.too.large' || err.status === 413) {
      return res.status(413).json({ error: 'Payload exceeds 16 KB limit.' });
    }
    if (err instanceof SyntaxError || err.status === 400) {
      return res.status(400).json({ error: 'Malformed JSON request body.' });
    }
    return next(err);
  };
  app.use(
    '/api/broker/ingest-tick',
    requireBridgeAuth,
    express.json({ limit: '16kb', strict: true }),
    bridgeJsonErrorHandler
  );
  app.use(
    '/api/broker/heartbeat',
    requireBridgeAuth,
    express.json({ limit: '16kb', strict: true }),
    bridgeJsonErrorHandler
  );
  app.use(express.json({ limit: '2mb' }));

  const ingestRateLimiter = createSlidingWindowLimiter(600, 10_000);
  const heartbeatRateLimiter = createSlidingWindowLimiter(12, 10_000);
  const ownerLoginRateLimiter = createSlidingWindowLimiter(10, 60_000);
  const exnessDirectVerifyRateLimiter = createSlidingWindowLimiter(6, 60_000);
  const ownerGlobalLoginRateLimiter = createSlidingWindowLimiter(25, 60_000);

  const buildOwnerCookieHeader = (
    req: express.Request,
    value: string,
    maxAgeSeconds: number,
    matchedOrigin: string | null
  ): string => {
    // Strictly rely on Express `req.secure` (honors configured `trust proxy`; never manually parse X-Forwarded-Proto)
    const policy = resolveOwnerCookiePolicy({
      isSecure: Boolean(req.secure),
      matchedOrigin,
    });
    const parts = [
      `${OWNER_SESSION_COOKIE}=${encodeURIComponent(value)}`,
      'HttpOnly',
      'Path=/',
      `Max-Age=${maxAgeSeconds}`,
      `SameSite=${policy.sameSite}`,
    ];
    if (policy.secure) parts.push('Secure');
    return parts.join('; ');
  };

  const requireOwnerAuth: express.RequestHandler = (req, res, next) => {
    const auth = verifyOwnerAuth(req.headers.authorization, req.headers.cookie);
    if (!auth.ok) {
      return res.status(auth.status).json({ error: auth.error });
    }
    res.locals.ownerAuthMethod = auth.method;
    return next();
  };

  const createCsrfGuard = (allowBearerBypass: boolean): express.RequestHandler => {
    return (req, res, next) => {
      if (allowBearerBypass && res.locals.ownerAuthMethod === 'BEARER') {
        return next();
      }
      const check = validateCsrfRequest({
        originHeader: req.headers.origin,
        refererHeader: req.headers.referer,
        csrfHeader: req.headers[CSRF_HEADER_NAME],
        contentTypeHeader: req.headers['content-type'],
        trustedOrigins,
      });
      if (!check.ok) {
        return res.status(check.status).json({ error: check.error });
      }
      res.locals.matchedOrigin = check.matchedOrigin;
      return next();
    };
  };

  const requireStrictCsrf = createCsrfGuard(false);
  const requireCookieCsrf = createCsrfGuard(true);

  // Start authoritative live market feed hub (chart observation stays active even when Exness bridge is disconnected)
  const bootState = loadState();
  // Always lock REAL and revoke REAL trading authorization on restart
  enforceRealLockOnRestart(bootState);
  // In-memory Exness MT5 bridge sessions never survive restarts — never show stale CONNECTED state
  bootState.account.connected = false;
  bootState.account.exnessBridgeConnected = false;
  bootState.account.exnessBridgeStatus = 'DISCONNECTED';
  saveState(bootState);
  if (bootState.feedThresholds) {
    setFeedThresholds(bootState.feedThresholds);
  }
  marketFeedHub.start(
    bootState.instruments,
    false,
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
      environmentControls: ensureEnvironmentControls(state),
      serverTimeNy: formatNyDateTime(nowMs, { includeOffset: true }),
      nyZone: getNewYorkZoneInfo(nowMs),
      timestamp: new Date(nowMs).toISOString(),
    });
  });

  // Helper to evaluate live REAL readiness using server-side market & broker state
  const getLiveRealReadiness = (
    state: AppStateSnapshot,
    options: { ownerConfirmed?: boolean; ownerIdentity?: string } = {}
  ) => {
    const activeInsts = state.instruments.filter((i) => i.status === 'Active');
    const primaryInst = activeInsts[0] ?? state.instruments[0];
    const telemetry = primaryInst ? marketFeedHub.getTelemetry(primaryInst, 'M1') : null;
    const hasRealCredentials = Boolean(
      process.env.EXNESS_REAL_MT5_LOGIN && process.env.EXNESS_REAL_MT5_PASSWORD
    );
    const controls = ensureEnvironmentControls(state);
    return evaluateRealReadinessChecks(state, {
      ownerConfirmed: options.ownerConfirmed ?? false,
      ownerIdentity: options.ownerIdentity || 'Owner (Private)',
      realBrokerConnected: controls.realBrokerConnected,
      realCredentialsConfigured: hasRealCredentials,
      marketFeedHealthy: telemetry ? telemetry.feedStatus === 'FRESH' : false,
      isProxyData: telemetry ? telemetry.isProxyData : true,
      instrumentSpecsVerified: activeInsts.some((i) =>
        isExnessSpecVerified(i, controls.realBrokerConnected, telemetry ? telemetry.isProxyData : true)
      ),
      strategyActive: state.strategyVersions.length > 0,
    });
  };

  // Environment Open / Lock Controls API
  app.get('/api/environment/status', (_req, res) => {
    const state = hydrateLiveStateSnapshot(loadState());
    const controls = ensureEnvironmentControls(state);
    const nowMs = Date.now();
    const readiness = getLiveRealReadiness(state, { ownerConfirmed: false });
    res.json({
      environmentControls: controls,
      readiness,
      emergencyStopLocked: state.autopilot.emergencyStopLocked,
      configVersion: state.riskSettings.version,
      serverTimeNy: formatNyDateTime(nowMs, { includeSeconds: true, includeOffset: true }),
      serverTimeUtc: new Date(nowMs).toISOString(),
    });
  });

  app.post('/api/environment/demo', (req, res) => {
    const state = loadState();
    const { status, reason, ownerIdentity } = req.body ?? {};
    if (status !== 'OPEN' && status !== 'LOCKED') {
      return res.status(400).json({ error: 'status must be OPEN or LOCKED.' });
    }
    const controls = toggleDemoEnvironment(
      state,
      status,
      { reason: typeof reason === 'string' ? reason : undefined, ownerIdentity },
      globalWsBroadcast as any
    );
    saveState(state);
    res.json({
      ok: true,
      environmentControls: controls,
      account: state.account,
      auditLogs: state.auditLogs,
      notifications: state.notifications,
    });
  });

  app.post('/api/environment/real/readiness', (req, res) => {
    const state = loadState();
    const { ownerConfirmed, ownerIdentity } = req.body ?? {};
    const readiness = getLiveRealReadiness(state, {
      ownerConfirmed: Boolean(ownerConfirmed),
      ownerIdentity: typeof ownerIdentity === 'string' ? ownerIdentity : undefined,
    });
    res.json({ readiness, environmentControls: ensureEnvironmentControls(state) });
  });

  app.post('/api/environment/real/open', (req, res) => {
    const state = loadState();
    const { ownerConfirmed, realMoneyAcknowledged, ownerIdentity } = req.body ?? {};
    const activeInsts = state.instruments.filter((i) => i.status === 'Active');
    const primaryInst = activeInsts[0] ?? state.instruments[0];
    const telemetry = primaryInst ? marketFeedHub.getTelemetry(primaryInst, 'M1') : null;
    const controls = ensureEnvironmentControls(state);
    const hasRealCredentials = Boolean(
      process.env.EXNESS_REAL_MT5_LOGIN && process.env.EXNESS_REAL_MT5_PASSWORD
    );

    const result = openRealEnvironment(
      state,
      {
        ownerConfirmed: Boolean(ownerConfirmed),
        realMoneyAcknowledged: Boolean(realMoneyAcknowledged),
        ownerIdentity: typeof ownerIdentity === 'string' ? ownerIdentity : 'Owner (Private)',
        realBrokerConnected: controls.realBrokerConnected,
        realCredentialsConfigured: hasRealCredentials,
        marketFeedHealthy: telemetry ? telemetry.feedStatus === 'FRESH' : false,
        isProxyData: telemetry ? telemetry.isProxyData : true,
        instrumentSpecsVerified: activeInsts.some((i) =>
          isExnessSpecVerified(i, controls.realBrokerConnected, telemetry ? telemetry.isProxyData : true)
        ),
        strategyActive: state.strategyVersions.length > 0,
      },
      globalWsBroadcast as any
    );
    saveState(state);

    if (!result.ok) {
      return res.status(409).json({
        ok: false,
        error: result.error,
        readiness: result.readiness,
        environmentControls: ensureEnvironmentControls(state),
        account: state.account,
        auditLogs: state.auditLogs,
        notifications: state.notifications,
      });
    }

    res.json({
      ok: true,
      readiness: result.readiness,
      environmentControls: ensureEnvironmentControls(state),
      account: state.account,
      auditLogs: state.auditLogs,
      notifications: state.notifications,
    });
  });

  app.post('/api/environment/real/lock', (req, res) => {
    const state = loadState();
    const { reason, ownerIdentity } = req.body ?? {};
    const controls = lockRealEnvironment(
      state,
      {
        reason: typeof reason === 'string' ? reason : 'Owner triggered LOCK REAL control.',
        ownerIdentity: typeof ownerIdentity === 'string' ? ownerIdentity : 'Owner (Private)',
      },
      globalWsBroadcast as any
    );
    saveState(state);
    res.json({
      ok: true,
      environmentControls: controls,
      account: state.account,
      auditLogs: state.auditLogs,
      notifications: state.notifications,
    });
  });

  app.post('/api/environment/real/authorize', (req, res) => {
    const state = loadState();
    const { authorized, ownerConfirmed, tradingAuthAcknowledged, ownerIdentity } = req.body ?? {};
    if (typeof authorized !== 'boolean') {
      return res.status(400).json({ error: 'authorized boolean is required.' });
    }
    const controls = ensureEnvironmentControls(state);
    const hasRealCredentials = Boolean(
      process.env.EXNESS_REAL_MT5_LOGIN && process.env.EXNESS_REAL_MT5_PASSWORD
    );
    const result = setRealTradingAuthorization(
      state,
      {
        authorized,
        ownerConfirmed: Boolean(ownerConfirmed),
        tradingAuthAcknowledged: Boolean(tradingAuthAcknowledged),
        ownerIdentity: typeof ownerIdentity === 'string' ? ownerIdentity : 'Owner (Private)',
        realBrokerConnected: controls.realBrokerConnected,
        realCredentialsConfigured: hasRealCredentials,
      },
      globalWsBroadcast as any
    );
    saveState(state);
    if (!result.ok) {
      return res.status(403).json({
        ok: false,
        error: result.error,
        environmentControls: ensureEnvironmentControls(state),
        account: state.account,
        auditLogs: state.auditLogs,
        notifications: state.notifications,
      });
    }
    res.json({
      ok: true,
      environmentControls: ensureEnvironmentControls(state),
      account: state.account,
      auditLogs: state.auditLogs,
      notifications: state.notifications,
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

    // Sequential inspection prevents concurrent cold-start requests against a restricted upstream
    const instrumentDiagnostics = [];
    for (const inst of state.instruments) {
      const telemetry = marketFeedHub.getTelemetry(inst, tf);
      let latestBar = null;
      let fetchedError: UpstreamErrorMetadata | null = null;
      if (inst.status === 'Active' && isInstrumentValidated(inst)) {
        try {
          const series = await generateMarketSeriesAsync(inst, tf, 10);
          latestBar = series.bars[series.bars.length - 1] ?? null;
        } catch (err) {
          latestBar = null;
          if (err instanceof UpstreamMarketDataError) {
            fetchedError = err.toMetadata();
          } else {
            fetchedError = {
              code: 'UPSTREAM_UNAVAILABLE',
              provider: telemetry.providerType === 'OANDA_V20' ? 'OANDA_V20' : telemetry.providerType === 'EXNESS_BRIDGE' ? 'EXNESS_BRIDGE' : 'BINANCE_SPOT',
              providerLabel: telemetry.providerType === 'OANDA_V20' ? 'OANDA v20' : telemetry.providerType === 'EXNESS_BRIDGE' ? 'Exness Bridge' : 'Binance Spot (Public Proxy)',
              symbol: telemetry.oandaSymbol ?? SOURCE_SYMBOL_MAP[inst.requestedLabel]?.sourceSymbol ?? null,
              httpStatus: null,
              retryable: true,
              circuitOpen: false,
              retryAfterMs: null,
              retryAtIso: null,
              message: sanitizeUpstreamErrorMessage(
                err instanceof Error ? err.message : null,
                'Unable to retrieve upstream market bars.'
              ),
              remediation: 'Retry shortly or configure an authorized market-data provider.',
            };
          }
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
      const latestTickMs = telemetry.lastTickReceivedAtMs;
      instrumentDiagnostics.push({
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
        feedRestricted: effectiveUpstreamError?.code === 'UPSTREAM_RESTRICTED',
        feedErrorMessage: effectiveUpstreamError?.message ?? null,
        upstreamError: effectiveUpstreamError,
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
      });
    }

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
      binanceProxyCircuitBreaker: marketFeedHub.getBinanceCircuitBreakerStatus(nowMs),
      thresholds: getFeedThresholds(),
      exnessBridgeEnvDetected: getBridgeRequirements().bridgeEndpointConfigured,
      exnessBridgeConfigured: getBridgeRequirements().bridgeConfigured,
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
      res.status(502).json({
        error: msg,
        errorCode: 'UPSTREAM_UNAVAILABLE',
        upstreamError: null,
      });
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
      applyEmergencyStop(
        state,
        emergencyStopLocked,
        { reason: typeof lockReason === 'string' ? lockReason : undefined },
        globalWsBroadcast as any
      );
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
    res.json({
      autopilot: state.autopilot,
      environmentControls: ensureEnvironmentControls(state),
      account: state.account,
      auditLogs: state.auditLogs,
      notifications: state.notifications,
    });
  });

  // Exness MT5 Broker Connections API (strictly DEMO/REAL isolated; never exposes passwords or fakes connections)
  const buildLiveBrokerConnectionsPayload = (state: AppStateSnapshot) => {
    const controls = ensureEnvironmentControls(state);
    const demoConnected = isBrokerEnvironmentConnected('DEMO');
    const realConnected = isBrokerEnvironmentConnected('REAL');

    let demoFeedHealth: FeedStatus = 'DISCONNECTED';
    if (demoConnected) {
      const exnessTelemetries = state.instruments
        .filter((i) => i.status === 'Active')
        .map((i) => marketFeedHub.getTelemetry(i, 'M1'))
        .filter((t) => t.providerType === 'EXNESS_BRIDGE');
      if (exnessTelemetries.some((t) => t.feedStatus === 'FRESH')) {
        demoFeedHealth = 'FRESH';
      } else if (exnessTelemetries.some((t) => t.feedStatus === 'DELAYED')) {
        demoFeedHealth = 'DELAYED';
      } else if (exnessTelemetries.some((t) => t.feedStatus === 'STALE')) {
        demoFeedHealth = 'STALE';
      } else {
        // Bridge connected & authenticated, awaiting first genuine tick (never report FRESH from heartbeat alone)
        demoFeedHealth =
          marketFeedHub.getExnessDemoHeartbeatMs() !== null &&
          Date.now() - (marketFeedHub.getExnessDemoHeartbeatMs() ?? 0) <= getHeartbeatTimeoutMs()
            ? 'DELAYED'
            : 'DISCONNECTED';
      }
    }

    // REAL ingestion remains strictly disabled in Phase 1
    const realFeedHealth: FeedStatus = realConnected ? 'DELAYED' : 'DISCONNECTED';

    return getBrokerConnectionsResponse({
      demoFeedHealth,
      realFeedHealth,
      lastDemoTickAtMs: getBrokerEnvironmentLastTickMs('DEMO'),
      lastRealTickAtMs: getBrokerEnvironmentLastTickMs('REAL'),
      realLocked: controls.realStatus !== 'OPEN',
      realTradingAuthorized: controls.realTradingAuthorized,
    });
  };

  // Owner Authentication endpoints (fail-closed server-side; never trusts browser body flags)
  app.get('/api/owner/auth-status', (req, res) => {
    const configured = isOwnerAuthConfigured();
    if (!configured) {
      return res.json({ configured: false, authenticated: false });
    }
    const check = verifyOwnerAuth(req.headers.authorization, req.headers.cookie);
    return res.json({
      configured: true,
      authenticated: check.ok,
      method: check.ok ? check.method : undefined,
    });
  });

  app.post('/api/owner/session', requireStrictCsrf, (req, res) => {
    // Global ceiling prevents rotating X-Forwarded-For bypass; per-IP adds defense-in-depth
    if (!ownerGlobalLoginRateLimiter('owner-login:global')) {
      return res.status(429).json({ error: 'Global owner authentication rate limit exceeded. Please wait and retry.' });
    }
    const clientKey = `owner-login:${req.ip || 'unknown'}`;
    if (!ownerLoginRateLimiter(clientKey)) {
      return res.status(429).json({ error: 'Too many authentication attempts. Please wait a minute and retry.' });
    }
    const token = req.body?.token;
    const result = createOwnerSession(token);
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    const maxAgeSec = Math.max(60, Math.floor((result.expiresAtMs - Date.now()) / 1000));
    const matchedOrigin = typeof res.locals.matchedOrigin === 'string' ? res.locals.matchedOrigin : null;
    res.setHeader('Set-Cookie', buildOwnerCookieHeader(req, result.sessionToken, maxAgeSec, matchedOrigin));
    return res.json({ ok: true, authenticated: true, expiresAtMs: result.expiresAtMs });
  });

  app.post('/api/owner/logout', requireStrictCsrf, (req, res) => {
    revokeOwnerSession(req.headers.cookie);
    const matchedOrigin = typeof res.locals.matchedOrigin === 'string' ? res.locals.matchedOrigin : null;
    res.setHeader('Set-Cookie', buildOwnerCookieHeader(req, '', 0, matchedOrigin));
    return res.json({ ok: true, authenticated: false });
  });

  app.get('/api/broker-connections', requireOwnerAuth, (_req, res) => {
    const state = loadState();
    res.json(buildLiveBrokerConnectionsPayload(state));
  });

  // Create a local DEMO-only session for the MT5 Expert Advisor; no broker password leaves the terminal.
  app.post('/api/broker-connections/terminal-session', requireOwnerAuth, requireCookieCsrf, (req, res) => {
    const bridge = getBridgeRequirements();
    if (!bridge.bridgeTokenConfigured) {
      return res.status(503).json({
        error: 'EXNESS_MT5_BRIDGE_TOKEN is not configured in backend Secrets.',
        missingInfrastructure: bridge.missingList,
      });
    }

    const state = loadState();
    const created = createLocalDemoTerminalSession();
    marketFeedHub.activateExnessBridgeSession(created.sessionId);
    appendAudit(
      state,
      'SYSTEM',
      'EXNESS_MT5_DEMO_TERMINAL_SESSION_CREATED',
      'Created a local DEMO-only MT5 Expert Advisor session. No MT5 password was requested or transmitted; REAL remains locked.'
    );
    saveState(state);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({
      ok: true,
      environment: 'DEMO',
      sessionId: created.sessionId,
      instruments: state.instruments
        .filter((instrument) => instrument.status === 'Active' && instrument.brokerSymbol && instrument.brokerSymbol !== 'UNCONFIRMED')
        .map((instrument) => ({
          instrumentId: instrument.id,
          requestedLabel: instrument.requestedLabel,
          brokerSymbol: instrument.brokerSymbol,
        })),
      message: 'Session created. Attach the CABNEXA DEMO EA to each matching Exness MT5 DEMO chart to begin heartbeat and tick streaming.',
      realTradingAuthorized: false,
    });
  });

  app.post('/api/broker-connections/connect', requireOwnerAuth, requireCookieCsrf, async (req, res) => {
    const validation = validateMt5ConnectInput(req.body);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    const state = loadState();
    const result = await connectExnessMt5(validation.data);

    // Log ONLY masked account ID & server — never log or persist password
    appendAudit(
      state,
      'SYSTEM',
      result.ok ? 'EXNESS_MT5_CONNECTED' : 'EXNESS_MT5_CONNECT_FAILED',
      result.ok
        ? `Authenticated ${validation.data.environment} Exness MT5 (${result.maskedLogin} @ ${result.server}). Trading authorization remains unchanged.`
        : `Blocked/failed ${validation.data.environment} Exness MT5 connect (${result.maskedLogin} @ ${result.server}): ${result.error}`
    );

    if (result.ok && validation.data.environment === 'DEMO') {
      state.account.connected = true;
      state.account.exnessBridgeConnected = true;
      state.account.exnessBridgeStatus = 'CONNECTED';
      state.account.gatewayStatus = 'Healthy';
      state.account.maskedAccountId = result.maskedLogin;
      if (typeof result.balance === 'number') state.account.balance = result.balance;
      if (typeof result.equity === 'number') state.account.equity = result.equity;
      if (result.currency) state.account.currency = result.currency;
      state.account.lastSyncAt = new Date().toISOString();
      if (result.sessionId) {
        marketFeedHub.activateExnessBridgeSession(result.sessionId);
      }
    } else if (result.ok && validation.data.environment === 'REAL') {
      // CRITICAL SAFETY: Connecting REAL broker NEVER unlocks REAL mode or authorizes trading
      const controls = ensureEnvironmentControls(state);
      controls.realBrokerConnected = true;
      controls.realBrokerStatus = 'CONNECTED';
      controls.realMaskedAccountId = result.maskedLogin;
      if (typeof result.balance === 'number') controls.realBalance = result.balance;
      if (typeof result.equity === 'number') controls.realEquity = result.equity;
      controls.lastReconciliationAt = new Date().toISOString();
    }

    addNotification(
      state,
      {
        eventId: `MT5-CONN-${validation.data.environment}-${Date.now()}`,
        eventType: result.ok ? 'BROKER_RECONNECTED' : 'BROKER_REJECTED',
        title: result.ok
          ? `[${validation.data.environment}] Exness MT5 Connected`
          : `[${validation.data.environment}] Exness MT5 Connection Failed`,
        message: result.ok
          ? `Authenticated ${result.maskedLogin} on ${result.server}. Trade execution authorization was NOT changed.`
          : result.error || 'MT5 bridge authentication failed.',
        environment: validation.data.environment,
        brokerName: `Exness MT5 (${validation.data.environment})`,
        maskedAccountId: result.maskedLogin,
      },
      globalWsBroadcast as any
    );

    saveState(state);

    const payload = buildLiveBrokerConnectionsPayload(state);
    if (!result.ok) {
      return res.status(result.httpStatus).json({
        error: result.error,
        missingInfrastructure: result.missingInfrastructure,
        connections: payload,
        account: hydrateLiveStateSnapshot(state).account,
      });
    }

    return res.json({
      ok: true,
      connections: payload,
      account: hydrateLiveStateSnapshot(state).account,
    });
  });

  app.post('/api/broker-connections/disconnect', requireOwnerAuth, requireCookieCsrf, async (req, res) => {
    const env =
      req.body?.environment === 'REAL'
        ? 'REAL'
        : req.body?.environment === 'DEMO'
          ? 'DEMO'
          : null;
    if (!env) {
      return res.status(400).json({ error: 'environment must be DEMO or REAL.' });
    }

    const state = loadState();
    const disconnected = await disconnectExnessMt5(env);

    if (env === 'DEMO') {
      stopLocalDemoTerminalSession();
      marketFeedHub.deactivateExnessBridge();
      state.account.connected = false;
      state.account.exnessBridgeConnected = false;
      state.account.exnessBridgeStatus = 'DISCONNECTED';
      state.account.gatewayStatus =
        marketFeedHub.isChartObservationEnabled() && marketFeedHub.isUpstreamConnected()
          ? 'Observation Only'
          : 'Disconnected';
      state.autopilot.newEntriesEnabled = false;
      state.account.lastSyncAt = new Date().toISOString();
    } else {
      const controls = ensureEnvironmentControls(state);
      controls.realBrokerConnected = false;
      controls.realBrokerStatus = 'DISCONNECTED';
      controls.realTradingAuthorized = false;
      // Ensure REAL stays safely locked when broker disconnects
      controls.realStatus = 'LOCKED';
      controls.lockedAt = new Date().toISOString();
      controls.lockReason = 'REAL broker disconnected from Broker Connections page.';
      state.account.realModeEnabled = false;
    }

    appendAudit(
      state,
      'SYSTEM',
      'EXNESS_MT5_DISCONNECTED',
      `Disconnected ${env} Exness MT5 session (${disconnected.maskedLogin ?? 'none'} @ ${disconnected.server ?? 'unassigned'}).`
    );

    addNotification(
      state,
      {
        eventId: `MT5-DISC-${env}-${Date.now()}`,
        eventType: 'BROKER_DISCONNECTED',
        title: `[${env}] Exness MT5 Disconnected`,
        message: `${env} broker connection closed cleanly. New ${env} entries are blocked.`,
        environment: env,
        brokerName: `Exness MT5 (${env})`,
        maskedAccountId: disconnected.maskedLogin ?? undefined,
      },
      globalWsBroadcast as any
    );

    saveState(state);

    return res.json({
      ok: true,
      connections: buildLiveBrokerConnectionsPayload(state),
      account: hydrateLiveStateSnapshot(state).account,
    });
  });

  // Exness Direct Native Trader API — Strictly Read-Only DEMO Endpoints
  app.get('/api/exness-direct/status', requireOwnerAuth, (_req, res) => {
    const state = loadState();
    const controls = ensureEnvironmentControls(state);
    res.setHeader('Cache-Control', 'no-store');
    return res.json(
      exnessDirectClient.getStatusSnapshot({
        realLocked: controls.realStatus !== 'OPEN',
        realTradingAuthorized: controls.realTradingAuthorized,
      })
    );
  });

  app.post('/api/exness-direct/verify', requireOwnerAuth, requireCookieCsrf, async (req, res) => {
    const clientKey = `exness-direct-verify:${req.ip || 'unknown'}`;
    if (!exnessDirectVerifyRateLimiter(clientKey)) {
      return res.status(429).json({
        error: 'Too many Exness Direct verification attempts. Please wait a minute and retry.',
      });
    }

    const state = loadState();
    const controls = ensureEnvironmentControls(state);
    const safety = {
      realLocked: controls.realStatus !== 'OPEN',
      realTradingAuthorized: controls.realTradingAuthorized,
    };

    const result = await exnessDirectClient.connectAndVerify(safety);
    const snap = result.statusSnapshot;

    // Strictly masked audit entry — never logs API keys, private keys, signatures, or raw HTML
    appendAudit(
      state,
      'SYSTEM',
      result.ok
        ? 'EXNESS_DIRECT_VERIFIED'
        : snap.status === 'BLOCKED'
          ? 'EXNESS_DIRECT_BLOCKED'
          : 'EXNESS_DIRECT_CHECK_FAILED',
      result.ok
        ? `Verified read-only Exness Direct DEMO account (${snap.maskedAccountId ?? 'masked'}) via ${snap.accessPointHost ?? 'discovered access point'}. Instruments: ${snap.availableInstrumentsCount ?? 'unavailable'}. REAL remains LOCKED.`
        : `Exness Direct read-only check (${snap.statusLabel}): ${snap.errorMessage ?? snap.errorCode ?? 'unavailable'}`
    );
    saveState(state);

    res.setHeader('Cache-Control', 'no-store');
    const httpStatus = result.ok
      ? 200
      : snap.errorCode === 'RATE_LIMITED'
        ? 429
        : snap.errorCode === 'AUTH_FAILED'
          ? 401
          : snap.status === 'BLOCKED'
            ? 403
            : snap.status === 'GATEWAY_NOT_CONFIGURED' || snap.status === 'NOT_CONFIGURED'
              ? 400
              : 502;

    return res.status(httpStatus).json({
      ok: result.ok,
      snapshot: snap,
    });
  });

  app.post('/api/exness-direct/disconnect', requireOwnerAuth, requireCookieCsrf, (_req, res) => {
    const state = loadState();
    const controls = ensureEnvironmentControls(state);
    exnessDirectClient.disconnect();
    const snap = exnessDirectClient.getStatusSnapshot({
      realLocked: controls.realStatus !== 'OPEN',
      realTradingAuthorized: controls.realTradingAuthorized,
    });

    appendAudit(
      state,
      'SYSTEM',
      'EXNESS_DIRECT_DISCONNECTED',
      `Cleared runtime Exness Direct read-only session (${snap.maskedAccountId ?? 'none'}). REAL remains LOCKED.`
    );
    saveState(state);

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      snapshot: snap,
    });
  });

  // Broker Gateway connection / disconnect (never fabricates connected Exness bridge)
  app.post('/api/broker/toggle', (req, res) => {
    const state = loadState();
    const { connected } = req.body ?? {};
    if (typeof connected !== 'boolean') {
      return res.status(400).json({ error: 'connected boolean is required.' });
    }

    const bridgeReqs = getBridgeRequirements();
    if (connected && !bridgeReqs.bridgeConfigured && !isBrokerEnvironmentConnected('DEMO')) {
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

  // Authenticated Exness MT5 DEMO bridge heartbeat endpoint (independent of genuine ticks)
  app.post('/api/broker/heartbeat', (req, res) => {
    const auth = verifyBridgeBearerToken(req.headers.authorization);
    if (!auth.ok) {
      return res.status(auth.status).json({ error: auth.error });
    }

    const clientKey = `hb:${req.ip || 'unknown'}`;
    if (!heartbeatRateLimiter(clientKey)) {
      return res.status(429).json({ error: 'Rate limit exceeded for bridge heartbeat.' });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Request body must be a JSON object.' });
    }

    const { environment, sessionId, timestampMs, mt5Connected } = body as Record<string, unknown>;
    if (environment === 'REAL') {
      return res.status(403).json({
        error: 'REAL heartbeat rejected: REAL environment is locked and REAL bridge ingestion is disabled.',
      });
    }
    if (environment !== 'DEMO') {
      return res.status(400).json({ error: 'Explicit environment="DEMO" is required.' });
    }

    const sessionCheck = validateActiveBridgeSession('DEMO', sessionId);
    if (!sessionCheck.ok) {
      return res.status(403).json({ error: sessionCheck.error });
    }

    const nowMs = Date.now();
    const tsMs = typeof timestampMs === 'number' ? timestampMs : Number.NaN;
    if (!Number.isFinite(tsMs) || tsMs <= 0 || !Number.isInteger(tsMs)) {
      return res.status(400).json({
        error: 'Valid integer UTC Unix epoch millisecond timestampMs is required.',
      });
    }
    if (tsMs > nowMs + EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS) {
      return res.status(400).json({
        error: `Heartbeat timestampMs exceeds allowed future skew tolerance (${EXNESS_FUTURE_TIMESTAMP_TOLERANCE_MS}ms).`,
      });
    }
    if (nowMs - tsMs > 60_000) {
      return res.status(400).json({
        error: 'Heartbeat timestampMs is too old (> 60000ms). Ensure Windows NTP clock sync.',
      });
    }

    if (mt5Connected !== undefined && typeof mt5Connected !== 'boolean') {
      return res.status(400).json({ error: 'mt5Connected must be a boolean when provided.' });
    }

    const terminalConnected = mt5Connected ?? true;
    if (terminalConnected) {
      if (!markLocalDemoTerminalConnected((sessionId as string).trim(), nowMs)) {
        return res.status(403).json({ error: 'Unable to activate the matching DEMO terminal session.' });
      }
      recordBrokerEnvironmentHeartbeat('DEMO', nowMs);
      marketFeedHub.recordExnessHeartbeat(nowMs, (sessionId as string).trim(), true);
    } else {
      markLocalDemoTerminalDisconnected((sessionId as string).trim());
      clearBrokerEnvironmentHeartbeat('DEMO');
      marketFeedHub.recordExnessHeartbeat(nowMs, (sessionId as string).trim(), false);
    }

    const state = loadState();
    const connectionsPayload = buildLiveBrokerConnectionsPayload(state);
    return res.json({
      ok: true,
      environment: 'DEMO',
      bridgeStatus: connectionsPayload.demo.status,
      mt5Connected: terminalConnected,
      heartbeatAtMs: nowMs,
      heartbeatNy: formatNyDateTime(nowMs, { includeSeconds: true, includeOffset: true }),
      heartbeatUtc: `${new Date(nowMs).toISOString().slice(0, 10)} ${formatUtcHms(nowMs, true)}`,
      lastGenuineTickAtMs: connectionsPayload.demo.lastGenuineTickAtMs,
      feedStatus: connectionsPayload.demo.feedHealth,
    });
  });

  // Hardened, authenticated push ingestion endpoint for Exness MT5 DEMO bridge only
  app.post('/api/broker/ingest-tick', (req, res) => {
    const auth = verifyBridgeBearerToken(req.headers.authorization);
    if (!auth.ok) {
      return res.status(auth.status).json({ error: auth.error });
    }

    const clientKey = `tick:${req.ip || 'unknown'}`;
    if (!ingestRateLimiter(clientKey)) {
      return res.status(429).json({ error: 'Rate limit exceeded for bridge tick ingestion.' });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'Request body must be a JSON object.' });
    }

    const {
      environment,
      sessionId,
      instrumentId,
      brokerSymbol,
      bid,
      ask,
      sourceTimestampMs,
      tradePrice,
      tradeQty,
      brokerTickVolume,
      tickId,
    } = body as Record<string, unknown>;

    if (environment === 'REAL') {
      return res.status(403).json({
        error: 'REAL tick ingestion is disabled. DEMO sessions cannot authorize REAL market data.',
      });
    }
    if (environment !== 'DEMO') {
      return res.status(400).json({ error: 'Explicit environment="DEMO" is required.' });
    }

    const sessionCheck = validateActiveBridgeSession('DEMO', sessionId);
    if (!sessionCheck.ok) {
      return res.status(403).json({ error: sessionCheck.error });
    }

    if (typeof instrumentId !== 'string' || !instrumentId.trim()) {
      return res.status(400).json({ error: 'instrumentId string is required.' });
    }
    if (brokerSymbol !== undefined && typeof brokerSymbol !== 'string') {
      return res.status(400).json({ error: 'brokerSymbol must be a string when provided.' });
    }
    if (typeof bid !== 'number' || typeof ask !== 'number' || !Number.isFinite(bid) || !Number.isFinite(ask)) {
      return res.status(400).json({ error: 'Finite numeric bid and ask values are required.' });
    }
    if (typeof sourceTimestampMs !== 'number' || !Number.isFinite(sourceTimestampMs) || !Number.isInteger(sourceTimestampMs)) {
      return res.status(400).json({
        error: 'Integer UTC Unix epoch millisecond sourceTimestampMs is required.',
      });
    }
    if (tradePrice !== undefined && tradePrice !== null && (typeof tradePrice !== 'number' || !Number.isFinite(tradePrice))) {
      return res.status(400).json({ error: 'tradePrice must be a finite number when provided.' });
    }
    if (tradeQty !== undefined && tradeQty !== null && (typeof tradeQty !== 'number' || !Number.isFinite(tradeQty))) {
      return res.status(400).json({ error: 'tradeQty must be a finite number when provided.' });
    }
    if (
      brokerTickVolume !== undefined &&
      brokerTickVolume !== null &&
      (typeof brokerTickVolume !== 'number' || !Number.isFinite(brokerTickVolume) || brokerTickVolume < 0)
    ) {
      return res.status(400).json({ error: 'brokerTickVolume must be a non-negative finite number when provided.' });
    }
    if (tickId !== undefined && tickId !== null && typeof tickId !== 'string' && typeof tickId !== 'number') {
      return res.status(400).json({ error: 'tickId must be a string or number when provided.' });
    }

    const result = marketFeedHub.ingestExternalExnessTickDetailed({
      instrumentId: instrumentId.trim(),
      brokerSymbol: typeof brokerSymbol === 'string' ? brokerSymbol.trim() : undefined,
      environment: 'DEMO',
      sessionId: (sessionId as string).trim(),
      requireActiveSession: true,
      bid,
      ask,
      sourceTimestampMs,
      tradePrice: typeof tradePrice === 'number' ? tradePrice : null,
      tradeQty: typeof tradeQty === 'number' ? tradeQty : null,
      brokerTickVolume: typeof brokerTickVolume === 'number' ? brokerTickVolume : null,
      tickId: tickId as string | number | null | undefined,
    });

    if (!result.ok) {
      return res.status(result.reason === 'INACTIVE_SESSION' || result.reason === 'REAL_DISABLED' ? 403 : 409).json({
        ok: false,
        reason: result.reason,
        error: result.error,
      });
    }

    if (result.tick.sourceTimestampMs !== null) {
      recordBrokerEnvironmentTick('DEMO', result.tick.sourceTimestampMs);
    }

    return res.json({ ok: true, tick: result.tick });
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

    const controls = ensureEnvironmentControls(state);
    if (
      state.autopilot.emergencyStopLocked ||
      controls.demoStatus !== 'OPEN' ||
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
      const blockReason = controls.demoStatus !== 'OPEN'
        ? 'DEMO environment is LOCKED.'
        : !state.account.exnessBridgeConnected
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
    const controls = ensureEnvironmentControls(state);

    // 0. Emergency Stop & REAL LOCK checks
    if (state.autopilot.emergencyStopLocked) {
      return res.status(403).json({
        error: 'REAL execution blocked: Emergency Stop Lock is active.',
      });
    }
    if (controls.realStatus !== 'OPEN') {
      appendAudit(
        state,
        'AUTH',
        'REAL_ORDER_BLOCKED_LOCKED',
        `REAL execution blocked: REAL environment is ${controls.realStatus}.`
      );
      saveState(state);
      return res.status(403).json({
        error: 'REAL execution blocked: REAL environment is LOCKED.',
      });
    }

    // 1. REAL execution remains disabled unless explicitly authorized separately
    if (!controls.realTradingAuthorized || !state.account.realModeEnabled) {
      appendAudit(
        state,
        'AUTH',
        'REAL_ORDER_BLOCKED',
        'REAL execution blocked: Separate REAL trading authorization is DISABLED.'
      );
      addNotification(
        state,
        {
          eventId: `REAL-BLOCKED-${Date.now()}`,
          eventType: 'ORDER_REJECTED',
          title: 'REAL Order Blocked: Execution Disabled',
          message:
            'Opening REAL mode does not authorize trading. Separate explicit REAL TRADING AUTHORIZATION is required.',
          environment: 'REAL',
          brokerName: 'Exness Real (MT5)',
          maskedAccountId: controls.realMaskedAccountId,
          deliveryStatus: 'DELIVERED',
        },
        globalWsBroadcast as any
      );
      saveState(state);
      return res.status(403).json({
        error:
          'REAL execution blocked: Separate REAL trading authorization is DISABLED. Opening REAL does not authorize trading.',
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
    app.all('/api/*', (_req, res) => {
      res.status(404).json({ error: 'API route not found.' });
    });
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
      try {
        ws.send(JSON.stringify(msg));
      } catch {
        // Ignore transient write error on closing socket
      }
    }
  };

  globalWsBroadcast = (msg: MarketWsServerMessage) => {
    const payload = JSON.stringify(msg);
    for (const c of clients) {
      if (c.ws.readyState === WebSocket.OPEN) {
        try {
          c.ws.send(payload);
        } catch {
          // Ignore transient write error on closing socket
        }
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
            reason:
              telemetry.feedStatus === 'DISCONNECTED' && telemetry.lastUpstreamError?.message
                ? telemetry.lastUpstreamError.message
                : undefined,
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
          try {
            c.ws.send(payload);
          } catch {
            // Ignore transient write error on closing socket
          }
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
          try {
            c.ws.send(payload);
          } catch {
            // Ignore transient write error on closing socket
          }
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
          try {
            c.ws.send(payload);
          } catch {
            // Ignore transient write error on closing socket
          }
        }
      }

      // If feed became stale or disconnected, record deduplicated notification without redundant disk writes
      if (evt.status === 'STALE' || evt.status === 'DISCONNECTED') {
        const state = loadState();
        const created = addNotification(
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
        if (created) {
          saveState(state);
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
          ? 'Exness execution bridge re-enabled; awaiting fresh broker tick.'
          : 'Exness execution bridge disconnected.',
        serverTimeMs,
        oandaStatus: oandaClient.getStatusSummary(),
      } satisfies MarketWsServerMessage);
      for (const c of clients) {
        if (c.ws.readyState === WebSocket.OPEN) {
          try {
            c.ws.send(payload);
          } catch {
            // Ignore transient write error on closing socket
          }
        }
      }
    }
  );

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`CABNEXA server (HTTP + WS /ws/market) listening on http://localhost:${PORT}`);
  });
}

startServer();