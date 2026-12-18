import type {
  AppStateSnapshot,
  EnvironmentControlStatus,
  RealOpeningReadinessResult,
  RealReadinessCheckItem,
} from '../src/types/cabnexa.ts';
import { appendAudit, addNotification } from './store.ts';
import { formatNyDateTime } from '../src/utils/timezone.ts';

export interface ReadinessEvaluationInput {
  ownerConfirmed?: boolean;
  ownerIdentity?: string;
  realBrokerConnected?: boolean;
  realCredentialsConfigured?: boolean;
  marketFeedHealthy?: boolean;
  isProxyData?: boolean;
  reconciliationFresh?: boolean;
  instrumentSpecsVerified?: boolean;
  strategyActive?: boolean;
}

export function ensureEnvironmentControls(state: AppStateSnapshot) {
  if (!state.environmentControls) {
    const now = new Date().toISOString();
    state.environmentControls = {
      demoStatus: 'OPEN',
      realStatus: 'LOCKED',
      realTradingAuthorized: false,
      realBrokerConnected: false,
      realBrokerStatus: 'DISCONNECTED',
      realMaskedAccountId: 'EXN-REAL-••••9012',
      realBalance: 50000.0,
      realEquity: 50000.0,
      realFreeMargin: 50000.0,
      realOpenPositionsCount: 0,
      realAggregateRiskPct: 0.0,
      lastReconciliationAt: now,
      lockedAt: now,
      lockReason: 'Initial setup security baseline: REAL starts strictly LOCKED.',
    };
  }
  return state.environmentControls;
}

function formatDualTimestamp(iso: string) {
  const ms = Date.parse(iso);
  return {
    utc: iso,
    ny: formatNyDateTime(Number.isFinite(ms) ? ms : Date.now(), {
      includeSeconds: true,
      includeOffset: true,
    }),
  };
}

/**
 * Enforces that REAL environment always starts LOCKED and trading authorization
 * is revoked after initial setup or any server restart / uncertain state.
 */
export function enforceRealLockOnRestart(
  state: AppStateSnapshot,
  wsBroadcast?: (msg: unknown) => void
): boolean {
  const controls = ensureEnvironmentControls(state);
  const wasOpenOrAuthorized =
    controls.realStatus === 'OPEN' ||
    controls.realTradingAuthorized ||
    state.account.realModeEnabled;

  const prevStatus = controls.realStatus;
  controls.realStatus = 'LOCKED';
  controls.realTradingAuthorized = false;
  state.account.realModeEnabled = false;
  const nowIso = new Date().toISOString();
  controls.lockedAt = nowIso;
  controls.lockReason = wasOpenOrAuthorized
    ? 'Automatic safety lock after restart/reconnect: explicit owner re-confirmation required.'
    : controls.lockReason || 'Initial setup security baseline: REAL starts strictly LOCKED.';

  if (wasOpenOrAuthorized) {
    const ts = formatDualTimestamp(nowIso);
    appendAudit(
      state,
      'AUTH',
      'REAL_AUTO_LOCKED_ON_RESTART',
      `Prev: ${prevStatus} -> New: LOCKED | Auth: DISABLED | Config v${state.riskSettings.version} | Actor: System | NY: ${ts.ny} | UTC: ${ts.utc} | Reason: Server restart never automatically unlocks REAL mode.`,
      'System'
    );
    addNotification(
      state,
      {
        eventId: `REAL-RESTART-LOCK-${Date.now()}`,
        eventType: 'REAL_ENVIRONMENT_LOCKED',
        title: 'REAL Environment Auto-Locked on Restart',
        message:
          'System restart or uncertain state detected. REAL environment was forced to LOCKED and trading authorization disabled.',
        environment: 'REAL',
        brokerName: 'Exness Real (MT5)',
        maskedAccountId: controls.realMaskedAccountId,
        deliveryStatus: 'DELIVERED',
        metadata: {
          previousStatus: prevStatus,
          newStatus: 'LOCKED',
          configVersion: state.riskSettings.version,
        },
      },
      wsBroadcast
    );
  }
  return wasOpenOrAuthorized;
}

