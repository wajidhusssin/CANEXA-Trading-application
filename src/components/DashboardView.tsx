import React from 'react';
import { ArrowUpRight, Lock, Pause, Play, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import type { AppStateSnapshot, NavSection } from '../types/cabnexa';

interface DashboardViewProps {
  state: AppStateSnapshot;
  onNavigate: (section: NavSection) => void;
  onToggleAutopilot: (field: 'scanningEnabled' | 'newEntriesEnabled') => void;
  onToggleBroker: () => void;
  onRunScan: () => void;
  scanningBusy: boolean;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  state,
  onNavigate,
  onToggleAutopilot,
  onToggleBroker,
  onRunScan,
  scanningBusy,
}) => {
  const { account, autopilot, riskSettings, positions, setups, biasReports, auditLogs, instruments } =
    state;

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

  return (
    <div className="space-y-6">
      {/* Environment & Account Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
            {account.environment} ACCOUNT · {account.maskedAccountId} · {account.platform}
          </div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white mt-0.5">
            Trading Intelligence Overview
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onToggleBroker}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            {account.connected ? <Wifi className="w-3.5 h-3.5" /> : <WifiOff className="w-3.5 h-3.5" />}
            <span>{account.connected ? 'Disconnect Gateway' : 'Reconnect Gateway'}</span>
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

      {/* Primary KPI Grid — Tabular Numerals */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800">
          <div className="text-xs text-slate-500 dark:text-slate-400">Demo Broker Equity</div>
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
            +${(unrealisedNet + realisedNet).toFixed(2)}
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
                DEMO ONLY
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
                    Requires all 6 gates + score &ge; 85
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

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-mono">
            <span>Last Scan: {new Date(autopilot.lastScanAt).toLocaleTimeString()}</span>
            <span>Feed Age: {account.dataFreshnessSec}s</span>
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
                  <span>{new Date(log.timestamp).toLocaleTimeString()}</span>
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
