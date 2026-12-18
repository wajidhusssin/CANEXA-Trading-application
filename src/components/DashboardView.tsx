import React, { useEffect, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  AppStateSnapshot,
  CandleBar,
  FeedStatus,
  FeedThresholds,
  NavSection,
  QuoteSnapshot,
  TradeSnapshot,
  VolumeSourceType,
} from '../types/cabnexa';
import {
  formatNyBarTime,
  formatNyDateTime,
  formatNyHms,
  formatNyHmsMs,
  formatUtcBarTime,
  formatUtcHms,
  getNewYorkZoneInfo,
} from '../utils/timezone';

interface DashboardViewProps {
  state: AppStateSnapshot;
  onNavigate: (section: NavSection) => void;
  onToggleAutopilot: (field: 'scanningEnabled' | 'newEntriesEnabled') => void;
  onToggleBroker: () => void;
  onToggleObservation?: () => void;
  onRunScan: () => void;
  scanningBusy: boolean;
}

interface DiagnosticsInstrumentRow {
  instrumentId: string;
  requestedLabel: string;
  brokerSymbol: string;
  status: string;
  validated: boolean;
  providerType: 'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY';
  dataClassification: 'PROXY_DATA' | 'OANDA_REFERENCE' | 'EXNESS_BROKER';
  isProxyData: boolean;
  proxyWarningLabel: string | null;
  feedStatus: FeedStatus;
  actualSource: string;
  chartReferenceLabel: string;
  executionBrokerLabel: string;
  exnessBridgeConnected: boolean;
  volumeSourceType: VolumeSourceType;
  volumeAvailable: boolean;
  lastQuote: QuoteSnapshot | null;
  lastTrade: TradeSnapshot | null;
  quoteCount60s: number;
  tradeCount60s: number;
  totalQuoteEvents: number;
  totalTradeEvents: number;
  lastTickReceivedAtMs: number | null;
  lastQuoteReceiptMs: number | null;
  lastSourceTimestampMs: number | null;
  lastGenuineSourceEventAgeMs: number | null;
  latestBar: CandleBar | null;
  bucketAligned: boolean;
}

