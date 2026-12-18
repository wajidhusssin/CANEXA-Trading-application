import React from 'react';
import { Plug } from 'lucide-react';
import type {
  AppStateSnapshot,
  EnvironmentControlStatus,
  NavSection,
  RealOpeningReadinessResult,
} from '../types/cabnexa';
import { formatNyDateTime, formatUtcHms } from '../utils/timezone';
import { EnvironmentControlsPanel } from './EnvironmentControlsPanel';

interface AdminRoadmapViewProps {
  state: AppStateSnapshot;
  onNavigate?: (section: NavSection) => void;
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

export const AdminRoadmapView: React.FC<AdminRoadmapViewProps> = ({
  state,
  onNavigate,
  onToggleDemoStatus,
  onCheckRealReadiness,
  onOpenReal,
  onLockReal,
  onSetRealTradingAuth,
}) => {
  const { roadmap, auditLogs } = state;

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
            Owner Console, Environment Locks & Audit Log
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Independent DEMO/REAL Open & Lock controls, REAL readiness verification, Phase 0–14 rollout status, and immutable action history.
          </p>
        </div>
        {onNavigate && (
          <button
            type="button"
            onClick={() => onNavigate('broker-connections')}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
          >
            <Plug className="w-3.5 h-3.5 text-emerald-500" />
            <span>Open Broker Connections</span>
          </button>
        )}
      </div>

      {/* Unified Owner Console Environment Controls */}
      <EnvironmentControlsPanel
        state={state}
        onToggleDemoStatus={onToggleDemoStatus}
        onCheckRealReadiness={onCheckRealReadiness}
        onOpenReal={onOpenReal}
        onLockReal={onLockReal}
        onSetRealTradingAuth={onSetRealTradingAuth}
      />

      {/* Development Roadmap Phases 0-14 */}
      <section className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
          PRD Phase-by-Phase Upgrade Roadmap (Phases 0–14)
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <th className="py-2 pr-3 font-medium">Phase</th>
                <th className="py-2 pr-3 font-medium">Milestone</th>
                <th className="py-2 pr-3 font-medium">Deliverables</th>
                <th className="py-2 pr-3 font-medium">Exit Criteria</th>
                <th className="py-2 font-medium text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {roadmap.map((p) => (
                <tr key={p.phase}>
                  <td className="py-2.5 pr-3 font-mono text-slate-500">Phase {p.phase}</td>
                  <td className="py-2.5 pr-3 font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                    {p.name}
                  </td>
                  <td className="py-2.5 pr-3 text-slate-600 dark:text-slate-300">{p.deliverables}</td>
                  <td className="py-2.5 pr-3 text-slate-500 dark:text-slate-400">{p.exitCriteria}</td>
                  <td
                    className={`py-2.5 text-right font-mono font-semibold whitespace-nowrap ${
                      p.status === 'Active Baseline'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : p.status === 'In Progress'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-slate-500'
                    }`}
                  >
                    {p.status}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Immutable Audit Log */}
      <section className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
          Immutable Audit Log ({auditLogs.length} Records)
        </h2>
        <div className="overflow-x-auto max-h-80 overflow-y-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <th className="py-2 pr-3 font-medium">Timestamp</th>
                <th className="py-2 pr-3 font-medium">Category</th>
                <th className="py-2 pr-3 font-medium">Action</th>
                <th className="py-2 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {auditLogs.map((log) => (
                <tr key={log.id}>
                  <td className="py-2 pr-3 font-mono text-slate-500 whitespace-nowrap">
                    {formatNyDateTime(log.timestamp)} · {formatUtcHms(log.timestamp, true)}
                  </td>
                  <td className="py-2 pr-3 font-mono">{log.category}</td>
                  <td className="py-2 pr-3 font-mono font-medium text-slate-900 dark:text-slate-200">
                    {log.action}
                  </td>
                  <td className="py-2 text-slate-600 dark:text-slate-300">{log.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
