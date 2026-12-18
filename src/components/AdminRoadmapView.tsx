import React from 'react';
import { Lock } from 'lucide-react';
import type { AppStateSnapshot } from '../types/cabnexa';
import { formatNyDateTime, formatUtcHms } from '../utils/timezone';

interface AdminRoadmapViewProps {
  state: AppStateSnapshot;
}

export const AdminRoadmapView: React.FC<AdminRoadmapViewProps> = ({ state }) => {
  const { account, roadmap, auditLogs } = state;

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
          Admin Panel, Phase-by-Phase Roadmap & Audit Log
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          System configuration, demo/real environment isolation, PRD Phase 0–14 rollout status, and immutable action history.
        </p>
      </div>

      {/* Environment Isolation & System Health */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-1.5">
          <div className="text-slate-500">Active Operating Mode</div>
          <div className="text-sm font-semibold text-slate-900 dark:text-white font-mono">
            {account.environment} ONLY (PRIVATE OWNER)
          </div>
          <div className="text-slate-500">
            Demo credentials and records isolated from real-account execution.
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-1.5">
          <div className="text-slate-500">Real-Account Activation Gate</div>
          <div className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-white font-mono">
            <Lock className="w-3.5 h-3.5" />
            <span>DISABLED UNTIL PHASE 14</span>
          </div>
          <div className="text-slate-500">
            Requires separate security, compliance, and risk verification.
          </div>
        </div>

        <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-1.5">
          <div className="text-slate-500">Service & Bridge Health</div>
          <div
            className={`text-sm font-semibold font-mono ${
              account.exnessBridgeConnected
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
            }`}
          >
            EXNESS BRIDGE: {account.exnessBridgeStatus}
          </div>
          <div className="text-slate-500 font-mono">
            API · Store: Online · Observation: {account.gatewayStatus} · Sync:{' '}
            {formatNyDateTime(account.lastSyncAt)} ({formatUtcHms(account.lastSyncAt, true)})
          </div>
        </div>
      </div>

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
