import { useCallback, useEffect, useState } from 'react';
import type {
  AccentPreset,
  AppStateSnapshot,
  CapitalEvent,
  InstrumentSpec,
  KnowledgeItem,
  NavSection,
  RiskSettings,
  ValidationChecklist,
} from './types/cabnexa';
import { TerminalShell } from './components/TerminalShell';
import { DashboardView } from './components/DashboardView';
import { LiveChartsView } from './components/LiveChartsView';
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

export default function App() {
  const [state, setState] = useState<AppStateSnapshot | null>(null);
  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const [loading, setLoading] = useState(true);
  const [scanningBusy, setScanningBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('cabnexa_theme');
    return saved === 'light' ? 'light' : 'dark';
  });

  const [accent, setAccent] = useState<AccentPreset>(() => {
    const saved = localStorage.getItem('cabnexa_accent') as AccentPreset | null;
    return saved && ['emerald', 'cobalt', 'amber', 'slate'].includes(saved) ? saved : 'emerald';
  });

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
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Unable to reach backend server.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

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
      await postJson('/api/broker/toggle', { connected: !state.account.connected });
      await fetchState();
      showNotice(
        'info',
        !state.account.connected
          ? 'Demo broker gateway connected and reconciled.'
          : 'Demo broker gateway disconnected; new entries blocked.'
      );
    } catch (e) {
      showNotice('error', e instanceof Error ? e.message : 'Broker toggle failed.');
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
      onToggleEmergencyStop={handleToggleEmergencyStop}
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
          onRunScan={handleRunScan}
          scanningBusy={scanningBusy}
        />
      )}

      {activeSection === 'charts' && (
        <LiveChartsView
          instruments={state.instruments}
          theme={theme}
          onExecuteDemoSetup={handleExecuteDemoSetup}
          onNavigateInstruments={() => setActiveSection('instruments')}
        />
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

      {activeSection === 'admin' && <AdminRoadmapView state={state} />}
    </TerminalShell>
  );
}