export function evaluateRealReadinessChecks(
  state: AppStateSnapshot,
  input: ReadinessEvaluationInput = {}
): RealOpeningReadinessResult {
  const controls = ensureEnvironmentControls(state);
  const nowIso = new Date().toISOString();

  const ownerConfirmed = Boolean(input.ownerConfirmed);
  const ownerIdentity = String(input.ownerIdentity || 'Owner (Private)').trim();
  const brokerConnected =
    typeof input.realBrokerConnected === 'boolean'
      ? input.realBrokerConnected
      : controls.realBrokerConnected;
  const hasCredentials =
    typeof input.realCredentialsConfigured === 'boolean'
      ? input.realCredentialsConfigured
      : Boolean(process.env.EXNESS_REAL_MT5_LOGIN && process.env.EXNESS_REAL_MT5_PASSWORD);
  const isProxy = Boolean(input.isProxyData);
  const feedHealthy = Boolean(input.marketFeedHealthy) && !isProxy;
  const reconciliationFresh =
    typeof input.reconciliationFresh === 'boolean'
      ? input.reconciliationFresh
      : Date.now() - Date.parse(controls.lastReconciliationAt || '') < 30 * 60 * 1000;
  const activeInstruments = state.instruments.filter((i) => i.status === 'Active');
  const specsVerified =
    typeof input.instrumentSpecsVerified === 'boolean'
      ? input.instrumentSpecsVerified
      : activeInstruments.some((i) => Boolean(i.exnessValidation?.verified));
  const strategyActive =
    typeof input.strategyActive === 'boolean'
      ? input.strategyActive
      : state.strategyVersions.length > 0;
  const emergencyClear = !state.autopilot.emergencyStopLocked;
  const riskCeilingValid = state.riskSettings.combinedOpenRiskMaxPct <= 2.0;
  const realOpenRisk = state.positions
    .filter((p) => p.status === 'OPEN' && p.environment === 'REAL')
    .reduce((sum, p) => sum + p.openRiskPct, 0);
  const aggregateRiskOk =
    riskCeilingValid &&
    controls.realAggregateRiskPct <= 2.0 &&
    realOpenRisk <= 2.0 &&
    Math.max(controls.realAggregateRiskPct, realOpenRisk) + state.riskSettings.perTradeRiskPct <=
      2.0;

  const checks: RealReadinessCheckItem[] = [
    {
      id: 'owner_auth',
      name: 'Authenticated Owner Access',
      passed: ownerConfirmed && ownerIdentity.length > 0,
      detail: ownerConfirmed
        ? `Owner identity confirmed: ${ownerIdentity}.`
        : 'Explicit authenticated owner confirmation is required.',
      critical: true,
    },
    {
      id: 'real_broker_connection',
      name: 'REAL Broker Connection & Account Identity',
      passed: brokerConnected && hasCredentials && Boolean(controls.realMaskedAccountId),
      detail:
        brokerConnected && hasCredentials
          ? `Authenticated Exness Real MT5 connected (${controls.realMaskedAccountId}).`
          : !hasCredentials
            ? 'Missing authenticated Exness Real MT5 credentials (EXNESS_REAL_MT5_LOGIN / PASSWORD).'
            : `REAL broker bridge is DISCONNECTED (${controls.realMaskedAccountId}).`,
      critical: true,
    },
    {
      id: 'market_feed_health',
      name: 'Market Feed Health & Non-Proxy Pricing',
      passed: feedHealthy,
      detail: isProxy
        ? 'Market feed is PROXY DATA — NOT broker execution data.'
        : feedHealthy
          ? 'Live broker market feed is FRESH and validated.'
          : 'Market feed health check failed (not FRESH or unavailable).',
      critical: true,
    },
    {
      id: 'instrument_specs_reconciliation',
      name: 'Instrument Specs & Broker Reconciliation',
      passed: specsVerified && reconciliationFresh,
      detail:
        specsVerified && reconciliationFresh
          ? 'Exness instrument specifications verified and broker reconciliation is current.'
          : !specsVerified
            ? 'Active instrument specifications are not verified against live Exness Real MT5.'
            : 'Broker reconciliation timestamp is stale (>30 min).',
      critical: true,
    },
    {
      id: 'strategy_risk_controls',
      name: 'Strategy, Stop-Loss, Sizing & Emergency Stop',
      passed: strategyActive && emergencyClear && state.riskSettings.perTradeRiskPct > 0,
      detail: !emergencyClear
        ? 'Emergency Stop Lock is ACTIVE. Unlock Emergency Stop before opening REAL.'
        : strategyActive && state.riskSettings.perTradeRiskPct > 0
          ? `Strategy baseline loaded; mandatory SL & ${state.riskSettings.perTradeRiskPct}% per-trade sizing active.`
          : 'Strategy or position-sizing parameters incomplete.',
      critical: true,
    },
    {
      id: 'risk_ceiling_2pct',
      name: 'Immutable 2.0% Aggregate Open-Risk Ceiling',
      passed: aggregateRiskOk,
      detail: aggregateRiskOk
        ? `Aggregate open risk (${Math.max(controls.realAggregateRiskPct, realOpenRisk).toFixed(2)}%) + next trade (${state.riskSettings.perTradeRiskPct.toFixed(2)}%) stays within 2.0% ceiling.`
        : `Risk ceiling check failed: max combined risk is ${state.riskSettings.combinedOpenRiskMaxPct.toFixed(2)}% (limit 2.0%).`,
      critical: true,
    },
  ];

  const failed = checks.filter((c) => c.critical && !c.passed);
  const passed = failed.length === 0;
  return {
    passed,
    timestamp: nowIso,
    checks,
    rejectionReason: passed
      ? undefined
      : failed.map((c) => `${c.name}: ${c.detail}`).join(' | '),
  };
}

