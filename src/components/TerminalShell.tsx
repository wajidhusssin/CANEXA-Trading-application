import React, { useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bell,
  BookOpen,
  Briefcase,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Compass,
  FileText,
  Gauge,
  Layers,
  Lock,
  Menu,
  Moon,
  Plug,
  Radar,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sun,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  AccentPreset,
  AutopilotState,
  BrokerAccount,
  CabNotification,
  EnvironmentControlState,
  NavSection,
  NotificationSettingsState,
} from '../types/cabnexa';
import { formatNyHms, formatUtcHms, getNewYorkZoneInfo } from '../utils/timezone';

interface TerminalShellProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  accent: AccentPreset;
  onChangeAccent: (accent: AccentPreset) => void;
  account: BrokerAccount;
  autopilot: AutopilotState;
  environmentControls?: EnvironmentControlState;
  onLockReal?: (reason?: string) => void;
  onToggleEmergencyStop: () => void;
  notifications: CabNotification[];
  notificationSettings?: NotificationSettingsState;
  onUpdateNotificationSettings?: (settings: NotificationSettingsState) => void;
  onMarkNotificationRead: (id: string) => void;
  onMarkAllNotificationsRead: (environment?: 'ALL' | 'DEMO' | 'REAL') => void;
  onClearNotifications: (environment?: 'ALL' | 'DEMO' | 'REAL') => void;
  children: React.ReactNode;
}

interface NavChildItem {
  id: NavSection;
  label: string;
}

interface NavItem {
  id: NavSection;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  children?: NavChildItem[];
}