interface DashboardDiagnosticsResponse {
  serverTimeMs: number;
  serverTimeNy: string;
  exnessBridgeConnected: boolean;
  chartObservationActive: boolean;
  thresholds: FeedThresholds;
  instruments: DiagnosticsInstrumentRow[];
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  state,
  onNavigate,
  onToggleAutopilot,
  onToggleBroker,
  onToggleObservation,
  onRunScan,
  scanningBusy,
}) => {
  const { account, autopilot, riskSettings, positions, setups, biasReports, auditLogs, instruments } =
    state;

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [diag, setDiag] = useState<DashboardDiagnosticsResponse | null>(null);
  const [selectedDiagId, setSelectedDiagId] = useState<string>('inst-gold');

  useEffect(() => {
    const clock = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(clock);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadDiag = async () => {
      try {
        const res = await fetch('/api/market-diagnostics?timeframe=M1');
        if (!res.ok) return;
        const json = (await res.json()) as DashboardDiagnosticsResponse;
        if (!cancelled) {
          setDiag(json);
        }
      } catch {
        // Ignore transient poll errors; next interval retries
      }
    };
    loadDiag();
    const timer = window.setInterval(loadDiag, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const nyZone = getNewYorkZoneInfo(nowMs);
  const openPositions = positions.filter((p) => p.status === 'OPEN');
  const closedPositions = positions.filter((p) => p.status === 'CLOSED');

  const openRiskUsd = openPositions.reduce((sum, p) => sum + p.openRiskUsd, 0);
  const openRiskPct = account.equity > 0 ? (openRiskUsd / account.equity) * 100 : 0;
  const remainingRiskPct = Math.max(0, riskSettings.combinedOpenRiskMaxPct - openRiskPct);

  const unrealisedGross = openPositions.reduce((sum, p) => sum + p.grossPnlUsd, 0);
  const unrealisedNet = openPositions.reduce((sum, p) => sum + p.netPnlUsd, 0);
  const realisedGross = closedPositions.reduce((sum, p) => sum + p.grossPnlUsd, 0);
  const realisedNet = closedPositions.reduce((sum, p) => sum + p.netPnlUsd, 0);

  const validatedCount = instruments.filter((i) => i.status === 'Active').length;
  const approvedSetups = setups.filter((s) => s.disposition === 'APPROVED').length;
  const watchlistSetups = setups.filter((s) => s.disposition === 'WATCHLIST').length;
  const rejectedSetups = setups.filter(
    (s) => s.disposition === 'REJECTED' || s.disposition === 'INVALIDATED'
  ).length;

  const latestBias = biasReports[0];

  const activeDiagRows = diag?.instruments.filter((r) => r.status === 'Active' && r.validated) ?? [];
  const selectedDiag =
    activeDiagRows.find((r) => r.instrumentId === selectedDiagId) ?? activeDiagRows[0] ?? null;

  const feedStatusBadgeClass = (status?: FeedStatus) => {
    switch (status) {
      case 'FRESH':
        return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/40';
      case 'DELAYED':
        return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/40';
      case 'STALE':
      case 'RECONNECTING':
        return 'bg-orange-500/15 text-orange-700 dark:text-orange-300 border-orange-500/40';
      default:
        return 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/40';
    }
  };

  return (
    <div className="space-y-6">
      {/* Environment & Account Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
            <span className="font-semibold text-slate-800 dark:text-slate-200">
              {account.environment} ENVIRONMENT
            </span>
            <span aria-hidden="true" className="text-slate-400">
              ·
            </span>
            <span className="text-slate-500 dark:text-slate-400">{account.maskedAccountId}</span>
            <span aria-hidden="true" className="text-slate-400">
              ·
            </span>
            <span
              className={`font-semibold ${
                account.exnessBridgeConnected
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-red-600 dark:text-red-400'
              }`}
            >
              EXNESS BRIDGE: {account.exnessBridgeStatus}
            </span>
            <span aria-hidden="true" className="text-slate-400">
              ·
            </span>
            <span className="text-slate-500 dark:text-slate-400">
              REAL: {account.realModeEnabled ? 'ENABLED' : 'DISABLED'}
            </span>
          </div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white mt-0.5">
            Trading Intelligence Overview
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onToggleObservation && (
            <button
              type="button"
              onClick={onToggleObservation}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
            >
              <Activity className="w-3.5 h-3.5" />
              <span>
                {account.chartObservationActive ? 'Pause Chart Observation' : 'Enable Chart Observation'}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleBroker}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-xs font-medium transition-colors whitespace-nowrap ${
              account.exnessBridgeConnected
                ? 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30'
                : 'border-red-300 dark:border-red-900/70 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30'
            }`}
          >
            {account.exnessBridgeConnected ? (
              <Wifi className="w-3.5 h-3.5" />
            ) : (
              <WifiOff className="w-3.5 h-3.5" />
            )}
            <span>
              {account.exnessBridgeConnected
                ? 'Disconnect Exness Bridge'
                : 'Check Exness Bridge (Disconnected)'}
            </span>
          </button>
          <button
            type="button"
            onClick={onRunScan}
            disabled={scanningBusy || !autopilot.scanningEnabled}
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50 transition-opacity whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanningBusy ? 'animate-spin' : ''}`} />
            <span>{scanningBusy ? 'Scanning...' : 'Run CAB Scan'}</span>
          </button>
        </div>
      </div>

      {/* Section 7 Dashboard Clarity Strip: All 12 Market Feed, Source, Broker & Timezone Indicators */}
      <section className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Live Market Data Integrity & Source Clarity
            </h2>
            {selectedDiag?.isProxyData ? (
              <span className="px-2 py-0.5 rounded border border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300 font-mono text-[11px] font-semibold">
                {selectedDiag.proxyWarningLabel || 'PROXY DATA — NOT BROKER DATA'}
              </span>
            ) : selectedDiag ? (
              <span className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 font-mono text-[11px] font-semibold">
                {selectedDiag.chartReferenceLabel}
              </span>
            ) : null}
            <span
              className={`px-2 py-0.5 rounded border font-mono text-[11px] font-semibold ${
                account.exnessBridgeConnected
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : 'border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300'
              }`}
            >
              EXNESS BRIDGE: {account.exnessBridgeStatus}
            </span>
            <span
              className={`px-2 py-0.5 rounded border font-mono text-[11px] font-semibold ${feedStatusBadgeClass(
                selectedDiag?.feedStatus
              )}`}
            >
              FEED: {selectedDiag?.feedStatus ?? 'LOADING'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={selectedDiag?.instrumentId ?? selectedDiagId}
              onChange={(e) => setSelectedDiagId(e.target.value)}
              aria-label="Inspect dashboard instrument feed"
              className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-xs text-slate-900 dark:text-white"
            >
              {activeDiagRows.map((row) => (
                <option key={row.instrumentId} value={row.instrumentId}>
                  {row.requestedLabel} ({row.actualSource})
                </option>
              ))}
            </select>
            <div className="font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
              NY: <strong className="text-slate-900 dark:text-white">{formatNyHms(nowMs)} {nyZone.abbr} ({nyZone.offsetLabel})</strong> · UTC: {formatUtcHms(nowMs, true)}
            </div>
          </div>
        </div>

        {selectedDiag && (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
              <div className="text-[11px] font-sans text-slate-500 dark:text-slate-400">
                Provider & Volume Source
              </div>
              <div className="font-semibold text-slate-900 dark:text-white truncate">
                {selectedDiag.actualSource}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300">
                Vol: {selectedDiag.volumeSourceType} ({selectedDiag.volumeAvailable ? 'Available' : 'Unavailable'})
              </div>
            </div>

            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
              <div className="text-[11px] font-sans text-slate-500 dark:text-slate-400">
                Last Quote (BBO · Receipt NY/UTC)
              </div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {selectedDiag.lastQuote?.bid != null && selectedDiag.lastQuote?.ask != null
                  ? `Bid ${selectedDiag.lastQuote.bid} / Ask ${selectedDiag.lastQuote.ask}`
                  : 'No quote yet'}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300">
                {selectedDiag.lastQuote
                  ? `${formatNyHmsMs(selectedDiag.lastQuote.serverReceiptMs, true)} · ${formatUtcHms(selectedDiag.lastQuote.serverReceiptMs, true)} · 60s: ${selectedDiag.quoteCount60s} (${selectedDiag.totalQuoteEvents} tot)`
                  : `60s Quotes: ${selectedDiag.quoteCount60s}`}
              </div>
            </div>

            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
              <div className="text-[11px] font-sans text-slate-500 dark:text-slate-400">
                Last Genuine Trade (Source NY/UTC)
              </div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {selectedDiag.lastTrade
                  ? `Px ${selectedDiag.lastTrade.price} · Qty ${selectedDiag.lastTrade.qty}`
                  : 'N/A (Quote/Tick Stream)'}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300">
                {selectedDiag.lastTrade
                  ? `${formatNyHmsMs(selectedDiag.lastTrade.sourceTimestampMs, true)} · ${formatUtcHms(selectedDiag.lastTrade.sourceTimestampMs, true)} · 60s: ${selectedDiag.tradeCount60s} (${selectedDiag.totalTradeEvents} tot)`
                  : `60s Trades: ${selectedDiag.tradeCount60s} (${selectedDiag.totalTradeEvents} tot)`}
              </div>
            </div>

            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
              <div className="text-[11px] font-sans text-slate-500 dark:text-slate-400">
                Active M1 Candle (UTC Aligned · NY Shown)
              </div>
              <div className="font-semibold text-slate-900 dark:text-white truncate">
                {selectedDiag.latestBar
                  ? `O ${selectedDiag.latestBar.open} H ${selectedDiag.latestBar.high} L ${selectedDiag.latestBar.low} C ${selectedDiag.latestBar.close}`
                  : 'Awaiting M1 Bar'}
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300 truncate">
                {selectedDiag.latestBar
                  ? `${formatNyBarTime(selectedDiag.latestBar.time)} (${formatUtcBarTime(selectedDiag.latestBar.time)}) · ${selectedDiag.latestBar.completionStatus ?? 'FORMING'} · Vol ${selectedDiag.latestBar.volume}`
                  : 'No active candle'}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Primary KPI Grid — Tabular Numerals */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">Demo Account Equity</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
            ${account.equity.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-2">
            Balance ${account.balance.toLocaleString('en-US', { minimumFractionDigits: 2 })} · Free Margin ${account.freeMargin.toLocaleString('en-US', { minimumFractionDigits: 2 })}
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            Combined Open Risk (Hard Max 2.00%)
          </div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
            {openRiskPct.toFixed(2)}%
          </div>
          <div className="mt-2 w-full h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div
              className="h-full rounded-full transition-all"
              style={{
                width: `${Math.min(100, (openRiskPct / riskSettings.combinedOpenRiskMaxPct) * 100)}%`,
                backgroundColor: openRiskPct >= 1.8 ? '#dc2626' : 'var(--accent)',
              }}
            />
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-1.5">
            ${openRiskUsd.toFixed(2)} at risk · {remainingRiskPct.toFixed(2)}% capacity remaining
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">Unrealised / Realised Net P&L</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-emerald-600 dark:text-emerald-400 mt-1">
            {(unrealisedNet + realisedNet) >= 0 ? '+' : ''}${(unrealisedNet + realisedNet).toFixed(2)}
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-2">
            Gross ${(unrealisedGross + realisedGross).toFixed(2)} · Costs deducted
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">CAB Scanner & Watchlist</div>
          <div className="text-2xl font-semibold font-mono tabular-nums text-slate-900 dark:text-white mt-1">
            {approvedSetups} Approved · {watchlistSetups} Watchlist
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-2">
            {rejectedSetups} Rejected/Blocked · {validatedCount}/{instruments.length} Instruments Ready
          </div>
        </div>
      </div>

      {/* Middle 2-Column Split: Autopilot Controls & Latest Daily Bias */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        {/* Autopilot & Safety Controls */}
        <section className="lg:col-span-5 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 flex flex-col justify-between space-y-4">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                Autopilot & Safety Controls
              </h2>
              <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                DEMO ONLY · REAL DISABLED
              </span>
            </div>

            <div className="divide-y divide-slate-200 dark:divide-slate-800 text-sm">
              <div className="py-3 flex items-center justify-between gap-4">
                <div>
                  <div className="font-medium text-slate-900 dark:text-slate-100">
                    Market Scanner
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Detects CAB candidates across validated watchlist
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onToggleAutopilot('scanningEnabled')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border transition-colors whitespace-nowrap ${
                    autopilot.scanningEnabled
                      ? 'border-emerald-600/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {autopilot.scanningEnabled ? (
                    <>
                      <Pause className="w-3.5 h-3.5" />
                      <span>Active</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      <span>Paused</span>
                    </>
                  )}
                </button>
              </div>

              <div className="py-3 flex items-center justify-between gap-4">
                <div>
                  <div className="font-medium text-slate-900 dark:text-slate-100">
                    Automated Demo Entries
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Requires Exness bridge + non-proxy FRESH data + all 6 gates
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onToggleAutopilot('newEntriesEnabled')}
                  disabled={autopilot.emergencyStopLocked}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium border transition-colors whitespace-nowrap disabled:opacity-40 ${
                    autopilot.newEntriesEnabled
                      ? 'border-emerald-600/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : 'border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <span>{autopilot.newEntriesEnabled ? 'Permitted' : 'Manual Only'}</span>
                </button>
              </div>

              <div className="py-3 flex items-center justify-between gap-4">
                <div>
                  <div className="font-medium text-slate-900 dark:text-slate-100">
                    Real-Account Execution
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Disabled until Phase 14 readiness sign-off
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 text-xs font-mono text-slate-500 dark:text-slate-400">
                  <Lock className="w-3.5 h-3.5" />
                  <span>DISABLED</span>
                </span>
              </div>
            </div>
          </div>

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>
              Last Scan: {formatNyDateTime(autopilot.lastScanAt)} ({formatUtcHms(autopilot.lastScanAt, true)})
            </span>
            <span>
              Genuine Event Age:{' '}
              {selectedDiag?.lastGenuineSourceEventAgeMs != null
                ? `${Math.round(selectedDiag.lastGenuineSourceEventAgeMs / 1000)}s`
                : `${account.dataFreshnessSec}s`}
            </span>
          </div>
        </section>

        {/* Daily Market Bias Summary */}
        <section className="lg:col-span-7 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 flex flex-col justify-between space-y-4">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  Daily Market Bias Summary
                </h2>
                <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  {latestBias
                    ? `${latestBias.symbol} · ${latestBias.sessionWindow} · ${latestBias.dataFreshness}`
                    : 'No daily bias generated yet'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('intelligence')}
                className="inline-flex items-center gap-1 text-xs font-medium hover:underline whitespace-nowrap"
                style={{ color: 'var(--accent)' }}
              >
                <span>Open Intelligence</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>

            {latestBias && (
              <div className="space-y-3 text-sm">
                <div className="flex items-center gap-3 text-xs font-mono">
                  <span className="font-semibold text-slate-900 dark:text-white">
                    Bias: {latestBias.bias}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="text-slate-500 dark:text-slate-400">
                    Confidence: {latestBias.confidenceLabel}
                  </span>
                </div>
                <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                  {latestBias.evidence}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
                    <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      Primary Scenario
                    </div>
                    <div className="text-xs text-slate-800 dark:text-slate-200 mt-1 leading-relaxed">
                      {latestBias.primaryScenario}
                    </div>
                  </div>
                  <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
                    <div className="text-xs font-medium text-red-600 dark:text-red-400">
                      Invalidation Condition
                    </div>
                    <div className="text-xs text-slate-800 dark:text-slate-200 mt-1 leading-relaxed">
                      {latestBias.invalidation}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span>Missing inputs: {latestBias?.missingInputs}</span>
          </div>
        </section>
      </div>

      {/* Bottom 2-Column Split: Open Demo Positions & Recent Immutable Audit Log */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Active Demo Positions ({openPositions.length})
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('positions')}
              className="text-xs font-medium hover:underline"
              style={{ color: 'var(--accent)' }}
            >
              Manage Positions
            </button>
          </div>
          {openPositions.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
              No open demo positions. Inspect CAB Scanner or Live Charts to review candidate setups.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                    <th className="py-2 pr-3 font-medium">Symbol</th>
                    <th className="py-2 pr-3 font-medium">Dir / Lots</th>
                    <th className="py-2 pr-3 font-medium text-right">Entry</th>
                    <th className="py-2 pr-3 font-medium text-right">Stop Loss</th>
                    <th className="py-2 pr-3 font-medium text-right">Risk</th>
                    <th className="py-2 font-medium text-right">Net P&L</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 font-mono tabular-nums">
                  {openPositions.map((pos) => (
                    <tr key={pos.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/30">
                      <td className="py-2.5 pr-3 font-medium text-slate-900 dark:text-white">
                        {pos.symbol}
                      </td>
                      <td className="py-2.5 pr-3">
                        {pos.direction} · {pos.lotSize}
                      </td>
                      <td className="py-2.5 pr-3 text-right">{pos.entryPrice}</td>
                      <td className="py-2.5 pr-3 text-right text-red-600 dark:text-red-400">
                        {pos.stopLoss}
                      </td>
                      <td className="py-2.5 pr-3 text-right">
                        {pos.openRiskPct.toFixed(2)}%
                      </td>
                      <td
                        className={`py-2.5 text-right font-medium ${
                          pos.netPnlUsd >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {pos.netPnlUsd >= 0 ? '+' : ''}${pos.netPnlUsd.toFixed(2)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="lg:col-span-5 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Recent Activity & Audit Log
            </h2>
            <button
              type="button"
              onClick={() => onNavigate('admin')}
              className="text-xs font-medium hover:underline"
              style={{ color: 'var(--accent)' }}
            >
              Full Audit
            </button>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800/70 max-h-60 overflow-y-auto">
            {auditLogs.slice(0, 6).map((log) => (
              <div key={log.id} className="py-2.5 text-xs space-y-0.5">
                <div className="flex items-center justify-between gap-2 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  <span>
                    {log.category} · {log.action}
                  </span>
                  <span>
                    {formatNyHms(log.timestamp, true)} · {formatUtcHms(log.timestamp, true)}
                  </span>
                </div>
                <div className="text-slate-700 dark:text-slate-300 leading-snug">
                  {log.detail}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
