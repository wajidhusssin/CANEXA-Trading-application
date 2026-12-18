import React, { useState } from 'react';
import {
  Activity,
  BarChart3,
  BookOpen,
  Briefcase,
  Compass,
  FileText,
  Gauge,
  Layers,
  Menu,
  Moon,
  Radar,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react';
import type { AccentPreset, AutopilotState, BrokerAccount, NavSection } from '../types/cabnexa';

interface TerminalShellProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  accent: AccentPreset;
  onChangeAccent: (accent: AccentPreset) => void;
  account: BrokerAccount;
  autopilot: AutopilotState;
  onToggleEmergencyStop: () => void;
  children: React.ReactNode;
}

interface NavGroup {
  label: string;
  items: { id: NavSection; label: string; icon: React.ComponentType<{ className?: string }> }[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Trading Terminal',
    items: [
      { id: 'dashboard', label: 'Dashboard', icon: Gauge },
      { id: 'charts', label: 'Live Charts', icon: BarChart3 },
      { id: 'scanner', label: 'CAB Scanner', icon: Radar },
      { id: 'positions', label: 'Open Positions', icon: Briefcase },
      { id: 'journal', label: 'Trade Journal', icon: FileText },
    ],
  },
  {
    label: 'Strategy & Risk',
    items: [
      { id: 'strategy', label: 'CAB Strategy', icon: Layers },
      { id: 'risk', label: 'Risk & Capital', icon: ShieldCheck },
      { id: 'instruments', label: 'Instruments', icon: Activity },
    ],
  },
  {
    label: 'Intelligence',
    items: [
      { id: 'intelligence', label: 'Market Bias', icon: Compass },
      { id: 'learning', label: 'Learning Centre', icon: BookOpen },
    ],
  },
  {
    label: 'Operations',
    items: [
      { id: 'admin', label: 'Admin & Roadmap', icon: Settings },
    ],
  },
];

const ACCENTS: { id: AccentPreset; label: string; swatch: string }[] = [
  { id: 'emerald', label: 'Emerald', swatch: '#059669' },
  { id: 'cobalt', label: 'Cobalt', swatch: '#2563EB' },
  { id: 'amber', label: 'Amber', swatch: '#D97706' },
  { id: 'slate', label: 'Slate', swatch: '#475569' },
];

export const TerminalShell: React.FC<TerminalShellProps> = ({
  activeSection,
  onSelectSection,
  theme,
  onToggleTheme,
  accent,
  onChangeAccent,
  account,
  autopilot,
  onToggleEmergencyStop,
  children,
}) => {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const activeLabel =
    NAV_GROUPS.flatMap((g) => g.items).find((i) => i.id === activeSection)?.label ?? 'Dashboard';

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-white dark:bg-[#0F1521] border-r border-slate-200 dark:border-slate-800/80">
      <div className="p-4 space-y-6 overflow-y-auto">
        <div className="flex items-center justify-between px-2 pt-1">
          <div className="min-w-0">
            <div className="text-lg font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap">
              CABNEXA
            </div>
            <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
              {account.environment} ENVIRONMENT
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-white"
            aria-label="Close navigation menu"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="space-y-5" aria-label="Primary Navigation">
          {NAV_GROUPS.map((group) => (
            <div key={group.label} className="space-y-1">
              <div className="px-2.5 pb-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                {group.label}
              </div>
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onSelectSection(item.id);
                      setMobileNavOpen(false);
                    }}
                    style={
                      isActive
                        ? {
                            backgroundColor: 'var(--accent-subtle)',
                            color: 'var(--accent)',
                          }
                        : undefined
                    }
                    className={`w-full flex items-center gap-2.5 px-2.5 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                      isActive
                        ? 'font-semibold'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-white'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
      </div>

      <div className="p-4 border-t border-slate-200 dark:border-slate-800/80 space-y-2.5 text-xs">
        <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
          <span>Real Account</span>
          <span className="font-mono font-medium text-slate-900 dark:text-slate-200">
            {account.realModeEnabled ? 'ENABLED' : 'LOCKED'}
          </span>
        </div>
        <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
          <span>Broker Gateway</span>
          <span
            className={`font-mono font-medium ${
              account.connected
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
            }`}
          >
            {account.gatewayStatus}
          </span>
        </div>
        <div className="pt-1 text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
          {account.maskedAccountId}
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:block w-60 shrink-0 sticky top-0 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileNavOpen(false)}
          />
          <div className="relative w-64 max-w-full h-full z-10">{sidebarContent}</div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Clean breadcrumb left, explicit controls right */}
        <header className="sticky top-0 z-30 h-14 px-4 sm:px-6 flex items-center justify-between gap-4 bg-white/95 dark:bg-[#0F1521]/95 backdrop-blur border-b border-slate-200 dark:border-slate-800/80">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200"
              aria-label="Open navigation"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                {activeLabel}
              </span>
              <span className="text-slate-400 hidden sm:inline" aria-hidden="true">
                /
              </span>
              <span className="hidden sm:inline text-xs font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                {account.environment} · {account.brokerName}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {/* Accent Preset Selector */}
            <div
              className="hidden md:flex items-center gap-1.5 px-2 py-1 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50"
              role="group"
              aria-label="Accent color preset"
            >
              {ACCENTS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onChangeAccent(item.id)}
                  title={`Accent: ${item.label}`}
                  aria-label={`Set ${item.label} accent`}
                  className={`w-4 h-4 rounded-sm transition-transform ${
                    accent === item.id
                      ? 'ring-2 ring-offset-1 ring-slate-900 dark:ring-white dark:ring-offset-slate-900 scale-110'
                      : 'opacity-70 hover:opacity-100'
                  }`}
                  style={{ backgroundColor: item.swatch }}
                />
              ))}
            </div>

            {/* Moon / Sun Theme Toggle */}
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              {theme === 'dark' ? (
                <>
                  <Sun className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Light</span>
                </>
              ) : (
                <>
                  <Moon className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Dark</span>
                </>
              )}
            </button>

            {/* Emergency Stop Primary Safety Control */}
            <button
              type="button"
              onClick={onToggleEmergencyStop}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                autopilot.emergencyStopLocked
                  ? 'bg-red-600 text-white hover:bg-red-700'
                  : 'border border-red-300 dark:border-red-900/70 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40'
              }`}
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>{autopilot.emergencyStopLocked ? 'Unlock Stop' : 'Emergency Stop'}</span>
            </button>
          </div>
        </header>

        {/* Emergency Lock Banner if active */}
        {autopilot.emergencyStopLocked && (
          <div className="px-4 sm:px-6 py-2.5 bg-red-600 text-white text-xs font-medium flex items-center justify-between gap-4">
            <span>
              EMERGENCY STOP LOCK ACTIVE — All new demo entries are blocked. Existing position protection remains monitored.
            </span>
            <span className="font-mono whitespace-nowrap">RESTART-PERSISTENT LOCK</span>
          </div>
        )}

        <main className="flex-1 p-4 sm:p-6 max-w-[1440px] w-full mx-auto">
          {children}
        </main>
      </div>
    </div>
  );
};
