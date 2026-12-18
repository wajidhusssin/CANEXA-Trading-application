import React, { useState } from 'react';
import { CheckCircle2, Download, RefreshCw, XCircle } from 'lucide-react';
import type {
  CabSetupDecision,
  DemoPosition,
  TradeJournalEntry,
} from '../types/cabnexa';
import { formatNyDateTime, formatUtcHms } from '../utils/timezone';

interface ScannerViewProps {
  setups: CabSetupDecision[];
  onRunScan: () => Promise<void>;
  onExecuteDemoSetup: (setupId: string) => Promise<void>;
  scanningBusy: boolean;
}

export const ScannerView: React.FC<ScannerViewProps> = ({
  setups,
  onRunScan,
  onExecuteDemoSetup,
  scanningBusy,
}) => {
  const [filter, setFilter] = useState<'ALL' | 'APPROVED' | 'WATCHLIST' | 'REJECTED'>('ALL');
  const [executingId, setExecutingId] = useState<string | null>(null);

  const filtered = setups.filter((s) => {
    if (filter === 'ALL') return true;
    if (filter === 'REJECTED') {
      return s.disposition === 'REJECTED' || s.disposition === 'INVALIDATED';
    }
    return s.disposition === filter;
  });

  const handleExec = async (id: string) => {
    setExecutingId(id);
    try {
      await onExecuteDemoSetup(id);
    } finally {
      setExecutingId(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
            CAB / VSA Market Scanner & Quality Gate
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Every setup receives a provisional 100-point score; mandatory gates override scores on any safety or validation failure.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 p-1 rounded-md bg-slate-100 dark:bg-slate-900">
            {(['ALL', 'APPROVED', 'WATCHLIST', 'REJECTED'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap ${
                  filter === tab
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={onRunScan}
            disabled={scanningBusy}
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanningBusy ? 'animate-spin' : ''}`} />
            <span>Rescan Watchlist</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {filtered.map((setup) => {
          const failedGates = setup.gates.filter((g) => !g.passed);
          return (
            <div
              key={setup.id}
              className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-sm font-semibold text-slate-900 dark:text-white">
                    {setup.symbol} · {setup.timeframe} · {setup.direction}
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    {setup.id} · {setup.volumeBasis} · {formatNyDateTime(setup.detectedAt)} ({formatUtcHms(setup.detectedAt, true)})
                  </div>
                </div>
                <div className="text-right font-mono">
                  <div
                    className={`text-xs font-semibold ${
                      setup.disposition === 'APPROVED'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : setup.disposition === 'WATCHLIST'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-red-600 dark:text-red-400'
                    }`}
                  >
                    {setup.disposition}
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Score {setup.score.total}/100
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2 p-2.5 rounded bg-slate-50 dark:bg-slate-900/60 text-xs font-mono tabular-nums">
                <div>
                  <div className="text-[10px] text-slate-500">Trigger</div>
                  <div>{setup.triggerLevel}</div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Stop Loss</div>
                  <div className="text-red-600 dark:text-red-400">{setup.stopLoss}</div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Rel Vol</div>
                  <div>{setup.relativeVolumeRatio}x</div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Risk / Lots</div>
                  <div>
                    {setup.riskPctOfEquity}% ({setup.calculatedLotSize})
                  </div>
                </div>
              </div>

              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                {setup.explanation}
              </p>

              {setup.sizingBlockedReason && (
                <div className="p-2 rounded bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-900/50 text-[11px] font-mono text-amber-800 dark:text-amber-300">
                  Sizing Blocked: {setup.sizingBlockedReason}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 text-xs">
                <div className="flex items-center gap-1.5 font-mono text-[11px]">
                  {failedGates.length === 0 ? (
                    <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      All 6 mandatory gates passed
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400">
                      <XCircle className="w-3.5 h-3.5" />
                      Failed: {failedGates.map((g) => g.gateId).join(', ')}
                    </span>
                  )}
                </div>

                {setup.disposition === 'APPROVED' && (
                  <button
                    type="button"
                    onClick={() => handleExec(setup.id)}
                    disabled={executingId === setup.id}
                    style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
                    className="px-3 py-1.5 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50"
                  >
                    {executingId === setup.id ? 'Executing...' : 'Execute Demo'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

interface PositionsViewProps {
  positions: DemoPosition[];
  onClosePosition: (id: string) => Promise<void>;
}

export const PositionsView: React.FC<PositionsViewProps> = ({ positions, onClosePosition }) => {
  const [closingId, setClosingId] = useState<string | null>(null);
  const open = positions.filter((p) => p.status === 'OPEN');
  const closed = positions.filter((p) => p.status === 'CLOSED');

  const handleClose = async (id: string) => {
    setClosingId(id);
    try {
      await onClosePosition(id);
    } finally {
      setClosingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
          Demo Positions & Execution Cost Breakdown
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          Every position requires an attached mandatory Stop Loss and reports gross vs net P&L after spread, commission, and swap.
        </p>
      </div>

      <section className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
          Open Demo Positions ({open.length})
        </h2>
        {open.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
            No open demo positions.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                  <th className="py-2 pr-3 font-medium">Position</th>
                  <th className="py-2 pr-3 font-medium">Symbol</th>
                  <th className="py-2 pr-3 font-medium text-right">Lots</th>
                  <th className="py-2 pr-3 font-medium text-right">Entry</th>
                  <th className="py-2 pr-3 font-medium text-right">SL / TP</th>
                  <th className="py-2 pr-3 font-medium text-right">Open Risk</th>
                  <th className="py-2 pr-3 font-medium text-right">Gross / Costs</th>
                  <th className="py-2 pr-3 font-medium text-right">Net P&L</th>
                  <th className="py-2 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 font-mono tabular-nums">
                {open.map((p) => (
                  <tr key={p.id}>
                    <td className="py-2.5 pr-3 text-slate-500">{p.id}</td>
                    <td className="py-2.5 pr-3 font-semibold text-slate-900 dark:text-white">
                      {p.symbol} ({p.direction})
                    </td>
                    <td className="py-2.5 pr-3 text-right">{p.lotSize}</td>
                    <td className="py-2.5 pr-3 text-right">{p.entryPrice}</td>
                    <td className="py-2.5 pr-3 text-right">
                      <span className="text-red-600 dark:text-red-400">{p.stopLoss}</span> /{' '}
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {p.takeProfit ?? '—'}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 text-right">
                      ${p.openRiskUsd.toFixed(2)} ({p.openRiskPct.toFixed(2)}%)
                    </td>
                    <td className="py-2.5 pr-3 text-right text-slate-500">
                      ${p.grossPnlUsd.toFixed(2)} / -${(p.spreadCostUsd + p.commissionUsd + Math.abs(p.swapUsd)).toFixed(2)}
                    </td>
                    <td
                      className={`py-2.5 pr-3 text-right font-semibold ${
                        p.netPnlUsd >= 0
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-red-600 dark:text-red-400'
                      }`}
                    >
                      {p.netPnlUsd >= 0 ? '+' : ''}${p.netPnlUsd.toFixed(2)}
                    </td>
                    <td className="py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => handleClose(p.id)}
                        disabled={closingId === p.id}
                        className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-xs font-sans font-medium hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                      >
                        {closingId === p.id ? 'Closing...' : 'Close Demo'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
          Closed Demo History ({closed.length})
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                <th className="py-2 pr-3 font-medium">Position</th>
                <th className="py-2 pr-3 font-medium">Symbol</th>
                <th className="py-2 pr-3 font-medium">Exit Reason</th>
                <th className="py-2 pr-3 font-medium text-right">Gross P&L</th>
                <th className="py-2 pr-3 font-medium text-right">Spread / Comm / Swap</th>
                <th className="py-2 font-medium text-right">Net P&L</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 font-mono tabular-nums">
              {closed.map((p) => (
                <tr key={p.id}>
                  <td className="py-2.5 pr-3 text-slate-500">{p.id}</td>
                  <td className="py-2.5 pr-3 font-semibold text-slate-900 dark:text-white">
                    {p.symbol} ({p.direction})
                  </td>
                  <td className="py-2.5 pr-3 font-sans text-slate-600 dark:text-slate-300">
                    {p.exitReason}
                  </td>
                  <td className="py-2.5 pr-3 text-right">${p.grossPnlUsd.toFixed(2)}</td>
                  <td className="py-2.5 pr-3 text-right text-slate-500">
                    -${p.spreadCostUsd.toFixed(2)} / -${p.commissionUsd.toFixed(2)} / $
                    {p.swapUsd.toFixed(2)}
                  </td>
                  <td
                    className={`py-2.5 text-right font-semibold ${
                      p.netPnlUsd >= 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-red-600 dark:text-red-400'
                    }`}
                  >
                    {p.netPnlUsd >= 0 ? '+' : ''}${p.netPnlUsd.toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

interface JournalViewProps {
  journal: TradeJournalEntry[];
}

export const JournalView: React.FC<JournalViewProps> = ({ journal }) => {
  const [filter, setFilter] = useState<'ALL' | 'EXECUTED_DEMO' | 'REJECTED' | 'CLOSED'>('ALL');
  const rows = journal.filter((j) => (filter === 'ALL' ? true : j.decision === filter));

  const exportCsv = () => {
    const headers = [
      'ID',
      'Environment',
      'Timestamp',
      'Symbol',
      'Timeframe',
      'Decision',
      'Score',
      'FailedGates',
      'RiskPct',
      'NetPnlUsd',
      'Explanation',
    ];
    const lines = rows.map((r) =>
      [
        r.id,
        r.environment,
        r.timestamp,
        r.symbol,
        r.timeframe,
        r.decision,
        r.qualityScore,
        r.failedGates.join('|'),
        r.riskPct,
        r.netPnlUsd ?? '',
        `"${r.explanation.replace(/"/g, '""')}"`,
      ].join(',')
    );
    const blob = new Blob([[headers.join(','), ...lines].join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cabnexa_demo_journal_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
            Automated Decision & Trade Journal
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Records every approved, closed, watchlist, rejected, and invalidated decision with strategy version, score, and failed gates.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 p-1 rounded-md bg-slate-100 dark:bg-slate-900">
            {(['ALL', 'EXECUTED_DEMO', 'CLOSED', 'REJECTED'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap ${
                  filter === tab
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={exportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      <div className="space-y-3">
        {rows.map((entry) => (
          <div
            key={entry.id}
            className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-mono">
                <span className="font-semibold text-slate-900 dark:text-white">
                  {entry.symbol} · {entry.timeframe}
                </span>
                <span aria-hidden="true">·</span>
                <span
                  className={`font-semibold ${
                    entry.decision === 'REJECTED'
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  {entry.decision}
                </span>
                <span aria-hidden="true">·</span>
                <span className="text-slate-500">Score {entry.qualityScore}/100</span>
              </div>
              <span className="font-mono text-slate-500 dark:text-slate-400">
                {formatNyDateTime(entry.timestamp)} ({formatUtcHms(entry.timestamp, true)}) · {entry.strategyVersion}
              </span>
            </div>

            <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
              {entry.explanation}
            </p>

            <div className="flex flex-wrap items-center gap-4 pt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
              <span>Entry {entry.actualFill ?? entry.proposedEntry}</span>
              <span>SL {entry.stopLoss}</span>
              <span>Risk {entry.riskPct}% (${entry.riskUsd.toFixed(2)})</span>
              <span>Combined Open Risk {entry.combinedOpenRiskPctAtDecision}%</span>
              {entry.failedGates.length > 0 && (
                <span className="text-red-600 dark:text-red-400">
                  Failed Gates: {entry.failedGates.join(', ')}
                </span>
              )}
              {typeof entry.netPnlUsd === 'number' && (
                <span className="text-emerald-600 dark:text-emerald-400">
                  Net P&L: ${entry.netPnlUsd.toFixed(2)} ({entry.rMultiple}R)
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
