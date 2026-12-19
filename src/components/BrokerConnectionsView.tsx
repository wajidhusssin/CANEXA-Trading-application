import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  Plug,
  PlugZap,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  AppStateSnapshot,
  BrokerConnectionSnapshot,
  BrokerConnectionsResponse,
  EnvironmentMode,
  NavSection,
} from '../types/cabnexa';
import { ExnessDirectPanel } from './ExnessDirectPanel';

interface BrokerConnectionsViewProps {
  state: AppStateSnapshot;
  onRefreshState: () => Promise<void>;
  onNavigate: (section: NavSection) => void;
}

export const BrokerConnectionsView: React.FC<BrokerConnectionsViewProps> = ({
  state,
  onRefreshState,
  onNavigate,
}) => {
  const [selectedEnv, setSelectedEnv] = useState<EnvironmentMode>('DEMO');
  const [connections, setConnections] = useState<BrokerConnectionsResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  // Separate form state per environment so DEMO and REAL entries never bleed across
  const [demoLogin, setDemoLogin] = useState('');
  const [demoPassword, setDemoPassword] = useState('');
  const [demoServer, setDemoServer] = useState('Exness-MT5Trial');

  const [realLogin, setRealLogin] = useState('');
  const [realPassword, setRealPassword] = useState('');
  const [realServer, setRealServer] = useState('Exness-MT5Real');

  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [creatingTerminalSession, setCreatingTerminalSession] = useState(false);
  const [terminalSessionId, setTerminalSessionId] = useState<string | null>(null);
  const [terminalInstruments, setTerminalInstruments] = useState<Array<{ instrumentId: string; requestedLabel: string; brokerSymbol: string }>>([]);
  const [ownerAuthState, setOwnerAuthState] = useState<
    'CHECKING' | 'UNCONFIGURED' | 'LOCKED' | 'AUTHENTICATED'
  >('CHECKING');
  const [ownerTokenInput, setOwnerTokenInput] = useState('');
  const [ownerAuthSubmitting, setOwnerAuthSubmitting] = useState(false);
  const [ownerAuthError, setOwnerAuthError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'error' | 'info' | 'success';
    text: string;
    missing?: string[];
  } | null>(null);

  const loadConnections = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);
    try {
      const res = await fetch('/api/broker-connections', { credentials: 'same-origin' });
      if (res.status === 503) {
        setOwnerAuthState('UNCONFIGURED');
        setConnections(null);
        return;
      }
      if (res.status === 401 || res.status === 403) {
        // Distinguish unconfigured vs locked cleanly via auth-status
        const statusRes = await fetch('/api/owner/auth-status', { credentials: 'same-origin' });
        if (statusRes.ok) {
          const st = (await statusRes.json()) as { configured?: boolean; authenticated?: boolean };
          setOwnerAuthState(st.configured ? 'LOCKED' : 'UNCONFIGURED');
        } else {
          setOwnerAuthState('LOCKED');
        }
        setConnections(null);
        return;
      }
      if (!res.ok) throw new Error('Failed to load broker connection status.');
      const data = (await res.json()) as BrokerConnectionsResponse;
      setOwnerAuthState('AUTHENTICATED');
      setConnections(data);
    } catch (err) {
      if (!silent) {
        setFeedback({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Unable to fetch broker connections.',
        });
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadConnections(false);
    const id = window.setInterval(() => {
      if (ownerAuthState === 'AUTHENTICATED') {
        void loadConnections(true);
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [loadConnections, ownerAuthState]);

  const handleOwnerUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setOwnerAuthError(null);
    setOwnerAuthSubmitting(true);
    const candidate = ownerTokenInput;
    setOwnerTokenInput('');
    try {
      const res = await fetch('/api/owner/session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CABNEXA-CSRF': '1',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ token: candidate }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        if (res.status === 503) setOwnerAuthState('UNCONFIGURED');
        setOwnerAuthError(data.error || 'Owner authentication failed.');
        return;
      }
      setOwnerAuthState('AUTHENTICATED');
      setFeedback(null);
      await loadConnections(false);
    } catch (err) {
      setOwnerAuthError(
        err instanceof Error ? `Authentication failed: ${err.message}` : 'Authentication failed.'
      );
    } finally {
      setOwnerAuthSubmitting(false);
    }
  };

  const handleOwnerLock = async () => {
    try {
      await fetch('/api/owner/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CABNEXA-CSRF': '1',
        },
        credentials: 'same-origin',
        body: '{}',
      });
    } finally {
      setConnections(null);
      setOwnerAuthState('LOCKED');
      setDemoPassword('');
      setRealPassword('');
      setShowPassword(false);
      setTerminalSessionId(null);
      setTerminalInstruments([]);
      setFeedback(null);
    }
  };

  const activeLogin = selectedEnv === 'DEMO' ? demoLogin : realLogin;
  const activePassword = selectedEnv === 'DEMO' ? demoPassword : realPassword;
  const activeServer = selectedEnv === 'DEMO' ? demoServer : realServer;

  const setActiveLogin = (v: string) =>
    selectedEnv === 'DEMO' ? setDemoLogin(v) : setRealLogin(v);
  const setActivePassword = (v: string) =>
    selectedEnv === 'DEMO' ? setDemoPassword(v) : setRealPassword(v);
  const setActiveServer = (v: string) =>
    selectedEnv === 'DEMO' ? setDemoServer(v) : setRealServer(v);

  const activeSnap: BrokerConnectionSnapshot | null = connections
    ? selectedEnv === 'DEMO'
      ? connections.demo
      : connections.real
    : null;

  const handleCreateTerminalSession = async () => {
    setFeedback(null);
    setCreatingTerminalSession(true);
    setTerminalSessionId(null);
    try {
      const res = await fetch('/api/broker-connections/terminal-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CABNEXA-CSRF': '1',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ environment: 'DEMO' }),
      });
      const data = (await res.json()) as { ok?: boolean; sessionId?: string; instruments?: Array<{ instrumentId: string; requestedLabel: string; brokerSymbol: string }>; error?: string; missingInfrastructure?: string[] };
      if (!res.ok || !data.ok || !data.sessionId) {
        setFeedback({
          kind: 'error',
          text: data.error || 'Unable to create the DEMO terminal session.',
          missing: data.missingInfrastructure,
        });
        return;
      }
      setTerminalSessionId(data.sessionId);
      setTerminalInstruments(data.instruments ?? []);
      setSelectedEnv('DEMO');
      setFeedback({
        kind: 'success',
        text: 'DEMO terminal session created. Configure the MT5 Expert Advisor with this session ID and the backend bridge token.',
      });
      await loadConnections(true);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Unable to create the DEMO terminal session.',
      });
    } finally {
      setCreatingTerminalSession(false);
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/broker-connections/connect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CABNEXA-CSRF': '1',
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          environment: selectedEnv,
          login: activeLogin.trim(),
          password: activePassword,
          server: activeServer.trim(),
        }),
      });
      if (res.status === 401 || res.status === 403 || res.status === 503) {
        setActivePassword('');
        setShowPassword(false);
        setOwnerAuthState(res.status === 503 ? 'UNCONFIGURED' : 'LOCKED');
        setConnections(null);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        missingInfrastructure?: string[];
        connections?: BrokerConnectionsResponse;
      };

      // Clear password field immediately after request so plaintext never lingers in UI state
      setActivePassword('');
      setShowPassword(false);

      if (data.connections) {
        setConnections(data.connections);
      }

      if (!res.ok || !data.ok) {
        setFeedback({
          kind: 'error',
          text:
            data.error ||
            'Exness MT5 connection was not established. Status remains DISCONNECTED.',
          missing: data.missingInfrastructure,
        });
      } else {
        setFeedback({
          kind: 'success',
          text: `Connected to Exness MT5 (${selectedEnv}) successfully. Trade execution authorization was NOT changed.`,
        });
      }

      await onRefreshState();
    } catch (err) {
      setActivePassword('');
      setFeedback({
        kind: 'error',
        text:
          err instanceof Error
            ? `Connection request failed: ${err.message}`
            : 'Connection request failed.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDisconnect = async () => {
    setFeedback(null);
    setSubmitting(true);
    try {
      const res = await fetch('/api/broker-connections/disconnect', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CABNEXA-CSRF': '1',
        },
        credentials: 'same-origin',
        body: JSON.stringify({ environment: selectedEnv }),
      });
      if (res.status === 401 || res.status === 403 || res.status === 503) {
        setOwnerAuthState(res.status === 503 ? 'UNCONFIGURED' : 'LOCKED');
        setConnections(null);
        return;
      }
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        connections?: BrokerConnectionsResponse;
      };
      if (data.connections) setConnections(data.connections);
      if (!res.ok) {
        setFeedback({ kind: 'error', text: data.error || 'Disconnect failed.' });
      } else {
        setFeedback({
          kind: 'info',
          text: `${selectedEnv} Exness MT5 session disconnected cleanly. New ${selectedEnv} entries are blocked.`,
        });
      }
      await onRefreshState();
    } catch (err) {
      setFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Disconnect request failed.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const statusBadgeClasses = (status: BrokerConnectionSnapshot['status']) => {
    switch (status) {
      case 'CONNECTED':
        return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40';
      case 'CONNECTING':
        return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40';
      case 'ERROR':
        return 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/40';
      default:
        return 'bg-slate-200/80 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700';
    }
  };

  const feedHealthClasses = (health: string) => {
    if (health === 'FRESH') return 'text-emerald-600 dark:text-emerald-400';
    if (health === 'DELAYED' || health === 'RECONNECTING') {
      return 'text-amber-600 dark:text-amber-400';
    }
    return 'text-red-600 dark:text-red-400';
  };

  const realLocked = (state.environmentControls?.realStatus ?? 'LOCKED') !== 'OPEN';
  const realTradingAuth = Boolean(state.environmentControls?.realTradingAuthorized);

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="text-[11px] font-mono uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Owner Console / Broker Gateway
          </div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white mt-0.5 flex items-center gap-2">
            <Plug className="w-5 h-5 text-emerald-500 shrink-0" />
            <span>Exness MT5 Broker Connections</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-3xl">
            Manage isolated DEMO and REAL Exness MetaTrader 5 bridge sessions. Credentials are
            transmitted only to the backend server, never stored in browser storage, and never
            logged or echoed in plaintext.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {ownerAuthState === 'AUTHENTICATED' && (
            <button
              type="button"
              onClick={() => void handleOwnerLock()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-amber-500/40 text-xs font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/10"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Lock Session</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadConnections(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Refresh Status</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('admin')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Environment Open / Lock</span>
          </button>
        </div>
      </div>

      {/* Safety Invariant Banner */}
      <div className="p-3.5 rounded-lg border border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200 text-xs flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <span>
            <strong>Strict Isolation &amp; Safety:</strong> Connecting a broker account does{' '}
            <strong>NOT</strong> unlock REAL mode, authorize automated trading, or submit orders.
            DEMO and REAL sessions remain strictly independent, and Emergency Stop stays active
            across both environments.
          </span>
        </div>
        <div className="flex items-center gap-2 font-mono text-[11px] shrink-0">
          <span className="px-2 py-0.5 rounded border border-amber-500/40 font-semibold">
            REAL: {realLocked ? 'LOCKED' : 'OPEN'}
          </span>
          <span className="px-2 py-0.5 rounded border border-slate-400/40 font-semibold">
            REAL AUTH: {realTradingAuth ? 'ENABLED' : 'DISABLED'}
          </span>
        </div>
      </div>

      {/* Fail-closed Owner Authorization Gate */}
      {ownerAuthState === 'UNCONFIGURED' ? (
        <section className="p-6 rounded-lg border border-red-500/40 bg-white dark:bg-[#111827] space-y-3 max-w-2xl">
          <div className="flex items-center gap-2 text-red-600 dark:text-red-400">
            <ShieldAlert className="w-5 h-5 shrink-0" />
            <h2 className="text-sm font-semibold">Owner Authentication Not Configured</h2>
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            Broker connection endpoints are locked fail-closed until{' '}
            <code className="font-mono px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
              CABNEXA_OWNER_ACCESS_TOKEN
            </code>{' '}
            is configured in your backend environment Secrets. Restart the server after setting it.
          </p>
        </section>
      ) : ownerAuthState === 'LOCKED' ? (
        <section className="p-6 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] space-y-4 max-w-lg">
          <div className="flex items-center gap-2 text-slate-900 dark:text-white">
            <KeyRound className="w-5 h-5 text-emerald-500 shrink-0" />
            <h2 className="text-sm font-semibold">Owner Authentication Required</h2>
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Enter the server-configured owner access token to unlock an HttpOnly Broker Gateway
            session. The token is never stored in browser storage.
          </p>
          <form onSubmit={handleOwnerUnlock} className="space-y-3">
            <input
              type="password"
              required
              autoComplete="off"
              value={ownerTokenInput}
              onChange={(e) => setOwnerTokenInput(e.target.value)}
              placeholder="Owner access token"
              className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
            {ownerAuthError && (
              <div className="p-2.5 rounded-md border border-red-500/40 bg-red-500/10 text-xs text-red-700 dark:text-red-300">
                {ownerAuthError}
              </div>
            )}
            <button
              type="submit"
              disabled={ownerAuthSubmitting}
              style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>{ownerAuthSubmitting ? 'Verifying...' : 'Unlock Broker Connections'}</span>
            </button>
          </form>
        </section>
      ) : ownerAuthState === 'CHECKING' ? (
        <section className="p-6 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] text-xs text-slate-500">
          Verifying owner authorization...
        </section>
      ) : (
      <>
      {/* Direct MT5 terminal-to-CABNEXA DEMO bridge */}
      <section className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-emerald-500/30 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Direct Exness MT5 DEMO Terminal Bridge</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Creates a short-lived server-side DEMO session for the CABNEXA Expert Advisor. Your MT5 password is not requested or transmitted.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleCreateTerminalSession()}
            disabled={creatingTerminalSession || selectedEnv === 'REAL'}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-md bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-500 disabled:opacity-50"
          >
            <PlugZap className="w-3.5 h-3.5" />
            {creatingTerminalSession ? 'Creating DEMO Session...' : 'Create DEMO Terminal Session'}
          </button>
        </div>
        {selectedEnv === 'REAL' && (
          <p className="text-xs text-amber-700 dark:text-amber-300">Select DEMO to create a terminal session. REAL ingestion is disabled.</p>
        )}
        {terminalSessionId && (
          <div className="space-y-3">
            <div className="space-y-2">
              <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">One-time DEMO Session ID — copy into the MT5 EA inputs</label>
              <textarea readOnly value={terminalSessionId} rows={2} className="w-full p-2 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-[11px] font-mono text-slate-900 dark:text-slate-100 break-all" />
              <button
                type="button"
                onClick={() => void navigator.clipboard.writeText(terminalSessionId)}
                className="px-3 py-1.5 rounded border border-slate-300 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
              >
                Copy Session ID
              </button>
            </div>
            <div className="overflow-x-auto">
              <div className="text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1">Active instrument mappings — use exact values in each EA instance</div>
              <table className="w-full text-left text-[11px] border-collapse">
                <thead><tr className="text-slate-500 border-b border-slate-200 dark:border-slate-700"><th className="py-1 pr-3">Instrument</th><th className="py-1 pr-3">Broker symbol</th><th className="py-1">Instrument ID</th></tr></thead>
                <tbody>
                  {terminalInstruments.map((instrument) => (
                    <tr key={instrument.instrumentId} className="border-b border-slate-100 dark:border-slate-800">
                      <td className="py-1 pr-3 text-slate-800 dark:text-slate-100">{instrument.requestedLabel}</td>
                      <td className="py-1 pr-3 font-mono text-slate-800 dark:text-slate-100">{instrument.brokerSymbol}</td>
                      <td className="py-1 font-mono text-slate-500">{instrument.instrumentId}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          The EA sends only genuine DEMO bid/ask ticks and heartbeats over HTTPS. It contains no order-placement code. Configure the same EXNESS_MT5_BRIDGE_TOKEN in Render Secrets and in the local EA inputs.
        </p>
      </section>

      {/* Side-by-side Independent DEMO & REAL Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {(['DEMO', 'REAL'] as EnvironmentMode[]).map((env) => {
          const snap = connections ? (env === 'DEMO' ? connections.demo : connections.real) : null;
          const isSelected = selectedEnv === env;
          return (
            <button
              key={env}
              type="button"
              onClick={() => {
                setSelectedEnv(env);
                setFeedback(null);
                setShowPassword(false);
              }}
              className={`text-left p-4 rounded-lg border transition-colors ${
                isSelected
                  ? env === 'REAL'
                    ? 'bg-white dark:bg-[#111827] border-red-500/70 ring-1 ring-red-500/40'
                    : 'bg-white dark:bg-[#111827] border-emerald-500/70 ring-1 ring-emerald-500/40'
                  : 'bg-white/80 dark:bg-[#111827]/70 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Server
                    className={`w-4 h-4 ${
                      env === 'REAL' ? 'text-red-500' : 'text-blue-500'
                    }`}
                  />
                  <span className="text-sm font-semibold text-slate-900 dark:text-white">
                    Exness MT5 — {env}
                  </span>
                </div>
                <span
                  className={`px-2 py-0.5 rounded border text-[11px] font-mono font-semibold ${statusBadgeClasses(
                    snap?.status ?? 'DISCONNECTED'
                  )}`}
                >
                  {snap?.status ?? 'DISCONNECTED'}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs font-mono">
                <div>
                  <div className="text-[10px] font-sans text-slate-500">Account (Masked)</div>
                  <div className="text-slate-900 dark:text-slate-100">
                    {snap?.maskedLogin ?? 'Not set'}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-sans text-slate-500">Server</div>
                  <div className="text-slate-900 dark:text-slate-100 truncate">
                    {snap?.server ?? (env === 'DEMO' ? 'Exness-MT5Trial' : 'Exness-MT5Real')}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-sans text-slate-500">Feed Health</div>
                  <div className={`font-semibold ${feedHealthClasses(snap?.feedHealth ?? 'DISCONNECTED')}`}>
                    {snap?.feedHealth ?? 'DISCONNECTED'}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] font-sans text-slate-500">Env Lock</div>
                  <div
                    className={`font-semibold ${
                      env === 'REAL' && realLocked
                        ? 'text-amber-600 dark:text-amber-400'
                        : env === 'REAL'
                          ? 'text-red-500'
                          : 'text-blue-600 dark:text-blue-400'
                    }`}
                  >
                    {env === 'REAL'
                      ? realLocked
                        ? 'LOCKED'
                        : 'OPEN'
                      : state.environmentControls?.demoStatus ?? 'OPEN'}
                  </div>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Main Two-Column Grid: Connection Form + Detailed Connection Status */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
        {/* Connection Form */}
        <section className="xl:col-span-6 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                {selectedEnv} Exness MT5 Connection Form
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Submits directly to the backend MT5 bridge service. Never simulates success.
              </p>
            </div>
            <div className="flex items-center rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden text-xs font-mono">
              <button
                type="button"
                onClick={() => {
                  setSelectedEnv('DEMO');
                  setFeedback(null);
                  setShowPassword(false);
                }}
                className={`px-3 py-1 font-semibold transition-colors ${
                  selectedEnv === 'DEMO'
                    ? 'bg-blue-600 text-white'
                    : 'bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                }`}
              >
                DEMO
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedEnv('REAL');
                  setFeedback(null);
                  setShowPassword(false);
                }}
                className={`px-3 py-1 font-semibold transition-colors ${
                  selectedEnv === 'REAL'
                    ? 'bg-red-600 text-white'
                    : 'bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                }`}
              >
                REAL
              </button>
            </div>
          </div>

          {selectedEnv === 'REAL' && (
            <div className="p-3 rounded-md border border-red-500/40 bg-red-500/10 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                You are configuring the <strong>REAL-money Exness MT5</strong> connection. REAL
                remains <strong>{realLocked ? 'LOCKED' : 'OPEN'}</strong> and trading authorization
                stays <strong>{realTradingAuth ? 'ENABLED' : 'DISABLED'}</strong> unless separately
                verified in Owner Console.
              </span>
            </div>
          )}

          <form onSubmit={handleConnect} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Broker
                </label>
                <input
                  type="text"
                  value="Exness"
                  readOnly
                  className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-900/80 text-xs font-mono text-slate-700 dark:text-slate-300"
                />
              </div>
              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Platform
                </label>
                <input
                  type="text"
                  value="MetaTrader 5"
                  readOnly
                  className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-900/80 text-xs font-mono text-slate-700 dark:text-slate-300"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="mt5-env-select"
                  className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  Environment
                </label>
                <select
                  id="mt5-env-select"
                  value={selectedEnv}
                  onChange={(e) => {
                    setSelectedEnv(e.target.value as EnvironmentMode);
                    setFeedback(null);
                    setShowPassword(false);
                  }}
                  className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
                >
                  <option value="DEMO">DEMO (Trial)</option>
                  <option value="REAL">REAL (Live Money — Locked by default)</option>
                </select>
              </div>
              <div>
                <label
                  htmlFor="mt5-server-input"
                  className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  MT5 Server
                </label>
                <input
                  id="mt5-server-input"
                  type="text"
                  required
                  value={activeServer}
                  onChange={(e) => setActiveServer(e.target.value)}
                  placeholder={selectedEnv === 'DEMO' ? 'Exness-MT5Trial' : 'Exness-MT5Real'}
                  autoComplete="off"
                  className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="mt5-login-input"
                className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
              >
                MT5 Account Login
              </label>
              <input
                id="mt5-login-input"
                type="text"
                inputMode="numeric"
                required
                value={activeLogin}
                onChange={(e) => setActiveLogin(e.target.value)}
                placeholder="Enter numeric MT5 account login"
                autoComplete="off"
                className="w-full px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>

            <div>
              <label
                htmlFor="mt5-password-input"
                className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1"
              >
                MT5 Password
              </label>
              <div className="relative">
                <input
                  id="mt5-password-input"
                  type={showPassword ? 'text' : 'password'}
                  required
                  value={activePassword}
                  onChange={(e) => setActivePassword(e.target.value)}
                  placeholder="Enter MT5 password (never saved in browser)"
                  autoComplete="new-password"
                  className="w-full pr-10 px-3 py-2 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide MT5 password' : 'Show MT5 password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-900 dark:hover:text-white"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                Password is cleared from browser memory immediately after submitting.
              </p>
            </div>

            {feedback && (
              <div
                className={`p-3 rounded-md border text-xs space-y-2 ${
                  feedback.kind === 'error'
                    ? 'bg-red-500/10 border-red-500/40 text-red-700 dark:text-red-300'
                    : feedback.kind === 'success'
                      ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                      : 'bg-blue-500/10 border-blue-500/40 text-blue-700 dark:text-blue-300'
                }`}
              >
                <div className="font-medium">{feedback.text}</div>
                {feedback.missing && feedback.missing.length > 0 && (
                  <ul className="list-disc pl-4 space-y-0.5 text-[11px] font-mono">
                    {feedback.missing.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="submit"
                disabled={submitting}
                style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50"
              >
                <PlugZap className="w-3.5 h-3.5" />
                <span>{submitting ? 'Connecting...' : `Connect ${selectedEnv}`}</span>
              </button>

              <button
                type="button"
                onClick={handleDisconnect}
                disabled={submitting}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                <span>Disconnect {selectedEnv}</span>
              </button>
            </div>
          </form>
        </section>

        {/* Live Connection Status Panel */}
        <section className="xl:col-span-6 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-slate-800">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              {selectedEnv} Live Connection Telemetry
            </h2>
            <span
              className={`px-2.5 py-0.5 rounded border text-xs font-mono font-semibold ${statusBadgeClasses(
                activeSnap?.status ?? 'DISCONNECTED'
              )}`}
            >
              {loading ? 'CHECKING...' : (activeSnap?.status ?? 'DISCONNECTED')}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs font-mono">
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-sans text-slate-500 uppercase">
                Account Login (Masked)
              </div>
              <div className="mt-1 font-semibold text-slate-900 dark:text-white">
                {activeSnap?.maskedLogin ?? 'None'}
              </div>
            </div>
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-sans text-slate-500 uppercase">Broker Server</div>
              <div className="mt-1 font-semibold text-slate-900 dark:text-white truncate">
                {activeSnap?.server ?? 'Unassigned'}
              </div>
            </div>
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-sans text-slate-500 uppercase">
                Last Successful Connection
              </div>
              <div className="mt-1 text-slate-900 dark:text-slate-100">
                {activeSnap?.lastConnectedNy ? (
                  <div className="space-y-0.5">
                    <div>{activeSnap.lastConnectedNy}</div>
                    <div className="text-[11px] text-slate-500">{activeSnap.lastConnectedUtc}</div>
                  </div>
                ) : (
                  <span className="text-slate-500">Never connected</span>
                )}
              </div>
            </div>
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-sans text-slate-500 uppercase">
                Last Genuine Incoming Tick
              </div>
              <div className="mt-1 text-slate-900 dark:text-slate-100">
                {activeSnap?.lastGenuineTickNy ? (
                  <div className="space-y-0.5">
                    <div>{activeSnap.lastGenuineTickNy}</div>
                    <div className="text-[11px] text-slate-500">
                      {activeSnap.lastGenuineTickUtc}
                    </div>
                  </div>
                ) : (
                  <span className="text-slate-500">No verified MT5 tick received</span>
                )}
              </div>
            </div>
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-sans text-slate-500 uppercase">Feed Health</div>
              <div
                className={`mt-1 font-semibold ${feedHealthClasses(
                  activeSnap?.feedHealth ?? 'DISCONNECTED'
                )}`}
              >
                {activeSnap?.feedHealth ?? 'DISCONNECTED'}
              </div>
            </div>
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
              <div className="text-[10px] font-sans text-slate-500 uppercase">
                Authenticated Balance / Equity
              </div>
              <div className="mt-1 font-semibold text-slate-900 dark:text-white">
                {activeSnap?.authenticated && activeSnap.balance !== null && activeSnap.equity !== null ? (
                  <div>
                    {activeSnap.currency ?? 'USD'} {activeSnap.balance.toFixed(2)} /{' '}
                    {activeSnap.equity.toFixed(2)}
                  </div>
                ) : (
                  <span className="text-slate-500 font-normal">
                    Unavailable (not authenticated)
                  </span>
                )}
              </div>
            </div>
          </div>

          {activeSnap?.errorMessage && (
            <div className="p-3 rounded-md border border-red-500/30 bg-red-500/5 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{activeSnap.errorMessage}</span>
            </div>
          )}

          {/* Live MT5 Bridge Infrastructure Requirements */}
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-900 dark:text-white">
                MT5 Bridge Infrastructure Readiness
              </h3>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  connections?.bridgeConfigured
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                {connections?.bridgeConfigured ? 'CONFIGURED' : 'MISSING BRIDGE'}
              </span>
            </div>

            <div className="space-y-2">
              {(connections?.bridgeRequirements ?? []).map((req) => (
                <div
                  key={req.id}
                  className="p-2.5 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 text-xs flex items-start gap-2"
                >
                  {req.configured ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                  ) : req.required ? (
                    <XCircle className="w-4 h-4 text-red-500 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 dark:text-slate-100">
                      {req.label}{' '}
                      <span className="text-[10px] font-mono text-slate-500">
                        ({req.required ? 'REQUIRED' : 'OPTIONAL'})
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-0.5">
                      {req.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* Native Exness Direct API (Read-Only · DEMO) */}
      <ExnessDirectPanel
        onAuthInvalidated={(nextState) => {
          setConnections(null);
          setOwnerAuthState(nextState);
        }}
      />
      </>
      )}
    </div>
  );
};
