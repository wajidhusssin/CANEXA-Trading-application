import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Unplug,
  XCircle,
} from 'lucide-react';
import type { ExnessDirectStatusSnapshot, ExnessDirectStepResult } from '../types/cabnexa';

interface ExnessDirectPanelProps {
  onAuthInvalidated: (nextState: 'LOCKED' | 'UNCONFIGURED') => void;
}

export const ExnessDirectPanel: React.FC<ExnessDirectPanelProps> = ({ onAuthInvalidated }) => {
  const [snapshot, setSnapshot] = useState<ExnessDirectStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);

  const fetchStatus = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await fetch('/api/exness-direct/status', { credentials: 'same-origin' });
        if (res.status === 503) {
          onAuthInvalidated('UNCONFIGURED');
          return;
        }
        if (res.status === 401 || res.status === 403) {
          onAuthInvalidated('LOCKED');
          return;
        }
        if (!res.ok) {
          throw new Error('Unable to load Exness Direct API status.');
        }
        const data = (await res.json()) as ExnessDirectStatusSnapshot;
        setSnapshot(data);
        setPanelError(null);
      } catch (err) {
        if (!silent) {
          setPanelError(
            err instanceof Error ? err.message : 'Unable to load Exness Direct API status.'
          );
        }
      } finally {
        setLoading(false);
      }
    },
    [onAuthInvalidated]
  );

  useEffect(() => {
    void fetchStatus(false);
  }, [fetchStatus]);

  const handleVerify = async () => {
    setPanelError(null);
    setVerifying(true);
    try {
      const res = await fetch('/api/exness-direct/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CABNEXA-CSRF': '1',
        },
        credentials: 'same-origin',
        body: '{}',
      });
      if (res.status === 503) {
        onAuthInvalidated('UNCONFIGURED');
        return;
      }
      if (res.status === 401 || res.status === 403) {
        const body = (await res.json().catch(() => null)) as {
          snapshot?: ExnessDirectStatusSnapshot;
          error?: string;
        } | null;
        if (body?.snapshot) {
          setSnapshot(body.snapshot);
          return;
        }
        onAuthInvalidated('LOCKED');
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        snapshot?: ExnessDirectStatusSnapshot;
      };
      if (data.snapshot) {
        setSnapshot(data.snapshot);
      } else if (data.error) {
        setPanelError(data.error);
      }
    } catch (err) {
      setPanelError(
        err instanceof Error ? `Verification request failed: ${err.message}` : 'Verification failed.'
      );
    } finally {
      setVerifying(false);
    }
  };

  const handleDisconnect = async () => {
    setPanelError(null);
    setDisconnecting(true);
    try {
      const res = await fetch('/api/exness-direct/disconnect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CABNEXA-CSRF': '1',
        },
        credentials: 'same-origin',
        body: '{}',
      });
      if (res.status === 503) {
        onAuthInvalidated('UNCONFIGURED');
        return;
      }
      if (res.status === 401 || res.status === 403) {
        onAuthInvalidated('LOCKED');
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        snapshot?: ExnessDirectStatusSnapshot;
      };
      if (data.snapshot) {
        setSnapshot(data.snapshot);
      } else if (data.error) {
        setPanelError(data.error);
      }
    } catch (err) {
      setPanelError(
        err instanceof Error ? `Disconnect failed: ${err.message}` : 'Disconnect failed.'
      );
    } finally {
      setDisconnecting(false);
    }
  };

  const statusClasses = (status?: ExnessDirectStatusSnapshot['status']) => {
    switch (status) {
      case 'CONNECTED':
        return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40';
      case 'CONNECTING':
        return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40';
      case 'BLOCKED':
      case 'ERROR':
        return 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/40';
      case 'GATEWAY_NOT_CONFIGURED':
        return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40';
      default:
        return 'bg-slate-200/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700';
    }
  };

  const stepIcon = (stepStatus: ExnessDirectStepResult['status']) => {
    if (stepStatus === 'PASSED') {
      return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />;
    }
    if (stepStatus === 'BLOCKED' || stepStatus === 'FAILED') {
      return <XCircle className="w-3.5 h-3.5 text-red-500 shrink-0 mt-0.5" />;
    }
    return <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />;
  };

  const formatMoney = (value: number | null | undefined, currency: string | null | undefined) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'Unavailable';
    return `${currency ?? 'USD'} ${value.toFixed(2)}`;
  };

  const displayStatus = verifying
    ? 'Connecting'
    : loading
      ? 'Checking...'
      : (snapshot?.statusLabel ?? 'Not Configured');

  const verifyDisabled = verifying || disconnecting || Boolean(snapshot?.cloudflareBlocked);

  return (
    <section className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
        <div>
          <div className="text-[11px] font-mono uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Native Exness Trader API · Phase 2
          </div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white mt-0.5 flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-emerald-500 shrink-0" />
            <span>Exness Direct API (Read-Only · DEMO)</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 max-w-3xl">
            Signed Ed25519 read-only connector executed exclusively on the server. Discovers the
            account Access Point dynamically, enforces{' '}
            <code className="font-mono px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
              is_demo === true
            </code>
            , and never issues trading or account-mutation requests.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="px-2 py-0.5 rounded border border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300 text-[11px] font-mono font-semibold">
            {snapshot?.permission ?? 'READ-ONLY'}
          </span>
          <span
            className={`px-2.5 py-0.5 rounded border text-[11px] font-mono font-semibold ${statusClasses(
              verifying ? 'CONNECTING' : snapshot?.status
            )}`}
          >
            {displayStatus}
          </span>
        </div>
      </div>

      {/* Strict Notice for Missing Gateway URL */}
      {snapshot && !snapshot.gatewayConfigured && (
        <div className="p-3 rounded-md border border-amber-500/40 bg-amber-500/10 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div>
            <strong>Gateway URL Not Configured.</strong> Configure{' '}
            <code className="font-mono px-1 py-0.5 rounded bg-amber-500/15">
              EXN_DISCOVERY_BASE_URL
            </code>{' '}
            in server environment secrets. No default hostname is assumed and no network request
            will be sent until it is provided.
          </div>
        </div>
      )}

      {/* Cloudflare 1010 Lockout Notice */}
      {snapshot?.cloudflareBlocked && (
        <div className="p-3 rounded-md border border-red-500/40 bg-red-500/10 text-xs text-red-700 dark:text-red-300 flex items-start gap-2.5">
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <strong>Cloudflare Error 1010 Detected — Retries Paused.</strong> Repeated verification
            requests are locked to avoid escalation. Confirm gateway access rules, then click{' '}
            <strong>Disconnect</strong> to clear the lockout before retrying.
          </div>
        </div>
      )}

      {/* Explicit Access Point Allowlist Required Notice */}
      {snapshot?.errorCode === 'ACCESS_POINT_ALLOWLIST_REQUIRED' &&
        snapshot.discoveredAccessPointHost && (
          <div className="p-3 rounded-md border border-amber-500/40 bg-amber-500/10 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2.5">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <div>
              <strong>ACCESS_POINT_ALLOWLIST_REQUIRED.</strong> Host discovery returned{' '}
              <code className="font-mono px-1 py-0.5 rounded bg-amber-500/15">
                {snapshot.discoveredAccessPointHost}
              </code>
              , which is not yet on the server-side{' '}
              <code className="font-mono px-1 py-0.5 rounded bg-amber-500/15">
                EXN_ALLOWED_ACCESS_POINT_HOSTS
              </code>{' '}
              allowlist. No account-scoped requests were sent. Add that exact hostname in server
              environment settings and re-run verification.
            </div>
          </div>
        )}

      {/* Sanitized Error / Feedback */}
      {(panelError ||
        (snapshot?.errorMessage &&
          snapshot.status !== 'GATEWAY_NOT_CONFIGURED' &&
          !snapshot.cloudflareBlocked &&
          snapshot.errorCode !== 'ACCESS_POINT_ALLOWLIST_REQUIRED')) && (
        <div className="p-3 rounded-md border border-red-500/40 bg-red-500/10 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{panelError ?? snapshot?.errorMessage}</span>
        </div>
      )}

      {/* Key Summary Metrics */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs font-mono">
        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">Broker / Env</div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white">
            {snapshot?.broker ?? 'Exness'} · {snapshot?.environment ?? 'DEMO'}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">Account (Masked)</div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white">
            {snapshot?.maskedAccountId ?? 'Not set'}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">Access Point Host</div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white truncate">
            {snapshot?.accessPointHost ?? 'Pending discovery'}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">
            Available Instruments
          </div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white">
            {snapshot?.availableInstrumentsCount !== null &&
            snapshot?.availableInstrumentsCount !== undefined
              ? snapshot.availableInstrumentsCount
              : 'Unavailable'}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">Currency</div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white">
            {snapshot?.currency ?? 'Unavailable'}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">Balance</div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white">
            {formatMoney(snapshot?.balance, snapshot?.currency)}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">Equity</div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white">
            {formatMoney(snapshot?.equity, snapshot?.currency)}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
          <div className="text-[10px] font-sans text-slate-500 uppercase">Used Margin</div>
          <div className="mt-1 font-semibold text-slate-900 dark:text-white">
            {formatMoney(snapshot?.usedMargin, snapshot?.currency)}
          </div>
        </div>
      </div>

      {/* Last Check & Safety Row */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 font-mono">
          <div className="text-[10px] font-sans text-slate-500 uppercase">
            Last Successful Connection Check
          </div>
          <div className="mt-1 text-slate-900 dark:text-slate-100">
            {snapshot?.lastConnectedNy ? (
              <div className="space-y-0.5">
                <div>{snapshot.lastConnectedNy}</div>
                <div className="text-[11px] text-slate-500">{snapshot.lastConnectedUtc}</div>
              </div>
            ) : (
              <span className="text-slate-500">Never verified</span>
            )}
          </div>
        </div>

        <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-start gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-slate-900 dark:text-white">
                Read-Only Guard Active
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                REAL stays {snapshot?.realLocked === false ? 'OPEN' : 'LOCKED'} · Real Trading Auth:{' '}
                {snapshot?.realTradingAuthorized ? 'ENABLED' : 'DISABLED'}
              </div>
            </div>
          </div>
          {snapshot?.apiLimits?.summary && (
            <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300 text-right">
              {snapshot.apiLimits.summary}
            </div>
          )}
        </div>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void handleVerify()}
          disabled={verifyDisabled}
          style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${verifying ? 'animate-spin' : ''}`} />
          <span>{verifying ? 'Verifying...' : 'Verify / Connect (Read-Only)'}</span>
        </button>

        <button
          type="button"
          onClick={() => void handleDisconnect()}
          disabled={verifying || disconnecting}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          <Unplug className="w-3.5 h-3.5" />
          <span>{disconnecting ? 'Disconnecting...' : 'Disconnect'}</span>
        </button>

        <button
          type="button"
          onClick={() => void fetchStatus(true)}
          disabled={verifying || disconnecting}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          <span>Refresh</span>
        </button>
      </div>

      {/* Environment Variable Readiness & Connection Steps */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 pt-2 border-t border-slate-200 dark:border-slate-800">
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-900 dark:text-white">
            Server Environment Readiness
          </h3>
          <div className="space-y-1.5">
            {(snapshot?.configItems ?? []).map((item) => (
              <div
                key={item.envVar}
                className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 text-xs flex items-start gap-2"
              >
                {item.configured ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
                ) : item.required ? (
                  <XCircle className="w-3.5 h-3.5 text-red-500 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                    {item.envVar}
                  </div>
                  <div className="text-[11px] text-slate-600 dark:text-slate-400">{item.detail}</div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-900 dark:text-white">
            Connection Verification Sequence
          </h3>
          {snapshot?.steps && snapshot.steps.length > 0 ? (
            <div className="space-y-1.5">
              {snapshot.steps.map((step) => (
                <div
                  key={step.step}
                  className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 text-xs flex items-start gap-2"
                >
                  {stepIcon(step.status)}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {step.label}
                      </span>
                      <span className="text-[10px] font-mono uppercase text-slate-500 shrink-0">
                        {step.status}
                        {step.httpStatus !== null ? ` · ${step.httpStatus}` : ''}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                      {step.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="p-3 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/30 text-xs text-slate-500">
              No verification run yet in this server session. Click{' '}
              <strong>Verify / Connect (Read-Only)</strong> once server environment variables are
              configured.
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
