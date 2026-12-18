import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Lock,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Unlock,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AppStateSnapshot,
  EnvironmentControlStatus,
  RealOpeningReadinessResult,
} from '../types/cabnexa';
import { formatNyDateTime, formatUtcHms } from '../utils/timezone';

interface EnvironmentControlsPanelProps {
  state: AppStateSnapshot;
  onToggleDemoStatus: (status: EnvironmentControlStatus) => Promise<void>;
  onCheckRealReadiness: (ownerIdentity?: string) => Promise<RealOpeningReadinessResult | null>;
  onOpenReal: (payload: {
    ownerConfirmed: boolean;
    realMoneyAcknowledged: boolean;
    ownerIdentity: string;
  }) => Promise<{ ok: boolean; error?: string; readiness?: RealOpeningReadinessResult }>;
  onLockReal: (reason?: string) => Promise<void>;
  onSetRealTradingAuth: (payload: {
    authorized: boolean;
    ownerConfirmed?: boolean;
    tradingAuthAcknowledged?: boolean;
    ownerIdentity?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
}

export const EnvironmentControlsPanel: React.FC<EnvironmentControlsPanelProps> = ({
  state,
  onToggleDemoStatus,
  onCheckRealReadiness,
  onOpenReal,
  onLockReal,
  onSetRealTradingAuth,
}) => {
  const { account, autopilot, riskSettings, positions, environmentControls } = state;
  const controls = environmentControls ?? {
    demoStatus: 'OPEN' as const,
    realStatus: 'LOCKED' as const,
    realTradingAuthorized: false,
    realBrokerConnected: false,
    realBrokerStatus: 'DISCONNECTED' as const,
    realMaskedAccountId: 'EXN-REAL-••••9012',
    realBalance: 50000,
    realEquity: 50000,
    realFreeMargin: 50000,
    realOpenPositionsCount: 0,
    realAggregateRiskPct: 0,
    lastReconciliationAt: account.lastSyncAt,
  };

  const [busy, setBusy] = useState(false);
  const [openRealModal, setOpenRealModal] = useState(false);
  const [ownerIdentity, setOwnerIdentity] = useState('Owner (Private)');
  const [realMoneyAck, setRealMoneyAck] = useState(false);
  const [readiness, setReadiness] = useState<RealOpeningReadinessResult | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);

  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authAck, setAuthAck] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const demoOpenPositions = positions.filter((p) => p.status === 'OPEN' && p.environment === 'DEMO');
  const demoOpenRiskPct = demoOpenPositions.reduce((s, p) => s + p.openRiskPct, 0);

  const realOpenPositions = positions.filter((p) => p.status === 'OPEN' && p.environment === 'REAL');
  const realOpenRiskPct = Math.max(
    controls.realAggregateRiskPct,
    realOpenPositions.reduce((s, p) => s + p.openRiskPct, 0)
  );