interface NavGroup {
  label: string;
  items: NavItem[];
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
      {
        id: 'broker-connections',
        label: 'Broker Gateway',
        icon: Plug,
        children: [{ id: 'broker-connections', label: 'Broker Connections' }],
      },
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
  environmentControls,
  onLockReal,
  onToggleEmergencyStop,
  notifications,
  notificationSettings,
  onUpdateNotificationSettings,
  onMarkNotificationRead,
  onMarkAllNotificationsRead,
  onClearNotifications,
  children,
}) => {
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [brokerGatewayOpen, setBrokerGatewayOpen] = useState(true);
  const [notifModalOpen, setNotifModalOpen] = useState(false);
  const [showSettingsView, setShowSettingsView] = useState(false);
  const [settingsEnvTab, setSettingsEnvTab] = useState<'DEMO' | 'REAL'>('DEMO');

  const [selectedEnv, setSelectedEnv] = useState<'ALL' | 'DEMO' | 'REAL'>('ALL');
  const [notifFilter, setNotifFilter] = useState<'ALL' | 'UNREAD' | 'CAB' | 'EXEC' | 'ALERT'>('ALL');
  const [notifSearch, setNotifSearch] = useState('');
  const [soundMuted, setSoundMuted] = useState<boolean>(() => {
    return localStorage.getItem('cabnexa_sound_muted') === 'true';
  });
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Local editable settings draft
  const [localSettings, setLocalSettings] = useState<NotificationSettingsState>(() => {
    return (
      notificationSettings || {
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
      }
    );
  });

  useEffect(() => {
    if (notificationSettings) {
      setLocalSettings(notificationSettings);
    }
  }, [notificationSettings]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const toggleSoundMute = () => {
    const next = !soundMuted;
    setSoundMuted(next);
    localStorage.setItem('cabnexa_sound_muted', String(next));
    if (onUpdateNotificationSettings) {
      onUpdateNotificationSettings({
        ...localSettings,
        soundMuted: next,
      });
    }
  };

  const handleSaveSettings = () => {
    if (onUpdateNotificationSettings) {
      onUpdateNotificationSettings(localSettings);
    }
    setShowSettingsView(false);
  };

  // Environment independent calculation
  const demoNotifs = notifications.filter((n) => n.environment === 'DEMO');
  const realNotifs = notifications.filter((n) => n.environment === 'REAL');
  const demoUnreadCount = demoNotifs.filter((n) => !n.read).length;
  const realUnreadCount = realNotifs.filter((n) => !n.read).length;
  const totalUnreadCount = notifications.filter((n) => !n.read).length;

  const envFilteredNotifications = notifications.filter((n) => {
    if (selectedEnv === 'DEMO') return n.environment === 'DEMO';
    if (selectedEnv === 'REAL') return n.environment === 'REAL';
    return true;
  });

  const filteredNotifications = envFilteredNotifications.filter((n) => {
    const f = notifFilter;
    if (f === 'UNREAD' && n.read) return false;
    if (
      f === 'CAB' &&
      n.eventType !== 'CAB_GENERATED' &&
      n.eventType !== 'CAB_CONFIRMED' &&
      n.eventType !== 'CAB_TRIGGER_CONFIRMED' &&
      n.eventType !== 'CAB_INVALIDATED' &&
      n.eventType !== 'SETUP_INVALIDATED'
    ) {
      return false;
    }
    if (
      f === 'EXEC' &&
      n.eventType !== 'ENTRY_EXECUTED' &&
      n.eventType !== 'PARTIAL_FILL' &&
      n.eventType !== 'TRADE_CLOSED' &&
      n.eventType !== 'PARTIAL_CLOSE'
    ) {
      return false;
    }
    if (
      f === 'ALERT' &&
      n.eventType !== 'EMERGENCY_STOP' &&
      n.eventType !== 'EMERGENCY_STOP_ACTIVATED' &&
      n.eventType !== 'BROKER_STATUS' &&
      n.eventType !== 'BROKER_DISCONNECTED' &&
      n.eventType !== 'BROKER_RECONNECTED' &&
      n.eventType !== 'MARKET_FEED_STATUS' &&
      n.eventType !== 'MARKET_DATA_STALE' &&
      n.eventType !== 'RISK_REJECTED' &&
      n.eventType !== 'BROKER_REJECTED' &&
      n.eventType !== 'ORDER_REJECTED' &&
      n.eventType !== 'REAL_ENVIRONMENT_OPENED' &&
      n.eventType !== 'REAL_ENVIRONMENT_LOCKED' &&
      n.eventType !== 'REAL_TRADING_AUTHORIZED' &&
      n.eventType !== 'REAL_TRADING_REVOKED' &&
      n.eventType !== 'REAL_READINESS_FAILED' &&
      n.eventType !== 'DEMO_ENVIRONMENT_TOGGLED'
    ) {
      return false;
    }

    const q = notifSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      n.title.toLowerCase().includes(q) ||
      n.message.toLowerCase().includes(q) ||
      (n.symbol && n.symbol.toLowerCase().includes(q)) ||
      (n.brokerName && n.brokerName.toLowerCase().includes(q)) ||
      (n.maskedAccountId && n.maskedAccountId.toLowerCase().includes(q)) ||
      (n.cabId && n.cabId.toLowerCase().includes(q)) ||
      (n.tradeId && n.tradeId.toLowerCase().includes(q))
    );
  });

  const nyZone = getNewYorkZoneInfo(nowMs);
  const activeLabel = (() => {
    for (const group of NAV_GROUPS) {
      for (const item of group.items) {
        if (item.children) {
          const child = item.children.find((c) => c.id === activeSection);
          if (child) return child.label;
        }
        if (item.id === activeSection) return item.label;
      }
    }
    return 'Dashboard';
  })();

  const sidebarContent = (
    <div className="flex h-full flex-col justify-between bg-white dark:bg-[#0F1521] border-r border-slate-200 dark:border-slate-800/80">
      <div className="p-4 space-y-6 overflow-y-auto">
        <div className="flex items-center justify-between px-2 pt-1 gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <img
              src="/public/assets/aistudio/image_30326a2d.png"
              alt="CABNEXA Logo"
              className="w-8 h-8 rounded-full object-cover shadow-sm shrink-0 border border-slate-200 dark:border-slate-700"
            />
            <div className="min-w-0">
              <div className="text-base font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap">
                CABNEXA
              </div>
              <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                {account.environment} ENVIRONMENT
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:hover:text-white shrink-0"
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
                const hasChildren = Boolean(item.children && item.children.length > 0);
                const isChildActive = Boolean(
                  item.children?.some((child) => child.id === activeSection)
                );
                const isActive = activeSection === item.id;

                if (hasChildren && item.children) {
                  return (
                    <div key={`${item.label}-${item.id}`} className="space-y-1">
                      <button
                        type="button"
                        onClick={() => {
                          setBrokerGatewayOpen((prev) => !prev);
                          if (!isChildActive) {
                            onSelectSection(item.id);
                            setMobileNavOpen(false);
                          }
                        }}
                        aria-expanded={brokerGatewayOpen}
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap ${
                          isChildActive
                            ? 'text-slate-900 dark:text-white bg-slate-100/80 dark:bg-slate-800/50'
                            : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <Icon className="w-4 h-4 shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </span>
                        {brokerGatewayOpen ? (
                          <ChevronDown className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-slate-400" />
                        )}
                      </button>

                      {brokerGatewayOpen && (
                        <div className="ml-4 pl-2.5 border-l border-slate-200 dark:border-slate-700/80 space-y-1">
                          {item.children.map((child) => {
                            const childActive = activeSection === child.id;
                            return (
                              <button
                                key={child.id}
                                type="button"
                                onClick={() => {
                                  onSelectSection(child.id);
                                  setMobileNavOpen(false);
                                }}
                                style={
                                  childActive
                                    ? {
                                        backgroundColor: 'var(--accent-subtle)',
                                        color: 'var(--accent)',
                                      }
                                    : undefined
                                }
                                className={`w-full flex items-center gap-2 px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                                  childActive
                                    ? 'font-semibold'
                                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-white'
                                }`}
                              >
                                <span
                                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                    account.exnessBridgeConnected
                                      ? 'bg-emerald-500'
                                      : 'bg-slate-400 dark:bg-slate-500'
                                  }`}
                                  aria-hidden="true"
                                />
                                <span className="truncate">{child.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                }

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

      <div className="p-4 border-t border-slate-200 dark:border-slate-800/80 space-y-2 text-xs">
        <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
          <span>DEMO Env</span>
          <span className="font-mono font-semibold text-blue-600 dark:text-blue-400">
            {environmentControls?.demoStatus ?? 'OPEN'}
          </span>
        </div>
        <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
          <span>REAL Env</span>
          <span
            className={`font-mono font-semibold ${
              environmentControls?.realStatus === 'OPEN'
                ? 'text-red-500'
                : 'text-amber-600 dark:text-amber-400'
            }`}
          >
            {environmentControls?.realStatus ?? 'LOCKED'}
          </span>
        </div>
        <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
          <span>REAL Trading</span>
          <span className="font-mono font-medium text-slate-900 dark:text-slate-200">
            {environmentControls?.realTradingAuthorized ? 'ENABLED' : 'DISABLED'}
          </span>
        </div>
        <div className="flex items-center justify-between text-slate-600 dark:text-slate-400">
          <span>Exness Bridge</span>
          <span
            className={`font-mono font-semibold ${
              account.exnessBridgeConnected
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'text-red-500 dark:text-red-400'
            }`}
          >
            {account.exnessBridgeStatus}
          </span>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen flex bg-slate-50 dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100 font-sans">
      {/* Desktop Sidebar Navigation */}
      <aside className="hidden lg:block w-64 shrink-0 sticky top-0 h-screen z-20">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer Navigation */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileNavOpen(false)}
          />
          <div className="relative w-64 max-w-full h-full z-10">{sidebarContent}</div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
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
              <span
                className={`hidden sm:inline text-xs font-mono whitespace-nowrap ${
                  account.exnessBridgeConnected
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {account.environment} ·{' '}
                {account.exnessBridgeConnected
                  ? 'EXNESS BRIDGE: CONNECTED'
                  : 'EXNESS BRIDGE: DISCONNECTED'}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div
              className="hidden xl:flex items-center gap-2 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 font-mono text-[11px] tabular-nums text-slate-600 dark:text-slate-300 whitespace-nowrap"
              title="Display timezone: America/New_York (automatic EDT/EST DST). Internal candles and storage remain UTC."
            >
              <span className="font-semibold text-slate-900 dark:text-white">
                {formatNyHms(nowMs)} {nyZone.abbr} ({nyZone.offsetLabel})
              </span>
              <span className="text-slate-400" aria-hidden="true">
                ·
              </span>
              <span>{formatUtcHms(nowMs, true)}</span>
            </div>

            {/* Notification Bell Button with Independent DEMO & REAL unread indicators */}
            <button
              type="button"
              onClick={() => {
                setShowSettingsView(false);
                setNotifModalOpen(true);
              }}
              aria-label="Open notification centre"
              title={`Notification Centre: ${demoUnreadCount} Demo unread, ${realUnreadCount} Real unread`}
              className="relative p-2 rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors flex items-center gap-1.5"
            >
              <Bell className="w-4 h-4" />
              {totalUnreadCount > 0 && (
                <div className="flex items-center gap-1">
                  {demoUnreadCount > 0 && (
                    <span
                      title={`${demoUnreadCount} unread DEMO notifications`}
                      className="px-1 py-0.2 rounded bg-blue-600 text-white font-mono text-[9px] font-bold leading-none"
                    >
                      D:{demoUnreadCount}
                    </span>
                  )}
                  {realUnreadCount > 0 && (
                    <span
                      title={`${realUnreadCount} unread REAL notifications`}
                      className="px-1 py-0.2 rounded bg-amber-600 text-white font-mono text-[9px] font-bold leading-none"
                    >
                      R:{realUnreadCount}
                    </span>
                  )}
                </div>
              )}
            </button>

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

            {/* Always-Visible REAL LOCK Safety Control */}
            <button
              type="button"
              onClick={() => {
                if (environmentControls?.realStatus === 'OPEN' && onLockReal) {
                  onLockReal('Owner clicked always-visible header REAL LOCK button.');
                } else {
                  onSelectSection('admin');
                }
              }}
              title={
                environmentControls?.realStatus === 'OPEN'
                  ? 'Click to IMMEDIATELY LOCK REAL environment and block all new REAL entries'
                  : 'REAL environment is LOCKED (click to open Owner Console)'
              }
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-mono font-bold transition-colors whitespace-nowrap shrink-0 ${
                environmentControls?.realStatus === 'OPEN'
                  ? 'bg-amber-600 text-white hover:bg-red-600'
                  : 'border border-amber-300 dark:border-amber-800/80 text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/30'
              }`}
            >
              <Lock className="w-3.5 h-3.5" />
              <span>
                {environmentControls?.realStatus === 'OPEN' ? 'LOCK REAL' : 'REAL: LOCKED'}
              </span>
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

        {/* Active REAL Environment Prominent Warning Banner */}
        {environmentControls?.realStatus === 'OPEN' && !autopilot.emergencyStopLocked && (
          <div className="bg-amber-600 text-white px-4 py-2 flex items-center justify-between text-xs font-medium shadow-inner">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 shrink-0" />
              <span>
                <strong>REAL ENVIRONMENT OPEN ({environmentControls.realMaskedAccountId})</strong> — REAL Trading Authorization:{' '}
                <strong>{environmentControls.realTradingAuthorized ? 'ENABLED' : 'DISABLED'}</strong>.
              </span>
            </div>
            {onLockReal && (
              <button
                type="button"
                onClick={() => onLockReal('Owner triggered LOCK REAL from top warning banner.')}
                className="px-2.5 py-1 rounded bg-white text-amber-800 text-[11px] font-bold hover:bg-amber-50"
              >
                LOCK REAL NOW
              </button>
            )}
          </div>
        )}

        {/* Emergency Stop Warning Banner */}
        {autopilot.emergencyStopLocked && (
          <div className="bg-red-600 text-white px-4 py-2.5 flex items-center justify-between text-xs font-medium shadow-inner">
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>
                EMERGENCY STOP LOCKED: All autonomous scanning and entry execution are blocked (REAL forcibly LOCKED).
                {autopilot.lockReason ? ` (${autopilot.lockReason})` : ''}
              </span>
            </div>
            <button
              type="button"
              onClick={onToggleEmergencyStop}
              className="px-2.5 py-1 rounded bg-white text-red-700 text-[11px] font-bold hover:bg-red-50"
            >
              Unlock Terminal
            </button>
          </div>
        )}

        <main className="flex-1 p-4 sm:p-6 max-w-[1440px] w-full mx-auto">
          {children}
        </main>
      </div>

      {/* Notification Centre Modal with DEMO & REAL Support */}
      {notifModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-sm">
          <div className="relative w-full max-w-3xl max-h-[88vh] flex flex-col rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden text-xs">
            {/* Modal Header */}
            <div className="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
              <div className="flex items-center gap-2.5 min-w-0">
                <Bell className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <div className="min-w-0">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                    CABNEXA Notification Centre
                  </h2>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    Strict DEMO & REAL Exness signal delivery, verified broker fills, and alerts
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowSettingsView(!showSettingsView)}
                  title="Configure DEMO & REAL notification preferences"
                  className={`p-2 rounded-md border transition-colors flex items-center gap-1.5 ${
                    showSettingsView
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 border-transparent'
                      : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Sliders className="w-4 h-4" />
                  <span className="hidden sm:inline font-medium">Settings</span>
                </button>

                <button
                  type="button"
                  onClick={toggleSoundMute}
                  title={soundMuted ? 'Unmute master alert sounds' : 'Mute master alert sounds'}
                  className="p-2 rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  {soundMuted ? (
                    <VolumeX className="w-4 h-4 text-red-500" />
                  ) : (
                    <Volume2 className="w-4 h-4 text-emerald-600" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setNotifModalOpen(false)}
                  className="p-2 rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                  aria-label="Close modal"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Content Body: Either Settings View or Live Feed View */}
            {showSettingsView ? (
              <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-slate-50 dark:bg-slate-900/40">
                {/* Settings Environment Sub-tabs */}
                <div className="flex items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSettingsEnvTab('DEMO')}
                      className={`px-3 py-1.5 rounded-md font-bold transition-all text-xs flex items-center gap-1.5 ${
                        settingsEnvTab === 'DEMO'
                          ? 'bg-blue-600 text-white shadow-sm'
                          : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <span>DEMO Settings</span>
                      <span className="text-[10px] opacity-80">(Exness Demo)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setSettingsEnvTab('REAL')}
                      className={`px-3 py-1.5 rounded-md font-bold transition-all text-xs flex items-center gap-1.5 ${
                        settingsEnvTab === 'REAL'
                          ? 'bg-amber-600 text-white shadow-sm'
                          : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700'
                      }`}
                    >
                      <Shield className="w-3.5 h-3.5" />
                      <span>REAL Settings</span>
                      <span className="text-[10px] opacity-80">(Exness Real)</span>
                    </button>
                  </div>

                  <span className="text-[11px] font-mono text-slate-500">
                    Independent Environment Controls
                  </span>
                </div>

                {/* Safety disclosure */}
                <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-xs space-y-1">
                  <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-600" />
                    <span>Safety Architecture & Isolation</span>
                  </div>
                  <p className="text-slate-600 dark:text-slate-400 leading-relaxed text-[11px]">
                    Disabling notifications does not disable market monitoring, trading safety controls, or broker reconciliation.
                    REAL notifications can be enabled independently of REAL trading authorization.
                    REAL execution remains disabled by default (<span className="font-mono text-red-500">realModeEnabled: false</span>) and requires an authenticated Exness Real MT5 bridge session.
                    The immutable 2% maximum combined open-risk ceiling is continuously enforced.
                  </p>
                </div>

                {/* Config Controls for selected environment */}
                {settingsEnvTab === 'DEMO' ? (
                  <div className="space-y-4 bg-white dark:bg-slate-900 p-4 rounded-lg border border-slate-200 dark:border-slate-800">
                    <h3 className="font-bold text-slate-900 dark:text-white flex items-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-full bg-blue-500" />
                      DEMO Environment Notification Configuration
                    </h3>

                    <div className="space-y-3">
                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            Enable DEMO Notifications
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Deliver in-app real-time alerts for Demo setups and executions
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.demo.enabled}
                          onChange={(e) =>
                            setLocalSettings({
                              ...localSettings,
                              demo: { ...localSettings.demo, enabled: e.target.checked },
                            })
                          }
                          className="w-4 h-4 accent-blue-600 rounded"
                        />
                      </label>

                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            DEMO CAB Alert Sound (Chime)
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Audible double sine chime when valid Demo CAB setup is detected
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.demo.cabAlertSound}
                          onChange={(e) =>
                            setLocalSettings({
                              ...localSettings,
                              demo: { ...localSettings.demo, cabAlertSound: e.target.checked },
                            })
                          }
                          className="w-4 h-4 accent-blue-600 rounded"
                        />
                      </label>

                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            DEMO Entry Execution Sound (Fanfare)
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Audible fanfare chime strictly upon broker-confirmed demo fill
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.demo.entryExecutionSound}
                          onChange={(e) =>
                            setLocalSettings({
                              ...localSettings,
                              demo: { ...localSettings.demo, entryExecutionSound: e.target.checked },
                            })
                          }
                          className="w-4 h-4 accent-blue-600 rounded"
                        />
                      </label>

                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            Desktop Push Notifications
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Send desktop browser alerts with [DEMO] identifier prefix
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.demo.desktopNotifications}
                          onChange={(e) => {
                            if (e.target.checked && 'Notification' in window && Notification.permission !== 'granted') {
                              Notification.requestPermission();
                            }
                            setLocalSettings({
                              ...localSettings,
                              demo: { ...localSettings.demo, desktopNotifications: e.target.checked },
                            })
                          }}
                          className="w-4 h-4 accent-blue-600 rounded"
                        />
                      </label>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4 bg-white dark:bg-slate-900 p-4 rounded-lg border border-slate-200 dark:border-slate-800">
                    <h3 className="font-bold text-slate-900 dark:text-white flex items-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-full bg-amber-500" />
                      REAL Environment Notification Configuration
                    </h3>

                    <div className="space-y-3">
                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            Enable REAL Notifications
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Monitor real market data and real broker events independently of execution
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.real.enabled}
                          onChange={(e) =>
                            setLocalSettings({
                              ...localSettings,
                              real: { ...localSettings.real, enabled: e.target.checked },
                            })
                          }
                          className="w-4 h-4 accent-amber-600 rounded"
                        />
                      </label>

                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            REAL CAB Alert Sound (Chime)
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Audible chime for setups detected on authenticated REAL broker feed
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.real.cabAlertSound}
                          onChange={(e) =>
                            setLocalSettings({
                              ...localSettings,
                              real: { ...localSettings.real, cabAlertSound: e.target.checked },
                            })
                          }
                          className="w-4 h-4 accent-amber-600 rounded"
                        />
                      </label>

                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            REAL Entry Execution Sound (Fanfare)
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Only triggered upon authenticated REAL broker confirmed fills
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.real.entryExecutionSound}
                          onChange={(e) =>
                            setLocalSettings({
                              ...localSettings,
                              real: { ...localSettings.real, entryExecutionSound: e.target.checked },
                            })
                          }
                          className="w-4 h-4 accent-amber-600 rounded"
                        />
                      </label>

                      <label className="flex items-center justify-between p-2 rounded hover:bg-slate-50 dark:hover:bg-slate-800/50 cursor-pointer">
                        <div>
                          <div className="font-medium text-slate-900 dark:text-white">
                            Desktop Push Notifications
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Send desktop browser alerts with [REAL] identifier prefix
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={localSettings.real.desktopNotifications}
                          onChange={(e) => {
                            if (e.target.checked && 'Notification' in window && Notification.permission !== 'granted') {
                              Notification.requestPermission();
                            }
                            setLocalSettings({
                              ...localSettings,
                              real: { ...localSettings.real, desktopNotifications: e.target.checked },
                            })
                          }}
                          className="w-4 h-4 accent-amber-600 rounded"
                        />
                      </label>
                    </div>
                  </div>
                )}

                {/* Save Settings Bar */}
                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowSettingsView(false)}
                    className="px-3.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveSettings}
                    className="px-4 py-1.5 rounded-md bg-emerald-600 text-white font-semibold hover:bg-emerald-700 flex items-center gap-1.5 shadow-sm"
                  >
                    <Check className="w-4 h-4" />
                    <span>Save Settings</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* Environment Selector Bar */}
                <div className="p-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSelectedEnv('ALL')}
                      className={`flex-1 flex items-center justify-center gap-2 py-1.5 px-3 rounded-md font-semibold text-xs transition-all ${
                        selectedEnv === 'ALL'
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm border border-slate-200 dark:border-slate-700'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      <span>ALL ENVIRONMENTS</span>
                      <span className="font-mono text-[10px] px-1.5 py-0.2 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                        {notifications.length}
                      </span>
                      {totalUnreadCount > 0 && (
                        <span className="w-2 h-2 rounded-full bg-emerald-500" title={`${totalUnreadCount} unread`} />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => setSelectedEnv('DEMO')}
                      className={`flex-1 flex items-center justify-center gap-2 py-1.5 px-3 rounded-md font-semibold text-xs transition-all ${
                        selectedEnv === 'DEMO'
                          ? 'bg-blue-600 text-white shadow-sm'
                          : 'text-slate-600 dark:text-slate-400 hover:text-blue-600 dark:hover:text-blue-400'
                      }`}
                    >
                      <span>DEMO</span>
                      <span
                        className={`font-mono text-[10px] px-1.5 py-0.2 rounded-full ${
                          selectedEnv === 'DEMO'
                            ? 'bg-blue-700 text-blue-100'
                            : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {demoNotifs.length}
                      </span>
                      {demoUnreadCount > 0 && (
                        <span className="px-1.5 py-0.2 text-[9px] font-bold rounded-full bg-emerald-400 text-slate-900">
                          {demoUnreadCount} new
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => setSelectedEnv('REAL')}
                      className={`flex-1 flex items-center justify-center gap-2 py-1.5 px-3 rounded-md font-semibold text-xs transition-all ${
                        selectedEnv === 'REAL'
                          ? 'bg-amber-600 text-white shadow-sm'
                          : 'text-slate-600 dark:text-slate-400 hover:text-amber-600 dark:hover:text-amber-400'
                      }`}
                    >
                      <Shield className="w-3.5 h-3.5" />
                      <span>REAL</span>
                      <span
                        className={`font-mono text-[10px] px-1.5 py-0.2 rounded-full ${
                          selectedEnv === 'REAL'
                            ? 'bg-amber-700 text-amber-100'
                            : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        {realNotifs.length}
                      </span>
                      {realUnreadCount > 0 && (
                        <span className="px-1.5 py-0.2 text-[9px] font-bold rounded-full bg-red-500 text-white">
                          {realUnreadCount} new
                        </span>
                      )}
                    </button>
                  </div>
                </div>

                {/* Filter & Search Bar */}
                <div className="p-3 sm:p-4 border-b border-slate-200 dark:border-slate-800 space-y-3 bg-white dark:bg-[#111827]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                      {(['ALL', 'UNREAD', 'CAB', 'EXEC', 'ALERT'] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => setNotifFilter(f)}
                          className={`px-3 py-1 rounded-md font-medium transition-colors whitespace-nowrap ${
                            notifFilter === f
                              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900'
                              : 'bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                          }`}
                        >
                          {f === 'ALL' && `All (${envFilteredNotifications.length})`}
                          {f === 'UNREAD' &&
                            `Unread (${envFilteredNotifications.filter((n) => !n.read).length})`}
                          {f === 'CAB' && 'CAB Signals'}
                          {f === 'EXEC' && 'Executions'}
                          {f === 'ALERT' && 'Alerts'}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onMarkAllNotificationsRead(selectedEnv)}
                        disabled={envFilteredNotifications.filter((n) => !n.read).length === 0}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <CheckCheck className="w-3.5 h-3.5 text-emerald-600" />
                        <span>Mark All Read</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onClearNotifications(selectedEnv)}
                        disabled={envFilteredNotifications.length === 0}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-200 dark:border-slate-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Clear</span>
                      </button>
                    </div>
                  </div>

                  <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={notifSearch}
                      onChange={(e) => setNotifSearch(e.target.value)}
                      placeholder={`Search ${selectedEnv === 'ALL' ? 'all' : selectedEnv} notifications by symbol, account, message, or ID...`}
                      className="w-full pl-9 pr-3 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                    />
                  </div>
                </div>

                {/* Notification List */}
                <div className="flex-1 overflow-y-auto p-4 space-y-3 max-h-[50vh]">
                  {filteredNotifications.length === 0 ? (
                    <div className="text-center py-12 text-slate-500 dark:text-slate-400 font-mono text-xs">
                      No notifications match the selected environment and filters.
                    </div>
                  ) : (
                    filteredNotifications.map((n) => {
                      const isReal = n.environment === 'REAL';
                      return (
                        <div
                          key={n.id}
                          className={`p-3.5 rounded-lg border transition-colors flex items-start justify-between gap-3 ${
                            n.read
                              ? 'bg-white dark:bg-slate-900/40 border-slate-200 dark:border-slate-800 opacity-80'
                              : isReal
                                ? 'bg-amber-50/50 dark:bg-amber-950/20 border-amber-300 dark:border-amber-800/70'
                                : 'bg-blue-50/40 dark:bg-blue-950/20 border-blue-200 dark:border-blue-900/60'
                          }`}
                        >
                          <div className="space-y-1.5 min-w-0 flex-1">
                            {/* Top Badges Row */}
                            <div className="flex flex-wrap items-center gap-2">
                              {!n.read && (
                                <span
                                  className={`w-2 h-2 rounded-full shrink-0 ${
                                    isReal ? 'bg-amber-500' : 'bg-blue-500'
                                  }`}
                                  title="Unread"
                                />
                              )}

                              {/* Environment Label */}
                              <span
                                className={`font-mono text-[10px] font-bold px-2 py-0.5 rounded flex items-center gap-1 ${
                                  isReal
                                    ? 'bg-amber-500/20 border border-amber-500/40 text-amber-800 dark:text-amber-300'
                                    : 'bg-blue-500/20 border border-blue-500/40 text-blue-800 dark:text-blue-300'
                                }`}
                              >
                                {isReal && <Shield className="w-3 h-3 text-amber-600" />}
                                <span>{n.environment}</span>
                              </span>

                              {/* Masked Broker & Account ID */}
                              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                {n.brokerName || (isReal ? 'Exness Real (MT5)' : 'Exness Demo')} ·{' '}
                                {n.maskedAccountId || (isReal ? 'EXN-REAL-••••9012' : 'EXN-DEMO-••••4821')}
                              </span>

                              {/* Delivery status */}
                              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                <span>{n.deliveryStatus || 'DELIVERED'}</span>
                              </span>

                              {/* Event Type */}
                              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                {n.eventType}
                              </span>

                              {/* Direction and Timeframe where present */}
                              {n.direction && (
                                <span
                                  className={`font-mono text-[10px] font-bold px-1.5 py-0.5 rounded ${
                                    n.direction === 'BUY' || n.direction === 'LONG' || n.direction === 'BULLISH'
                                      ? 'bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                                      : 'bg-red-100 dark:bg-red-950/50 text-red-700 dark:text-red-300'
                                  }`}
                                >
                                  {n.direction}
                                </span>
                              )}

                              {n.timeframe && (
                                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                                  {n.timeframe}
                                </span>
                              )}
                            </div>

                            {/* Title & Message */}
                            <div className="font-bold text-slate-900 dark:text-white">
                              {n.title}
                            </div>
                            <p className="text-slate-700 dark:text-slate-300 leading-relaxed text-[11px]">
                              {n.message}
                            </p>

                            {/* Metadata Badges */}
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[10px] font-mono">
                              {n.cabId && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                  CAB: {n.cabId}
                                </span>
                              )}
                              {(n.brokerOrderId || n.brokerPositionId || n.tradeId) && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                  Broker ID: {n.brokerOrderId || n.brokerPositionId || n.tradeId}
                                </span>
                              )}
                              {n.metadata?.triggerLevel !== undefined && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                  Trigger: {String(n.metadata.triggerLevel)}
                                </span>
                              )}
                              {n.metadata?.score !== undefined && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300">
                                  Score: {String(n.metadata.score)}/100
                                </span>
                              )}
                              {n.metadata?.fillPrice !== undefined && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300">
                                  Fill: {String(n.metadata.fillPrice)}
                                </span>
                              )}
                              {n.metadata?.stopLoss !== undefined && (
                                <span className="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300">
                                  SL: {String(n.metadata.stopLoss)}
                                </span>
                              )}
                              {n.metadata?.takeProfit !== undefined && n.metadata.takeProfit !== null && (
                                <span className="px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300">
                                  TP: {String(n.metadata.takeProfit)}
                                </span>
                              )}
                              {n.metadata?.riskPct !== undefined && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300">
                                  Risk: {String(n.metadata.riskPct)}%
                                </span>
                              )}
                            </div>

                            {/* Timestamps */}
                            <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                              <span>NY: {n.nyTimeString}</span>
                              <span>·</span>
                              <span>UTC: {n.utcTimeString}</span>
                            </div>
                          </div>

                          {!n.read && (
                            <button
                              type="button"
                              onClick={() => onMarkNotificationRead(n.id)}
                              className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono text-[11px] whitespace-nowrap shrink-0"
                            >
                              Mark Read
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}

            {/* Modal Footer */}
            <div className="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 flex items-center justify-between text-[11px] text-slate-500 font-mono">
              <span className="flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <span>Strict Environment Segregation (DEMO / REAL)</span>
              </span>
              <span>2% Maximum Risk Ceiling Enforced</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