export function openRealEnvironment(
  state: AppStateSnapshot,
  input: ReadinessEvaluationInput & { realMoneyAcknowledged?: boolean },
  wsBroadcast?: (msg: unknown) => void
): { ok: boolean; readiness: RealOpeningReadinessResult; error?: string } {
  const controls = ensureEnvironmentControls(state);
  const prevStatus = controls.realStatus;
  const nowIso = new Date().toISOString();
  const ts = formatDualTimestamp(nowIso);
  const ownerIdentity = String(input.ownerIdentity || 'Owner (Private)').trim();

  if (!input.realMoneyAcknowledged) {
    const readiness = evaluateRealReadinessChecks(state, input);
    const reason = 'Owner did not acknowledge the REAL-money environment confirmation dialog.';
    appendAudit(
      state,
      'AUTH',
      'REAL_OPEN_REJECTED',
      `Prev: ${prevStatus} -> New: ${prevStatus} | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc} | Reason: ${reason}`,
      ownerIdentity
    );
    addNotification(
      state,
      {
        eventId: `REAL-OPEN-REJ-${Date.now()}`,
        eventType: 'REAL_READINESS_FAILED',
        title: 'REAL Open Rejected: Confirmation Required',
        message: reason,
        environment: 'REAL',
        brokerName: 'Exness Real (MT5)',
        maskedAccountId: controls.realMaskedAccountId,
        deliveryStatus: 'DELIVERED',
        metadata: { previousStatus: prevStatus, newStatus: prevStatus, configVersion: state.riskSettings.version },
      },
      wsBroadcast
    );
    return { ok: false, readiness, error: reason };
  }

  const readiness = evaluateRealReadinessChecks(state, input);
  if (!readiness.passed) {
    controls.realStatus = 'LOCKED';
    controls.realTradingAuthorized = false;
    state.account.realModeEnabled = false;
    const reason = readiness.rejectionReason || 'One or more mandatory REAL readiness checks failed.';
    appendAudit(
      state,
      'AUTH',
      'REAL_OPEN_REJECTED',
      `Prev: ${prevStatus} -> New: LOCKED | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc} | Checks Failed: ${reason}`,
      ownerIdentity
    );
    addNotification(
      state,
      {
        eventId: `REAL-READINESS-FAIL-${Date.now()}`,
        eventType: 'REAL_READINESS_FAILED',
        title: 'REAL Open Rejected: Readiness Checks Failed',
        message: reason,
        environment: 'REAL',
        brokerName: 'Exness Real (MT5)',
        maskedAccountId: controls.realMaskedAccountId,
        deliveryStatus: 'DELIVERED',
        metadata: {
          previousStatus: prevStatus,
          newStatus: 'LOCKED',
          configVersion: state.riskSettings.version,
          checks: readiness.checks,
        },
      },
      wsBroadcast
    );
    return { ok: false, readiness, error: reason };
  }

  // Opening REAL NEVER automatically authorizes trading.
  controls.realStatus = 'OPEN';
  controls.realTradingAuthorized = false;
  state.account.realModeEnabled = false;
  controls.lockReason = undefined;
  controls.lastReconciliationAt = nowIso;

  appendAudit(
    state,
    'AUTH',
    'REAL_ENVIRONMENT_OPENED',
    `Prev: ${prevStatus} -> New: OPEN | Trading Auth: DISABLED (separate authorization required) | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc}`,
    ownerIdentity
  );
  addNotification(
    state,
    {
      eventId: `REAL-OPEN-${Date.now()}`,
      eventType: 'REAL_ENVIRONMENT_OPENED',
      title: 'REAL Environment Opened (Trading Disabled)',
      message: `All readiness checks passed. REAL trading authorization remains DISABLED until explicitly authorized by ${ownerIdentity}.`,
      environment: 'REAL',
      brokerName: 'Exness Real (MT5)',
      maskedAccountId: controls.realMaskedAccountId,
      deliveryStatus: 'DELIVERED',
      metadata: {
        previousStatus: prevStatus,
        newStatus: 'OPEN',
        tradingAuthorized: false,
        configVersion: state.riskSettings.version,
      },
    },
    wsBroadcast
  );

  return { ok: true, readiness };
}