  const handleLaunchOpenRealModal = async () => {
    setOpenError(null);
    setRealMoneyAck(false);
    setOpenRealModal(true);
    setBusy(true);
    try {
      const res = await onCheckRealReadiness(ownerIdentity);
      if (res) setReadiness(res);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmOpenReal = async () => {
    setOpenError(null);
    setBusy(true);
    try {
      const result = await onOpenReal({
        ownerConfirmed: true,
        realMoneyAcknowledged: realMoneyAck,
        ownerIdentity,
      });
      if (result.readiness) setReadiness(result.readiness);
      if (result.ok) {
        setOpenRealModal(false);
      } else {
        setOpenError(result.error || 'Opening REAL rejected because readiness checks failed.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRealTradingAuth = async () => {
    setAuthError(null);
    setBusy(true);
    try {
      const result = await onSetRealTradingAuth({
        authorized: true,
        ownerConfirmed: true,
        tradingAuthAcknowledged: authAck,
        ownerIdentity,
      });
      if (result.ok) {
        setAuthModalOpen(false);
        setAuthAck(false);
      } else {
        setAuthError(result.error || 'REAL trading authorization rejected.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLockReal = async () => {
    setBusy(true);
    try {
      await onLockReal('Owner triggered LOCK REAL from Owner Console.');
    } finally {
      setBusy(false);
    }
  };

  const handleDemoToggle = async () => {
    setBusy(true);
    try {
      await onToggleDemoStatus(controls.demoStatus === 'OPEN' ? 'LOCKED' : 'OPEN');
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeAuth = async () => {
    setBusy(true);
    try {
      await onSetRealTradingAuth({ authorized: false, ownerIdentity });
    } finally {
      setBusy(false);
    }
  };

  const marketFeedHealthy =
    account.gatewayStatus === 'Healthy' && account.exnessBridgeConnected;

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Shield className="w-4 h-4 text-amber-500" />
            <span>Environment Open / Lock Controls (Owner Console)</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Independent DEMO and REAL lifecycle locks. REAL always defaults to LOCKED on startup or restart; opening REAL never authorizes live order execution.
          </p>
        </div>
        <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
          Config v{riskSettings.version} · Risk Ceiling: {riskSettings.combinedOpenRiskMaxPct.toFixed(1)}% (Immutable)
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* DEMO Environment Control Card */}
        <div className="p-5 rounded-lg bg-white dark:bg-[#111827] border-2 border-blue-200 dark:border-blue-900/70 space-y-4 text-xs">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded bg-blue-600 text-white font-mono text-[10px] font-bold">
                  DEMO
                </span>
                <span className="font-semibold text-slate-900 dark:text-white text-sm">
                  Exness Demo Environment
                </span>
              </div>
              <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                Account: {account.maskedAccountId} · Isolated from REAL
              </div>
            </div>
            <span
              className={`px-2.5 py-1 rounded-md font-mono text-[11px] font-bold flex items-center gap-1.5 ${
                controls.demoStatus === 'OPEN'
                  ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800'
                  : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-700'
              }`}
            >
              {controls.demoStatus === 'OPEN' ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
              <span>DEMO: {controls.demoStatus}</span>
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3 pt-1">
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Demo Bridge</div>
              <div className={`font-mono font-semibold ${account.exnessBridgeConnected ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}`}>
                {account.exnessBridgeStatus}
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Market Observation</div>
              <div className="font-mono font-semibold text-slate-900 dark:text-slate-200">
                {account.gatewayStatus}
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Equity / Free Margin</div>
              <div className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                ${account.equity.toFixed(0)} / ${account.freeMargin.toFixed(0)}
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Open Positions / Risk</div>
              <div className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                {demoOpenPositions.length} · {demoOpenRiskPct.toFixed(2)}% / 2.0%
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
            <span className="text-[11px] text-slate-500">
              DEMO controls never affect REAL status.
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={handleDemoToggle}
              className={`px-3.5 py-1.5 rounded-md font-semibold text-xs flex items-center gap-1.5 transition-colors disabled:opacity-50 ${
                controls.demoStatus === 'OPEN'
                  ? 'border border-blue-300 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/40'
                  : 'bg-blue-600 text-white hover:bg-blue-700'
              }`}
            >
              {controls.demoStatus === 'OPEN' ? (
                <>
                  <Lock className="w-3.5 h-3.5" />
                  <span>LOCK DEMO</span>
                </>
              ) : (
                <>
                  <Unlock className="w-3.5 h-3.5" />
                  <span>OPEN DEMO</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* REAL Environment Control Card */}
        <div
          className={`p-5 rounded-lg bg-white dark:bg-[#111827] border-2 space-y-4 text-xs ${
            controls.realStatus === 'OPEN'
              ? 'border-red-500 dark:border-red-600'
              : 'border-amber-300 dark:border-amber-800/80'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded bg-amber-600 text-white font-mono text-[10px] font-bold flex items-center gap-1">
                  <Shield className="w-3 h-3" />
                  <span>REAL</span>
                </span>
                <span className="font-semibold text-slate-900 dark:text-white text-sm">
                  Exness Real Environment
                </span>
              </div>
              <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                Account: {controls.realMaskedAccountId} · Real Capital Protection
              </div>
            </div>
            <span
              className={`px-2.5 py-1 rounded-md font-mono text-[11px] font-bold flex items-center gap-1.5 ${
                controls.realStatus === 'OPEN'
                  ? 'bg-red-600 text-white'
                  : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
              }`}
            >
              {controls.realStatus === 'OPEN' ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
              <span>REAL: {controls.realStatus}</span>
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3 pt-1">
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">REAL Broker Connection</div>
              <div className={`font-mono font-semibold ${controls.realBrokerConnected ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-500'}`}>
                {controls.realBrokerStatus}
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">REAL Trading Authorization</div>
              <div className={`font-mono font-bold ${controls.realTradingAuthorized ? 'text-red-600 dark:text-red-400' : 'text-slate-600 dark:text-slate-400'}`}>
                {controls.realTradingAuthorized ? 'ENABLED' : 'DISABLED'}
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Market Feed Health</div>
              <div className={`font-mono font-semibold ${marketFeedHealthy ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                {marketFeedHealthy ? 'FRESH (VERIFIED)' : `${account.gatewayStatus.toUpperCase()} (UNVERIFIED)`}
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Equity / Available Margin</div>
              <div className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                ${controls.realEquity.toFixed(0)} / ${controls.realFreeMargin.toFixed(0)}
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Open Positions / Aggregate Risk</div>
              <div className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                {realOpenPositions.length} · {realOpenRiskPct.toFixed(2)}% / 2.0%
              </div>
            </div>
            <div className="p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] text-slate-500">Last Broker Reconciliation</div>
              <div className="font-mono text-[10px] text-slate-700 dark:text-slate-300 truncate" title={controls.lastReconciliationAt}>
                {formatNyDateTime(controls.lastReconciliationAt)} · {formatUtcHms(controls.lastReconciliationAt, true)}
              </div>
            </div>
          </div>

          {controls.lockReason && controls.realStatus === 'LOCKED' && (
            <div className="px-3 py-2 rounded bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/60 text-[11px] text-amber-900 dark:text-amber-200">
              <span className="font-semibold">Lock Reason: </span>
              {controls.lockReason}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
            <div className="flex items-center gap-2">
              {controls.realStatus === 'LOCKED' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleLaunchOpenRealModal}
                  className="px-3.5 py-1.5 rounded-md bg-amber-600 text-white font-semibold text-xs hover:bg-amber-700 flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Unlock className="w-3.5 h-3.5" />
                  <span>OPEN REAL</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleLockReal}
                  className="px-3.5 py-1.5 rounded-md bg-red-600 text-white font-semibold text-xs hover:bg-red-700 flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>LOCK REAL</span>
                </button>
              )}

              {controls.realStatus === 'OPEN' && !controls.realTradingAuthorized && (
                <button
                  type="button"
                  disabled={busy || autopilot.emergencyStopLocked}
                  onClick={() => {
                    setAuthError(null);
                    setAuthAck(false);
                    setAuthModalOpen(true);
                  }}
                  className="px-3 py-1.5 rounded-md border border-red-400 text-red-700 dark:text-red-300 font-semibold text-xs hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50"
                >
                  Authorize REAL Trading
                </button>
              )}

              {controls.realTradingAuthorized && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRevokeAuth}
                  className="px-3 py-1.5 rounded-md border border-amber-400 text-amber-800 dark:text-amber-300 font-semibold text-xs hover:bg-amber-50 dark:hover:bg-amber-950/40 disabled:opacity-50"
                >
                  Revoke Trading Auth
                </button>
              )}
            </div>

            <span className="text-[10px] font-mono text-slate-500">
              Separate Auth Required
            </span>
          </div>
        </div>
      </div>

      {/* Confirmation Modal for OPEN REAL */}
      {openRealModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm">
          <div className="w-full max-w-xl rounded-xl bg-white dark:bg-[#111827] border-2 border-amber-500 shadow-2xl overflow-hidden text-xs">
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 bg-amber-50 dark:bg-amber-950/40 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200">
                <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
                <div>
                  <h3 className="text-sm font-bold">Confirm Opening REAL-Money Environment</h3>
                  <p className="text-[11px] opacity-90">
                    All mandatory readiness checks must pass before REAL can open.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOpenRealModal(false)}
                className="p-1.5 rounded hover:bg-amber-100 dark:hover:bg-amber-900/40"
                aria-label="Close confirmation modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-4 max-h-[65vh] overflow-y-auto">
              <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-800 dark:text-red-200 space-y-1">
                <div className="font-bold flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4" />
                  <span>REAL-MONEY ENVIRONMENT WARNING</span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  You are requesting to open the <strong>REAL-money Exness environment ({controls.realMaskedAccountId})</strong>.
                  Opening REAL does <strong>NOT</strong> automatically authorize automated order execution—a separate explicit authorization is required.
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="block font-medium text-slate-700 dark:text-slate-300">
                  Authenticated Owner Identity
                </label>
                <input
                  type="text"
                  value={ownerIdentity}
                  onChange={(e) => setOwnerIdentity(e.target.value)}
                  className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
                />
              </div>

              {/* Mandatory Readiness Checks */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900 dark:text-white">
                    Mandatory Pre-Open Readiness Checks
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const res = await onCheckRealReadiness(ownerIdentity);
                        if (res) setReadiness(res);
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-mono text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${busy ? 'animate-spin' : ''}`} />
                    <span>Re-check</span>
                  </button>
                </div>

                {!readiness ? (
                  <div className="p-3 rounded border border-slate-200 dark:border-slate-800 text-slate-500 font-mono text-[11px]">
                    Evaluating live broker, feed, risk, and reconciliation gates...
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {readiness.checks.map((check) => (
                      <div
                        key={check.id}
                        className={`p-2.5 rounded border flex items-start gap-2 ${
                          check.passed
                            ? 'bg-emerald-50/60 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900/60'
                            : 'bg-red-50/70 dark:bg-red-950/25 border-red-200 dark:border-red-900/60'
                        }`}
                      >
                        {check.passed ? (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                        ) : (
                          <XCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-900 dark:text-white">
                            {check.name}
                          </div>
                          <div className="text-[11px] text-slate-600 dark:text-slate-300">
                            {check.detail}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <label className="flex items-start gap-2 p-3 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 cursor-pointer">
                <input
                  type="checkbox"
                  checked={realMoneyAck}
                  onChange={(e) => setRealMoneyAck(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-amber-600 rounded"
                />
                <span className="text-[11px] text-slate-700 dark:text-slate-300 leading-relaxed">
                  I confirm I am the authenticated owner and understand this opens the <strong>REAL-money environment</strong>. I understand automated execution stays disabled until I grant separate REAL Trading Authorization.
                </span>
              </label>

              {openError && (
                <div className="p-3 rounded border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 text-[11px]">
                  <strong>Request Rejected:</strong> {openError}
                </div>
              )}
            </div>

            <div className="p-4 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2 bg-slate-50 dark:bg-slate-900/60">
              <button
                type="button"
                onClick={() => setOpenRealModal(false)}
                className="px-3.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-medium"
              >
                Cancel (Keep LOCKED)
              </button>
              <button
                type="button"
                disabled={busy || !realMoneyAck}
                onClick={handleConfirmOpenReal}
                className="px-4 py-1.5 rounded-md bg-amber-600 text-white font-semibold hover:bg-amber-700 disabled:opacity-50"
              >
                {busy ? 'Verifying...' : 'Confirm & Attempt OPEN REAL'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Separate REAL Trading Authorization Modal */}
      {authModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-[#111827] border-2 border-red-600 shadow-2xl overflow-hidden text-xs">
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 bg-red-50 dark:bg-red-950/40 flex items-center justify-between">
              <div className="flex items-center gap-2 text-red-800 dark:text-red-200 font-bold text-sm">
                <ShieldCheck className="w-5 h-5 text-red-600" />
                <span>Separate REAL Trading Authorization</span>
              </div>
              <button type="button" onClick={() => setAuthModalOpen(false)} aria-label="Close modal">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <p className="text-slate-700 dark:text-slate-300 leading-relaxed text-[11px]">
                Enabling REAL trading authorization permits automated order execution on <strong>{controls.realMaskedAccountId}</strong> subject to mandatory stop-loss rules and the immutable <strong>2.0% aggregate open-risk ceiling</strong>.
              </p>
              <label className="flex items-start gap-2 p-3 rounded border border-red-200 dark:border-red-900 bg-red-50/40 dark:bg-red-950/20 cursor-pointer">
                <input
                  type="checkbox"
                  checked={authAck}
                  onChange={(e) => setAuthAck(e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-red-600 rounded"
                />
                <span className="text-[11px] text-slate-800 dark:text-slate-200">
                  I explicitly authorize live REAL-money automated order execution on this account.
                </span>
              </label>
              {authError && (
                <div className="p-2.5 rounded bg-red-50 dark:bg-red-950/40 border border-red-300 dark:border-red-900 text-red-700 dark:text-red-300 text-[11px]">
                  {authError}
                </div>
              )}
            </div>
            <div className="p-3 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2 bg-slate-50 dark:bg-slate-900/60">
              <button
                type="button"
                onClick={() => setAuthModalOpen(false)}
                className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy || !authAck}
                onClick={handleConfirmRealTradingAuth}
                className="px-3.5 py-1.5 rounded bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
              >
                Authorize REAL Trading
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
