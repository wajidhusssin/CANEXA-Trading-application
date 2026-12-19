import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AccentPreset,
  AppStateSnapshot,
  CabNotification,
  CapitalEvent,
  EnvironmentControlStatus,
  InstrumentSpec,
  KnowledgeItem,
  NavSection,
  NotificationSettingsState,
  RealOpeningReadinessResult,
  RiskSettings,
  ValidationChecklist,
} from './types/cabnexa';
import { TerminalShell } from './components/TerminalShell';
import { DashboardView } from './components/DashboardView';
import { LiveChartsView } from './components/LiveChartsView';
import { EChartsView } from './components/EChartsView';
import { JournalView, PositionsView, ScannerView } from './components/ScannerAndPositionsView';
import {
  InstrumentsView,
  RiskAndCapitalView,
  StrategyView,
} from './components/StrategyAndRiskView';
import {
  LearningCentreView,
  MarketIntelligenceView,
} from './components/IntelligenceAndLearningView';
import { AdminRoadmapView } from './components/AdminRoadmapView';
import { BrokerConnectionsView } from './components/BrokerConnectionsView';

function playNotificationSound(kind: 'CAB' | 'EXEC' | 'ALERT', muted: boolean) {
  if (muted) return;
  try {
    const ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    if (kind === 'CAB') {
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(880, ctx.currentTime);
      gain1.gain.setValueAtTime(0.12, ctx.currentTime);
      gain1.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(ctx.currentTime);
      osc1.stop(ctx.currentTime + 0.15);

      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(1175, ctx.currentTime + 0.12);
      gain2.gain.setValueAtTime(0.12, ctx.currentTime + 0.12);
      gain2.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.32);
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(ctx.currentTime + 0.12);
      osc2.stop(ctx.currentTime + 0.32);
    } else if (kind === 'EXEC') {
      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, ctx.currentTime + i * 0.1);
        gain.gain.setValueAtTime(0.15, ctx.currentTime + i * 0.1);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.1 + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.1);
        osc.stop(ctx.currentTime + i * 0.1 + 0.22);
      });
    } else {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(440, ctx.currentTime);
      osc.frequency.linearRampToValueAtTime(330, ctx.currentTime + 0.25);
      gain.gain.setValueAtTime(0.1, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.25);
    }
  } catch {
    // Ignore audio restrictions
  }
}