export function lockRealEnvironment(
  state: AppStateSnapshot,
  options: { reason?: string; ownerIdentity?: string } = {},
  wsBroadcast?: (msg: unknown) => void
) {
  const controls = ensureEnvironmentControls(state);
  const prevStatus = controls.realStatus;
  const prevAuth = controls.realTradingAuthorized;
  const nowIso = new Date().toISOString();
  const ts = formatDualTimestamp(nowIso);
  const ownerIdentity = String(options.ownerIdentity || 'Owner (Private)').trim();
  const reason = options.reason || 'Owner triggered LOCK REAL control.';

  // Immediately block all new REAL trade entries & revoke trading auth.
  controls.realStatus = 'LOCKED';
  controls.realTradingAuthorized = false;
  state.account.realModeEnabled = false;
  controls.lockedAt = nowIso;
  controls.lockReason = reason;
  // Reconcile outstanding orders/positions timestamp without silently closing existing positions.
  controls.lastReconciliationAt = nowIso;

  const openRealPositions = state.positions.filter(
    (p) => p.environment === 'REAL' && p.status === 'OPEN'
  ).length;
  controls.realOpenPositionsCount = openRealPositions;

  appendAudit(
    state,
    'AUTH',
    'REAL_ENVIRONMENT_LOCKED',
    `Prev: ${prevStatus} (Auth: ${prevAuth ? 'ENABLED' : 'DISABLED'}) -> New: LOCKED (Auth: DISABLED) | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc} | Pending entries cancelled where supported; ${openRealPositions} existing REAL position(s) preserved under approved management policy. Reason: ${reason}`,
    ownerIdentity
  );

  addNotification(
    state,
    {
      eventId: `REAL-LOCK-${Date.now()}`,
      eventType: 'REAL_ENVIRONMENT_LOCKED',
      title: 'REAL Environment LOCKED',
      message: `All new REAL entries blocked immediately. ${openRealPositions} existing position(s) continue to be monitored under approved management policy and were not silently closed. Reason: ${reason}`,
      environment: 'REAL',
      brokerName: 'Exness Real (MT5)',
      maskedAccountId: controls.realMaskedAccountId,
      deliveryStatus: 'DELIVERED',
      metadata: {
        previousStatus: prevStatus,
        newStatus: 'LOCKED',
        preservedOpenPositions: openRealPositions,
        configVersion: state.riskSettings.version,
      },
    },
    wsBroadcast
  );

  return controls;
}

export function setRealTradingAuthorization(
  state: AppStateSnapshot,
  options: {
    authorized: boolean;
    ownerConfirmed?: boolean;
    tradingAuthAcknowledged?: boolean;
    ownerIdentity?: string;
    realBrokerConnected?: boolean;
    realCredentialsConfigured?: boolean;
  },
  wsBroadcast?: (msg: unknown) => void
): { ok: boolean; error?: string } {
  const controls = ensureEnvironmentControls(state);
  const nowIso = new Date().toISOString();
  const ts = formatDualTimestamp(nowIso);
  const ownerIdentity = String(options.ownerIdentity || 'Owner (Private)').trim();

  if (!options.authorized) {
    const prevAuth = controls.realTradingAuthorized;
    controls.realTradingAuthorized = false;
    state.account.realModeEnabled = false;
    appendAudit(
      state,
      'AUTH',
      'REAL_TRADING_REVOKED',
      `Prev Auth: ${prevAuth ? 'ENABLED' : 'DISABLED'} -> New Auth: DISABLED | REAL Status: ${controls.realStatus} | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc}`,
      ownerIdentity
    );
    addNotification(
      state,
      {
        eventId: `REAL-AUTH-REVOKED-${Date.now()}`,
        eventType: 'REAL_TRADING_REVOKED',
        title: 'REAL Trading Authorization DISABLED',
        message: `Automated REAL order execution has been revoked by ${ownerIdentity}.`,
        environment: 'REAL',
        brokerName: 'Exness Real (MT5)',
        maskedAccountId: controls.realMaskedAccountId,
        deliveryStatus: 'DELIVERED',
        metadata: { configVersion: state.riskSettings.version },
      },
      wsBroadcast
    );
    return { ok: true };
  }

  // Attempting to ENABLE REAL trading authorization
  const brokerConnected =
    typeof options.realBrokerConnected === 'boolean'
      ? options.realBrokerConnected
      : controls.realBrokerConnected;
  const hasCredentials =
    typeof options.realCredentialsConfigured === 'boolean'
      ? options.realCredentialsConfigured
      : Boolean(process.env.EXNESS_REAL_MT5_LOGIN && process.env.EXNESS_REAL_MT5_PASSWORD);

  let rejectReason: string | null = null;
  if (controls.realStatus !== 'OPEN') {
    rejectReason = 'Cannot authorize REAL trading while REAL environment is LOCKED.';
  } else if (!options.ownerConfirmed || !options.tradingAuthAcknowledged) {
    rejectReason = 'Explicit separate REAL trading authorization confirmation is required.';
  } else if (state.autopilot.emergencyStopLocked) {
    rejectReason = 'Emergency Stop Lock is active.';
  } else if (!brokerConnected || !hasCredentials) {
    rejectReason = 'Authenticated Exness Real MT5 broker session is required.';
  } else if (state.riskSettings.combinedOpenRiskMaxPct > 2.0 || controls.realAggregateRiskPct >= 2.0) {
    rejectReason = 'Immutable 2.0% aggregate open-risk ceiling cannot be exceeded.';
  }

  if (rejectReason) {
    controls.realTradingAuthorized = false;
    state.account.realModeEnabled = false;
    appendAudit(
      state,
      'AUTH',
      'REAL_TRADING_AUTH_REJECTED',
      `REAL Status: ${controls.realStatus} | Auth: DISABLED | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc} | Reason: ${rejectReason}`,
      ownerIdentity
    );
    addNotification(
      state,
      {
        eventId: `REAL-AUTH-REJ-${Date.now()}`,
        eventType: 'REAL_READINESS_FAILED',
        title: 'REAL Trading Authorization Rejected',
        message: rejectReason,
        environment: 'REAL',
        brokerName: 'Exness Real (MT5)',
        maskedAccountId: controls.realMaskedAccountId,
        deliveryStatus: 'DELIVERED',
        metadata: { configVersion: state.riskSettings.version },
      },
      wsBroadcast
    );
    return { ok: false, error: rejectReason };
  }

  controls.realTradingAuthorized = true;
  state.account.realModeEnabled = true;
  appendAudit(
    state,
    'AUTH',
    'REAL_TRADING_AUTHORIZED',
    `Prev Auth: DISABLED -> New Auth: ENABLED | REAL Status: OPEN | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc}`,
    ownerIdentity
  );
  addNotification(
    state,
    {
      eventId: `REAL-AUTH-ON-${Date.now()}`,
      eventType: 'REAL_TRADING_AUTHORIZED',
      title: 'REAL Trading Authorization ENABLED',
      message: `${ownerIdentity} explicitly authorized automated REAL order execution. Immutable 2.0% risk ceiling remains enforced.`,
      environment: 'REAL',
      brokerName: 'Exness Real (MT5)',
      maskedAccountId: controls.realMaskedAccountId,
      deliveryStatus: 'DELIVERED',
      metadata: { configVersion: state.riskSettings.version },
    },
    wsBroadcast
  );

  return { ok: true };
}