export default function App() {
  const [state, setState] = useState<AppStateSnapshot | null>(null);
  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const [loading, setLoading] = useState(true);
  const [scanningBusy, setScanningBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [notifications, setNotifications] = useState<CabNotification[]>([]);
  const [notificationSettings, setNotificationSettings] = useState<NotificationSettingsState>({
    demo: {
      enabled: true,
      cabAlertSound: true,
      entryExecutionSound: true,
      desktopNotifications: true,
      eventFilter: 'ALL',
    },
    real: {
      enabled: true,
      cabAlertSound: true,
      entryExecutionSound: true,
      desktopNotifications: true,
      eventFilter: 'ALL',
    },
    soundMuted: false,
  });
  const notificationSettingsRef = useRef(notificationSettings);

  useEffect(() => {
    notificationSettingsRef.current = notificationSettings;
  }, [notificationSettings]);

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('cabnexa_theme');
    return saved === 'light' ? 'light' : 'dark';
  });

  const [accent, setAccent] = useState<AccentPreset>(() => {
    const saved = localStorage.getItem('cabnexa_accent') as AccentPreset | null;
    return saved && ['emerald', 'cobalt', 'amber', 'slate'].includes(saved) ? saved : 'emerald';
  });

  const [chartEngine, setChartEngine] = useState<'echarts' | 'lightweight'>(() => {
    const saved = localStorage.getItem('cabnexa_chart_engine');
    return saved === 'lightweight' ? 'lightweight' : 'echarts';
  });

  useEffect(() => {
    localStorage.setItem('cabnexa_chart_engine', chartEngine);
  }, [chartEngine]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('cabnexa_theme', theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-accent', accent);
    localStorage.setItem('cabnexa_accent', accent);
  }, [accent]);

  const showNotice = (kind: 'info' | 'error', text: string) => {
    setNotice({ kind, text });
    window.setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 5500);
  };

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/state');
      if (!res.ok) throw new Error('Failed to load CABNEXA state.');
      const data = (await res.json()) as AppStateSnapshot;
      setState(data);
      if (Array.isArray(data.notifications)) {
        setNotifications(data.notifications);
      }
      if (data.notificationSettings) {
        setNotificationSettings(data.notificationSettings);
      }
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Unable to reach backend server.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  // WebSocket listener for live real-time notifications
  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/market`;
    let ws: WebSocket | null = null;
    let timer: number | null = null;

    const connect = () => {
      try {
        ws = new WebSocket(wsUrl);
        ws.onopen = () => {
          // Notifications are broadcast globally to all connected sockets; no instrument tick subscription needed here.
        };
        ws.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data?.type === 'notification' && data.notification) {
              const newNotif = data.notification as CabNotification;
              setNotifications((prev) => {
                if (prev.some((n) => n.eventId === newNotif.eventId && n.environment === newNotif.environment)) {
                  return prev;
                }
                return [newNotif, ...prev];
              });

              // Check environment notification config
              const currentSettings = notificationSettingsRef.current;
              const envKey = newNotif.environment === 'REAL' ? 'real' : 'demo';
              const envCfg = currentSettings[envKey];

              if (envCfg?.enabled) {
                const isMasterMuted =
                  currentSettings.soundMuted || localStorage.getItem('cabnexa_sound_muted') === 'true';
                const isCab =
                  newNotif.eventType === 'CAB_GENERATED' ||
                  newNotif.eventType === 'CAB_CONFIRMED' ||
                  newNotif.eventType === 'CAB_TRIGGER_CONFIRMED';
                const isExec =
                  newNotif.eventType === 'ENTRY_EXECUTED' || newNotif.eventType === 'PARTIAL_FILL';

                if (isCab && envCfg.cabAlertSound) {
                  playNotificationSound('CAB', isMasterMuted);
                } else if (isExec && envCfg.entryExecutionSound) {
                  playNotificationSound('EXEC', isMasterMuted);
                } else if (!isCab && !isExec) {
                  playNotificationSound('ALERT', isMasterMuted);
                }

                if (
                  envCfg.desktopNotifications &&
                  'Notification' in window &&
                  Notification.permission === 'granted'
                ) {
                  new Notification(`[${newNotif.environment}] ${newNotif.title}`, {
                    body: `${newNotif.brokerName ? `[${newNotif.brokerName}] ` : ''}${newNotif.message}`,
                  });
                }
              }
            } else if (data?.type === 'notification_settings' && data.settings) {
              setNotificationSettings(data.settings);
            }
          } catch {
            // Ignore parse errors
          }
        };
        ws.onclose = () => {
          timer = window.setTimeout(connect, 3000);
        };
      } catch {
        timer = window.setTimeout(connect, 3000);
      }
    };

    connect();
    return () => {
      if (timer) window.clearTimeout(timer);
      if (ws) ws.close();
    };
  }, []);

  const postJson = async (url: string, body: unknown) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Request failed.');
    }
    return data;
  };

  const handleToggleEmergencyStop = async () => {
    if (!state) return;
    try {
      const nextLock = !state.autopilot.emergencyStopLocked;
      await postJson('/api/autopilot/update', {
        emergencyStopLocked: nextLock,
      });
      await fetchState();
      showNotice(
        nextLock ? 'error' : 'info',
        nextLock
          ? 'Emergency Stop Lock activated. New demo entries blocked.'
          : 'Emergency Stop Lock cleared by owner.'
      );
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to toggle Emergency Stop.');
    }
  };

  const handleToggleAutopilot = async (field: 'scanningEnabled' | 'newEntriesEnabled') => {
    if (!state) return;
    try {
      await postJson('/api/autopilot/update', {
        [field]: !state.autopilot[field],
      });
      await fetchState();
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to update autopilot state.');
    }
  };

  const handleToggleBroker = async () => {
    if (!state) return;
    try {
      await postJson('/api/broker/toggle', { connected: !state.account.exnessBridgeConnected });
      await fetchState();
      showNotice(
        'info',
        !state.account.exnessBridgeConnected
          ? 'Exness Demo execution bridge connected and reconciled.'
          : 'Exness Demo execution bridge disconnected; new entries blocked.'
      );
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Exness bridge toggle blocked.');
      await fetchState();
    }
  };

  const handleToggleObservation = async () => {
    if (!state) return;
    try {
      const next = !state.account.chartObservationActive;
      await postJson('/api/market-data/observation', { enabled: next });
      await fetchState();
      showNotice(
        'info',
        next
          ? 'Chart market-data observation stream enabled (Exness bridge status unchanged).'
          : 'Chart market-data observation stream paused.'
      );
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to toggle chart observation.');
    }
  };

  const handleRunScan = async () => {
    setScanningBusy(true);
    try {
      await postJson('/api/scanner/run', { timeframe: 'M15' });
      await fetchState();
      showNotice('info', 'Watchlist CAB/VSA scan completed.');
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Scan failed.');
    } finally {
      setScanningBusy(false);
    }
  };

  const handleExecuteDemoSetup = async (setupId: string) => {
    try {
      await postJson('/api/executions/demo-order', { setupId });
      await fetchState();
      showNotice('info', `Demo order executed with mandatory SL for ${setupId}.`);
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Order blocked by safety gate.');
      await fetchState();
    }
  };

  const handleClosePosition = async (positionId: string) => {
    try {
      await postJson(`/api/positions/${positionId}/close`, {
        reason: 'Manual Owner Demo Close',
      });
      await fetchState();
      showNotice('info', `Closed demo position ${positionId} and recorded net P&L.`);
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to close position.');
    }
  };

  const handleSaveRiskSettings = async (next: Partial<RiskSettings>) => {
    await postJson('/api/risk/settings', next);
    await fetchState();
    showNotice('info', 'Risk settings updated and audited.');
  };

  const handleAddCapitalEvent = async (payload: {
    type: CapitalEvent['type'];
    amount: number;
    effectiveDate: string;
    reference: string;
    notes: string;
  }) => {
    try {
      await postJson('/api/capital/events', payload);
      await fetchState();
      showNotice('info', 'Capital event recorded. Confirm reconciliation to adjust demo equity.');
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to record capital event.');
    }
  };

  const handleReconcileCapital = async (id: string) => {
    try {
      await postJson(`/api/capital/events/${id}/reconcile`, {});
      await fetchState();
      showNotice('info', `Capital event ${id} reconciled with demo equity.`);
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Reconciliation failed.');
    }
  };

  const handleUpdateInstrument = async (
    id: string,
    payload: {
      brokerSymbol?: string;
      status?: InstrumentSpec['status'];
      checklist?: Partial<ValidationChecklist>;
    }
  ) => {
    await postJson(`/api/instruments/${id}/update`, payload);
    await fetchState();
  };

  const handleAddInstrument = async (payload: {
    requestedLabel: string;
    brokerSymbol: string;
    assetClass: InstrumentSpec['assetClass'];
    contractSize: number;
    tickSize: number;
    tickValueUsd: number;
  }) => {
    try {
      await postJson('/api/instruments', payload);
      await fetchState();
      showNotice('info', `Added ${payload.requestedLabel} in Pending Validation status.`);
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to add instrument.');
    }
  };

  const handleGenerateBias = async (instrumentId: string, sessionWindow: string) => {
    await postJson('/api/intelligence/daily-bias', { instrumentId, sessionWindow });
    await fetchState();
    showNotice('info', 'Daily Market Bias narrative generated and archived.');
  };

  const handleIngestSource = async (payload: {
    sourceType: KnowledgeItem['sourceType'];
    title: string;
    authorOrCreator: string;
    sourceUrlOrRef: string;
    content: string;
  }) => {
    await postJson('/api/learning/ingest', payload);
    await fetchState();
    showNotice('info', `Source "${payload.title}" extracted into Knowledge Memory.`);
  };

  const handleMarkNotificationRead = async (id: string) => {
    try {
      await postJson(`/api/notifications/${id}/read`, {});
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, read: true } : n))
      );
    } catch {
      // Local state fallback
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, read: true } : n))
      );
    }
  };

  const handleUpdateNotificationSettings = async (settings: NotificationSettingsState) => {
    try {
      setNotificationSettings(settings);
      await postJson('/api/notifications/settings', { settings });
      showNotice('info', 'Notification preferences saved.');
    } catch {
      showNotice('error', 'Failed to save notification preferences.');
    }
  };

  const handleMarkAllNotificationsRead = async (environment?: 'ALL' | 'DEMO' | 'REAL') => {
    const env = environment || 'ALL';
    try {
      await postJson(`/api/notifications/read-all?environment=${env}`, {});
      setNotifications((prev) =>
        prev.map((n) => (env === 'ALL' || n.environment === env ? { ...n, read: true } : n))
      );
    } catch {
      setNotifications((prev) =>
        prev.map((n) => (env === 'ALL' || n.environment === env ? { ...n, read: true } : n))
      );
    }
  };

  const handleClearNotifications = async (environment?: 'ALL' | 'DEMO' | 'REAL') => {
    const env = environment || 'ALL';
    try {
      await fetch(`/api/notifications?environment=${env}`, { method: 'DELETE' });
      if (env === 'ALL') {
        setNotifications([]);
      } else {
        setNotifications((prev) => prev.filter((n) => n.environment !== env));
      }
    } catch {
      if (env === 'ALL') {
        setNotifications([]);
      } else {
        setNotifications((prev) => prev.filter((n) => n.environment !== env));
      }
    }
  };

  const handleToggleDemoStatus = async (status: EnvironmentControlStatus) => {
    try {
      await postJson('/api/environment/demo', { status });
      await fetchState();
      showNotice(
        'info',
        `DEMO environment set to ${status}. REAL environment status remains unchanged.`
      );
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to toggle DEMO status.');
    }
  };

  const handleCheckRealReadiness = async (
    ownerIdentity?: string
  ): Promise<RealOpeningReadinessResult | null> => {
    try {
      const res = await fetch('/api/environment/real/readiness', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerConfirmed: true, ownerIdentity }),
      });
      const data = await res.json();
      return (data.readiness as RealOpeningReadinessResult) ?? null;
    } catch {
      return null;
    }
  };

  const handleOpenReal = async (payload: {
    ownerConfirmed: boolean;
    realMoneyAcknowledged: boolean;
    ownerIdentity: string;
  }): Promise<{ ok: boolean; error?: string; readiness?: RealOpeningReadinessResult }> => {
    try {
      const res = await fetch('/api/environment/real/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      await fetchState();
      if (!res.ok || !data.ok) {
        showNotice('error', data.error || 'REAL environment opening rejected.');
        return { ok: false, error: data.error, readiness: data.readiness };
      }
      showNotice(
        'info',
        'REAL environment OPENED. Automated trading authorization remains DISABLED until separately authorized.'
      );
      return { ok: true, readiness: data.readiness };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Network error opening REAL.' };
    }
  };

  const handleLockReal = async (reason?: string) => {
    try {
      await postJson('/api/environment/real/lock', { reason });
      await fetchState();
      showNotice(
        'info',
        'REAL environment LOCKED. All new REAL entries blocked immediately; existing positions remain monitored.'
      );
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Failed to lock REAL environment.');
    }
  };

  const handleSetRealTradingAuth = async (payload: {
    authorized: boolean;
    ownerConfirmed?: boolean;
    tradingAuthAcknowledged?: boolean;
    ownerIdentity?: string;
  }): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/environment/real/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      await fetchState();
      if (!res.ok || !data.ok) {
        showNotice('error', data.error || 'REAL trading authorization rejected.');
        return { ok: false, error: data.error };
      }
      showNotice(
        'info',
        payload.authorized
          ? 'REAL trading authorization ENABLED.'
          : 'REAL trading authorization DISABLED.'
      );
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Network error updating auth.' };
    }
  };

  if (loading || !state) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-[#0B0F17] text-slate-600 dark:text-slate-300 font-mono text-xs">
        Initializing CABNEXA Demo Terminal...
      </div>
    );
  }

  return (
    <TerminalShell
      activeSection={activeSection}
      onSelectSection={setActiveSection}
      theme={theme}
      onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
      accent={accent}
      onChangeAccent={setAccent}
      account={state.account}
      autopilot={state.autopilot}
      environmentControls={state.environmentControls}
      onLockReal={handleLockReal}
      onToggleEmergencyStop={handleToggleEmergencyStop}
      notifications={notifications}
      notificationSettings={notificationSettings}
      onUpdateNotificationSettings={handleUpdateNotificationSettings}
      onMarkNotificationRead={handleMarkNotificationRead}
      onMarkAllNotificationsRead={handleMarkAllNotificationsRead}
      onClearNotifications={handleClearNotifications}
    >
      {notice && (
        <div
          className={`mb-4 px-4 py-2.5 rounded-md border text-xs font-medium flex items-center justify-between gap-4 ${
            notice.kind === 'error'
              ? 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
              : 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="font-mono text-[11px] opacity-75 hover:opacity-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {activeSection === 'dashboard' && (
        <DashboardView
          state={state}
          onNavigate={setActiveSection}
          onToggleAutopilot={handleToggleAutopilot}
          onToggleBroker={handleToggleBroker}
          onToggleObservation={handleToggleObservation}
          onRunScan={handleRunScan}
          scanningBusy={scanningBusy}
        />
      )}

      {activeSection === 'charts' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between bg-slate-900/40 dark:bg-slate-900/60 border border-slate-800 rounded-lg px-4 py-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-mono text-slate-400 uppercase tracking-wider">Chart Rendering Engine:</span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setChartEngine('echarts')}
                className={`px-3 py-1 rounded text-xs font-mono transition-colors ${
                  chartEngine === 'echarts'
                    ? 'bg-emerald-600 text-white font-medium shadow-sm'
                    : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                Apache ECharts (Open Source)
              </button>
              <button
                type="button"
                onClick={() => setChartEngine('lightweight')}
                className={`px-3 py-1 rounded text-xs font-mono transition-colors ${
                  chartEngine === 'lightweight'
                    ? 'bg-emerald-600 text-white font-medium shadow-sm'
                    : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                TradingView Lightweight
              </button>
            </div>
          </div>

          {chartEngine === 'echarts' ? (
            <EChartsView
              instruments={state.instruments}
              theme={theme}
              account={state.account}
              autopilot={state.autopilot}
              onToggleEmergencyStop={handleToggleEmergencyStop}
              onExecuteDemoSetup={handleExecuteDemoSetup}
              onNavigateInstruments={() => setActiveSection('instruments')}
            />
          ) : (
            <LiveChartsView
              instruments={state.instruments}
              theme={theme}
              account={state.account}
              autopilot={state.autopilot}
              onToggleEmergencyStop={handleToggleEmergencyStop}
              onExecuteDemoSetup={handleExecuteDemoSetup}
              onNavigateInstruments={() => setActiveSection('instruments')}
            />
          )}
        </div>
      )}

      {activeSection === 'scanner' && (
        <ScannerView
          setups={state.setups}
          onRunScan={handleRunScan}
          onExecuteDemoSetup={handleExecuteDemoSetup}
          scanningBusy={scanningBusy}
        />
      )}

      {activeSection === 'positions' && (
        <PositionsView positions={state.positions} onClosePosition={handleClosePosition} />
      )}

      {activeSection === 'journal' && <JournalView journal={state.journal} />}

      {activeSection === 'strategy' && <StrategyView versions={state.strategyVersions} />}

      {activeSection === 'risk' && (
        <RiskAndCapitalView
          account={state.account}
          riskSettings={state.riskSettings}
          capitalEvents={state.capitalEvents}
          instruments={state.instruments}
          positions={state.positions}
          onSaveRiskSettings={handleSaveRiskSettings}
          onAddCapitalEvent={handleAddCapitalEvent}
          onReconcileCapital={handleReconcileCapital}
        />
      )}

      {activeSection === 'instruments' && (
        <InstrumentsView
          instruments={state.instruments}
          account={state.account}
          onUpdateInstrument={handleUpdateInstrument}
          onAddInstrument={handleAddInstrument}
        />
      )}

      {activeSection === 'intelligence' && (
        <MarketIntelligenceView
          instruments={state.instruments}
          reports={state.biasReports}
          onGenerateBias={handleGenerateBias}
        />
      )}

      {activeSection === 'learning' && (
        <LearningCentreView
          knowledgeLibrary={state.knowledgeLibrary}
          onIngestSource={handleIngestSource}
        />
      )}

      {activeSection === 'broker-connections' && (
        <BrokerConnectionsView
          state={state}
          onRefreshState={fetchState}
          onNavigate={setActiveSection}
        />
      )}

      {activeSection === 'admin' && (
        <AdminRoadmapView
          state={state}
          onNavigate={setActiveSection}
          onToggleDemoStatus={handleToggleDemoStatus}
          onCheckRealReadiness={handleCheckRealReadiness}
          onOpenReal={handleOpenReal}
          onLockReal={handleLockReal}
          onSetRealTradingAuth={handleSetRealTradingAuth}
        />
      )}
    </TerminalShell>
  );
}