export function toggleDemoEnvironment(
  state: AppStateSnapshot,
  status: EnvironmentControlStatus,
  options: { reason?: string; ownerIdentity?: string } = {},
  wsBroadcast?: (msg: unknown) => void
) {
  const controls = ensureEnvironmentControls(state);
  const prevStatus = controls.demoStatus;
  const nowIso = new Date().toISOString();
  const ts = formatDualTimestamp(nowIso);
  const ownerIdentity = String(options.ownerIdentity || 'Owner (Private)').trim();

  // STRICT ISOLATION: DEMO controls NEVER modify REAL status or authorization.
  controls.demoStatus = status;

  appendAudit(
    state,
    'AUTOPILOT',
    `DEMO_ENVIRONMENT_${status}`,
    `Prev DEMO: ${prevStatus} -> New DEMO: ${status} | REAL untouched (${controls.realStatus}) | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc}${options.reason ? ` | Reason: ${options.reason}` : ''}`,
    ownerIdentity
  );
  addNotification(
    state,
    {
      eventId: `DEMO-ENV-${status}-${Date.now()}`,
      eventType: 'DEMO_ENVIRONMENT_TOGGLED',
      title: `DEMO Environment ${status}`,
      message:
        status === 'LOCKED'
          ? 'DEMO new entries paused. REAL environment status unchanged.'
          : 'DEMO environment opened for paper trading evaluation. REAL environment status unchanged.',
      environment: 'DEMO',
      brokerName: 'Exness Demo',
      maskedAccountId: state.account.maskedAccountId,
      deliveryStatus: 'DELIVERED',
      metadata: {
        previousStatus: prevStatus,
        newStatus: status,
        realStatusUntouched: controls.realStatus,
        configVersion: state.riskSettings.version,
      },
    },
    wsBroadcast
  );

  return controls;
}

export function applyEmergencyStop(
  state: AppStateSnapshot,
  locked: boolean,
  options: { reason?: string; ownerIdentity?: string } = {},
  wsBroadcast?: (msg: unknown) => void
) {
  const controls = ensureEnvironmentControls(state);
  const nowIso = new Date().toISOString();
  const ts = formatDualTimestamp(nowIso);
  const ownerIdentity = String(options.ownerIdentity || 'Owner (Private)').trim();

  state.autopilot.emergencyStopLocked = locked;

  if (locked) {
    const reason = options.reason || 'Owner triggered Emergency Stop Lock.';
    state.autopilot.newEntriesEnabled = false;
    state.autopilot.lockReason = reason;

    // Immediately lock REAL and revoke trading auth as well.
    const prevRealStatus = controls.realStatus;
    controls.realStatus = 'LOCKED';
    controls.realTradingAuthorized = false;
    state.account.realModeEnabled = false;
    controls.lockedAt = nowIso;
    controls.lockReason = `Emergency Stop activated: ${reason}`;

    appendAudit(
      state,
      'AUTOPILOT',
      'EMERGENCY_STOP_LOCKED',
      `Emergency Stop ACTIVE | REAL: ${prevRealStatus} -> LOCKED | Auth: DISABLED | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc} | Reason: ${reason}`,
      ownerIdentity
    );
    addNotification(
      state,
      {
        eventId: `EMERGENCY-STOP-DEMO-${Date.now()}`,
        eventType: 'EMERGENCY_STOP_ACTIVATED',
        title: 'EMERGENCY STOP ACTIVATED',
        message: 'All new robot entries blocked immediately. Existing positions remain monitored by safety guards.',
        environment: 'DEMO',
        brokerName: 'Exness Demo',
        maskedAccountId: state.account.maskedAccountId,
        deliveryStatus: 'DELIVERED',
        metadata: { configVersion: state.riskSettings.version },
      },
      wsBroadcast
    );
    addNotification(
      state,
      {
        eventId: `EMERGENCY-STOP-REAL-${Date.now()}`,
        eventType: 'EMERGENCY_STOP_ACTIVATED',
        title: 'EMERGENCY STOP ACTIVATED (REAL LOCKED)',
        message: 'REAL environment forcibly LOCKED and trading authorization DISABLED. Existing positions preserved.',
        environment: 'REAL',
        brokerName: 'Exness Real (MT5)',
        maskedAccountId: controls.realMaskedAccountId,
        deliveryStatus: 'DELIVERED',
        metadata: { previousStatus: prevRealStatus, newStatus: 'LOCKED', configVersion: state.riskSettings.version },
      },
      wsBroadcast
    );
  } else {
    state.autopilot.lockReason = undefined;
    // IMPORTANT: Clearing Emergency Stop must NEVER auto-unlock REAL!
    appendAudit(
      state,
      'AUTOPILOT',
      'EMERGENCY_STOP_CLEARED',
      `Emergency Stop CLEARED | REAL remains ${controls.realStatus} (requires explicit re-confirmation) | Owner: ${ownerIdentity} | Config v${state.riskSettings.version} | NY: ${ts.ny} | UTC: ${ts.utc}`,
      ownerIdentity
    );
  }

  return controls;
}
