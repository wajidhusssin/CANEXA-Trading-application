import React, { useState } from 'react';
import { Calculator, CheckSquare, Plus, ShieldAlert, Square } from 'lucide-react';
import type {
  BrokerAccount,
  CapitalEvent,
  DemoPosition,
  InstrumentSpec,
  RiskSettings,
  StrategyVersion,
  ValidationChecklist,
} from '../types/cabnexa';

interface StrategyViewProps {
  versions: StrategyVersion[];
}

export const StrategyView: React.FC<StrategyViewProps> = ({ versions }) => {
  const activeVersion = versions[0];
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'Verified' | 'Provisional' | 'Unresolved'>('ALL');

  const rules = activeVersion.rules.filter((r) =>
    statusFilter === 'ALL' ? true : r.status === statusFilter
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
        <div>
          <div className="text-xs font-mono text-slate-500 dark:text-slate-400">
            IMMUTABLE RULEBOOK · {activeVersion.version} · {activeVersion.status}
          </div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white mt-0.5">
            CAB / VSA Strategy Governance
          </h1>
        </div>
        <div className="flex items-center gap-1 p-1 rounded-md bg-slate-100 dark:bg-slate-900">
          {(['ALL', 'Verified', 'Provisional', 'Unresolved'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap ${
                statusFilter === tab
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      <div className="p-4 rounded-lg bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50 text-xs text-amber-900 dark:text-amber-200 leading-relaxed">
        <strong>Governance Rule (PRD §9.3):</strong> AI cannot silently edit or activate production rules. Unverified bearish symmetry and exit/channel logic must not be assumed from bullish examples; unresolved rules remain strictly blocked from automated execution until backtested and owner-approved.
      </div>

      <div className="space-y-3">
        {rules.map((rule) => (
          <div
            key={rule.id}
            className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-mono font-semibold text-slate-900 dark:text-white">
                  {rule.id}
                </span>
                <span className="font-semibold text-sm text-slate-900 dark:text-white">
                  {rule.title}
                </span>
              </div>
              <div className="flex items-center gap-3 font-mono">
                <span className="text-slate-500">{rule.category}</span>
                <span aria-hidden="true">·</span>
                <span className="text-slate-500">{rule.direction}</span>
                <span aria-hidden="true">·</span>
                <span
                  className={`font-semibold ${
                    rule.status === 'Verified'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : rule.status === 'Provisional'
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {rule.status.toUpperCase()}
                </span>
              </div>
            </div>
            <p className="text-slate-700 dark:text-slate-300 leading-relaxed">{rule.definition}</p>
            <div className="flex flex-wrap items-center gap-4 pt-1 font-mono text-[11px] text-slate-500 dark:text-slate-400">
              <span>Source: {rule.sourceCitation}</span>
              <span>Scope: {rule.scope}</span>
              <span>Verification: {rule.testCoverage}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

interface RiskAndCapitalViewProps {
  account: BrokerAccount;
  riskSettings: RiskSettings;
  capitalEvents: CapitalEvent[];
  instruments: InstrumentSpec[];
  positions: DemoPosition[];
  onSaveRiskSettings: (next: Partial<RiskSettings>) => Promise<void>;
  onAddCapitalEvent: (payload: {
    type: CapitalEvent['type'];
    amount: number;
    effectiveDate: string;
    reference: string;
    notes: string;
  }) => Promise<void>;
  onReconcileCapital: (id: string) => Promise<void>;
}

export const RiskAndCapitalView: React.FC<RiskAndCapitalViewProps> = ({
  account,
  riskSettings,
  capitalEvents,
  instruments,
  onSaveRiskSettings,
  onAddCapitalEvent,
  onReconcileCapital,
}) => {
  const [perTradeRiskPct, setPerTradeRiskPct] = useState(String(riskSettings.perTradeRiskPct));
  const [combinedOpenRiskMaxPct, setCombinedOpenRiskMaxPct] = useState(
    String(riskSettings.combinedOpenRiskMaxPct)
  );
  const [dailyLossLimitPct, setDailyLossLimitPct] = useState(String(riskSettings.dailyLossLimitPct));
  const [maxPositions, setMaxPositions] = useState(String(riskSettings.maxSimultaneousPositions));
  const [capitalProtectionMode, setCapitalProtectionMode] = useState(
    riskSettings.capitalProtectionMode
  );
  const [riskError, setRiskError] = useState<string | null>(null);
  const [savingRisk, setSavingRisk] = useState(false);

  // Calculator state
  const [calcInstId, setCalcInstId] = useState(instruments[0]?.id ?? 'inst-gold');
  const [calcEntry, setCalcEntry] = useState('2640.00');
  const [calcSl, setCalcSl] = useState('2628.00');
  const [calcRiskPct, setCalcRiskPct] = useState(String(riskSettings.perTradeRiskPct));
  const [calcResult, setCalcResult] = useState<{
    lotSize: number;
    riskUsd: number;
    riskPctOfEquity: number;
    existingOpenRiskPct: number;
    projectedCombinedRiskPct: number;
    exceedsCombinedCeiling: boolean;
    stopDistancePoints: number;
    estimatedCostUsd: number;
  } | null>(null);

  // Capital event form
  const [capType, setCapType] = useState<CapitalEvent['type']>('DEPOSIT');
  const [capAmount, setCapAmount] = useState('5000');
  const [capRef, setCapRef] = useState('');
  const [capNotes, setCapNotes] = useState('');

  const handleSaveRisk = async (e: React.FormEvent) => {
    e.preventDefault();
    setRiskError(null);
    const maxNum = Number(combinedOpenRiskMaxPct);
    if (maxNum > 2.0) {
      setRiskError(
        'Hard Invariant Blocked: Combined open-risk ceiling cannot exceed 2.00% of current equity.'
      );
      return;
    }
    setSavingRisk(true);
    try {
      await onSaveRiskSettings({
        perTradeRiskPct: Number(perTradeRiskPct),
        combinedOpenRiskMaxPct: maxNum,
        dailyLossLimitPct: Number(dailyLossLimitPct),
        maxSimultaneousPositions: Number(maxPositions),
        capitalProtectionMode,
      });
    } catch (err) {
      setRiskError(err instanceof Error ? err.message : 'Failed to save risk settings.');
    } finally {
      setSavingRisk(false);
    }
  };

  const handleCalculate = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/risk/calculate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instrumentId: calcInstId,
        entryPrice: Number(calcEntry),
        stopLoss: Number(calcSl),
        desiredRiskPct: Number(calcRiskPct),
      }),
    });
    const data = await res.json();
    if (res.ok) setCalcResult(data);
  };

  const handleCapitalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onAddCapitalEvent({
      type: capType,
      amount: Number(capAmount),
      effectiveDate: new Date().toISOString().slice(0, 10),
      reference: capRef || `OWNER-${capType}-${Date.now().toString().slice(-4)}`,
      notes: capNotes,
    });
    setCapRef('');
    setCapNotes('');
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
          Capital Management & Owner-Controlled Risk
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          Hard platform invariant: combined open risk across all active positions can never exceed 2.00% of current broker equity.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Owner Risk Settings */}
        <form
          onSubmit={handleSaveRisk}
          className="lg:col-span-6 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Risk Limits (Version v{riskSettings.version})
            </h2>
            <span className="text-xs font-mono text-slate-500">HARD CEILING: 2.00%</span>
          </div>

          {riskError && (
            <div className="p-3 rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{riskError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Per-Trade Risk (%)</span>
              <input
                type="number"
                step="0.05"
                value={perTradeRiskPct}
                onChange={(e) => setPerTradeRiskPct(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">
                Combined Open Risk Max (% &le; 2.0)
              </span>
              <input
                type="number"
                step="0.1"
                value={combinedOpenRiskMaxPct}
                onChange={(e) => setCombinedOpenRiskMaxPct(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Daily Loss Limit (%)</span>
              <input
                type="number"
                step="0.1"
                value={dailyLossLimitPct}
                onChange={(e) => setDailyLossLimitPct(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Max Simultaneous Positions</span>
              <input
                type="number"
                min="1"
                max="10"
                value={maxPositions}
                onChange={(e) => setMaxPositions(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
              />
            </label>
          </div>

          <label className="flex items-center gap-2.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={capitalProtectionMode}
              onChange={(e) => setCapitalProtectionMode(e.target.checked)}
              className="rounded"
            />
            <span>
              Enable Capital Protection Mode (scales future per-trade risk by 0.5x; never increases risk after losses)
            </span>
          </label>

          <button
            type="submit"
            disabled={savingRisk}
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
            className="px-4 py-2 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50"
          >
            {savingRisk ? 'Saving & Auditing...' : 'Save Risk Settings'}
          </button>
        </form>

        {/* Deterministic Position Sizing Calculator */}
        <form
          onSubmit={handleCalculate}
          className="lg:col-span-6 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Position Size & 2% Portfolio Risk Calculator
            </h2>
            <Calculator className="w-4 h-4 text-slate-400" />
          </div>

          {!account.exnessBridgeConnected && (
            <div className="p-2.5 rounded bg-amber-50 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-900/50 text-[11px] text-amber-800 dark:text-amber-300">
              Exness Bridge is disconnected: calculator previews nominal spec math only. Live demo order sizing is blocked until Exness symbol, bid/ask, tick value, and lot steps are verified.
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Instrument</span>
              <select
                value={calcInstId}
                onChange={(e) => setCalcInstId(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white"
              >
                {instruments.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.requestedLabel} ({inst.brokerSymbol})
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Desired Risk (%)</span>
              <input
                type="number"
                step="0.05"
                value={calcRiskPct}
                onChange={(e) => setCalcRiskPct(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Proposed Entry</span>
              <input
                type="number"
                step="any"
                value={calcEntry}
                onChange={(e) => setCalcEntry(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Mandatory Stop Loss</span>
              <input
                type="number"
                step="any"
                value={calcSl}
                onChange={(e) => setCalcSl(e.target.value)}
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono text-slate-900 dark:text-white"
              />
            </label>
          </div>

          <button
            type="submit"
            className="px-4 py-2 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            Compute Deterministic Sizing
          </button>

          {calcResult && (
            <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs font-mono tabular-nums">
              <div>
                <div className="text-slate-500">Lot Size</div>
                <div className="font-semibold text-slate-900 dark:text-white">{calcResult.lotSize} lots</div>
              </div>
              <div>
                <div className="text-slate-500">Trade Risk</div>
                <div className="font-semibold">${calcResult.riskUsd} ({calcResult.riskPctOfEquity}%)</div>
              </div>
              <div>
                <div className="text-slate-500">Est. Spread+Comm</div>
                <div>${calcResult.estimatedCostUsd}</div>
              </div>
              <div>
                <div className="text-slate-500">Stop Distance</div>
                <div>{calcResult.stopDistancePoints} pts</div>
              </div>
              <div className="col-span-2">
                <div className="text-slate-500">Projected Combined Risk</div>
                <div
                  className={`font-semibold ${
                    calcResult.exceedsCombinedCeiling
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  {calcResult.projectedCombinedRiskPct}% (Ceiling 2.00%) —{' '}
                  {calcResult.exceedsCombinedCeiling ? 'BLOCKED' : 'PERMITTED'}
                </div>
              </div>
            </div>
          )}
        </form>
      </div>

      {/* Capital Events & Broker Reconciliation */}
      <section className="p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Owner Capital Events vs Broker-Reported Equity
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Manual entries never overwrite live broker equity (${account.equity.toLocaleString()}) until explicitly reconciled.
            </p>
          </div>
        </div>

        <form onSubmit={handleCapitalSubmit} className="grid grid-cols-1 sm:grid-cols-5 gap-3 text-xs">
          <select
            value={capType}
            onChange={(e) => setCapType(e.target.value as CapitalEvent['type'])}
            className="px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
          >
            <option value="DEPOSIT">Deposit</option>
            <option value="WITHDRAWAL">Withdrawal</option>
            <option value="ALLOCATION">Planned Allocation</option>
          </select>
          <input
            type="number"
            min="1"
            step="any"
            value={capAmount}
            onChange={(e) => setCapAmount(e.target.value)}
            placeholder="Amount USD"
            className="px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono"
          />
          <input
            type="text"
            value={capRef}
            onChange={(e) => setCapRef(e.target.value)}
            placeholder="Reference ID"
            className="px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono"
          />
          <input
            type="text"
            value={capNotes}
            onChange={(e) => setCapNotes(e.target.value)}
            placeholder="Notes"
            className="px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
          />
          <button
            type="submit"
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
            className="px-3 py-2 rounded-md font-semibold hover:opacity-90"
          >
            Record Capital Event
          </button>
        </form>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                <th className="py-2 pr-3 font-medium">ID</th>
                <th className="py-2 pr-3 font-medium">Type</th>
                <th className="py-2 pr-3 font-medium text-right">Amount</th>
                <th className="py-2 pr-3 font-medium">Reference</th>
                <th className="py-2 pr-3 font-medium">Reconciliation</th>
                <th className="py-2 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 font-mono tabular-nums">
              {capitalEvents.map((ev) => (
                <tr key={ev.id}>
                  <td className="py-2.5 pr-3">{ev.id}</td>
                  <td className="py-2.5 pr-3">{ev.type}</td>
                  <td className="py-2.5 pr-3 text-right">
                    ${ev.amount.toLocaleString()} {ev.currency}
                  </td>
                  <td className="py-2.5 pr-3 text-slate-500">{ev.reference}</td>
                  <td className="py-2.5 pr-3">
                    {ev.reconciled ? (
                      <span className="text-emerald-600 dark:text-emerald-400">Reconciled</span>
                    ) : (
                      <span className="text-amber-600 dark:text-amber-400">Pending Broker Sync</span>
                    )}
                  </td>
                  <td className="py-2.5 text-right">
                    {!ev.reconciled && (
                      <button
                        type="button"
                        onClick={() => onReconcileCapital(ev.id)}
                        className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 font-sans font-medium hover:bg-slate-100 dark:hover:bg-slate-800"
                      >
                        Confirm & Reconcile
                      </button>
                    )}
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

interface InstrumentsViewProps {
  instruments: InstrumentSpec[];
  account?: BrokerAccount;
  onUpdateInstrument: (
    id: string,
    payload: {
      brokerSymbol?: string;
      status?: InstrumentSpec['status'];
      checklist?: Partial<ValidationChecklist>;
    }
  ) => Promise<void>;
  onAddInstrument: (payload: {
    requestedLabel: string;
    brokerSymbol: string;
    assetClass: InstrumentSpec['assetClass'];
    contractSize: number;
    tickSize: number;
    tickValueUsd: number;
  }) => Promise<void>;
}

const CHECKLIST_LABELS: { key: keyof ValidationChecklist; label: string }[] = [
  { key: 'brokerSymbolVerified', label: 'Chart/watchlist symbol mapping & trading scope checked' },
  { key: 'contractSpecsKnown', label: 'Reference contract size, lot step & tick parameters recorded' },
  { key: 'sessionsAndSpreadsKnown', label: 'Trading sessions, holidays & spreads known' },
  { key: 'marketDataAndVolumeIdentified', label: 'Market data complete & volume basis identified' },
  { key: 'strategyTimeframeConfigured', label: 'Strategy timeframes & risk limits configured' },
  { key: 'historicalDataAvailable', label: 'Historical data available for testing' },
];

export const InstrumentsView: React.FC<InstrumentsViewProps> = ({
  instruments,
  account,
  onUpdateInstrument,
  onAddInstrument,
}) => {
  const [selectedId, setSelectedId] = useState<string>(instruments[2]?.id ?? instruments[0]?.id);
  const [newLabel, setNewLabel] = useState('');
  const [newSymbol, setNewSymbol] = useState('');
  const [newAsset, setNewAsset] = useState<InstrumentSpec['assetClass']>('Forex');
  const [instError, setInstError] = useState<string | null>(null);

  const selected = instruments.find((i) => i.id === selectedId) ?? instruments[0];

  const handleToggleChecklist = async (key: keyof ValidationChecklist) => {
    if (!selected) return;
    setInstError(null);
    try {
      await onUpdateInstrument(selected.id, {
        checklist: { [key]: !selected.checklist[key] },
      });
    } catch (e) {
      setInstError(e instanceof Error ? e.message : 'Update failed.');
    }
  };

  const handleStatusChange = async (status: InstrumentSpec['status']) => {
    if (!selected) return;
    setInstError(null);
    try {
      await onUpdateInstrument(selected.id, { status });
    } catch (e) {
      setInstError(e instanceof Error ? e.message : 'Status change rejected.');
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLabel.trim() || !newSymbol.trim()) return;
    await onAddInstrument({
      requestedLabel: newLabel,
      brokerSymbol: newSymbol,
      assetClass: newAsset,
      contractSize: newAsset === 'Crypto' ? 1 : 100000,
      tickSize: newAsset === 'Crypto' ? 0.1 : 0.0001,
      tickValueUsd: 1,
    });
    setNewLabel('');
    setNewSymbol('');
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
          Dynamic Instrument Manager & Validation Checklist
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          Every instrument must pass all 6 validation checks before scanning or demo trading is enabled. Unconfirmed symbols like TECUSD remain blocked.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 space-y-4">
          <div className="rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 overflow-hidden">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 bg-slate-50 dark:bg-slate-900/50">
                  <th className="py-2.5 px-3 font-medium">Requested</th>
                  <th className="py-2.5 px-3 font-medium">Broker Symbol</th>
                  <th className="py-2.5 px-3 font-medium">Volume Basis</th>
                  <th className="py-2.5 px-3 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {instruments.map((inst) => (
                  <tr
                    key={inst.id}
                    onClick={() => {
                      setSelectedId(inst.id);
                      setInstError(null);
                    }}
                    className={`cursor-pointer transition-colors ${
                      inst.id === selected?.id
                        ? 'bg-slate-100 dark:bg-slate-800/70'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/30'
                    }`}
                  >
                    <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-white">
                      {inst.requestedLabel}
                    </td>
                    <td className="py-2.5 px-3 font-mono">{inst.brokerSymbol}</td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                      {inst.volumeBasis}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-semibold">
                      <span
                        className={
                          inst.status === 'Active'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : inst.status === 'Pending Validation'
                              ? 'text-amber-600 dark:text-amber-400'
                              : 'text-slate-500'
                        }
                      >
                        {inst.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <form
            onSubmit={handleCreate}
            className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-2 text-xs"
          >
            <input
              type="text"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
              placeholder="Label (e.g. GBP/USD)"
              className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 flex-1 min-w-[130px]"
            />
            <input
              type="text"
              value={newSymbol}
              onChange={(e) => setNewSymbol(e.target.value)}
              placeholder="Broker Symbol (e.g. GBPUSDm)"
              className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 font-mono flex-1 min-w-[140px]"
            />
            <select
              value={newAsset}
              onChange={(e) => setNewAsset(e.target.value as InstrumentSpec['assetClass'])}
              className="px-3 py-1.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
            >
              <option value="Forex">Forex</option>
              <option value="Metals">Metals</option>
              <option value="Crypto">Crypto</option>
              <option value="Index">Index</option>
            </select>
            <button
              type="submit"
              style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded font-semibold hover:opacity-90"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Instrument</span>
            </button>
          </form>
        </div>

        {/* Checklist Inspector */}
        {selected && (
          <div className="lg:col-span-5 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4 text-xs">
            <div>
              <div className="text-sm font-semibold text-slate-900 dark:text-white">
                {selected.requestedLabel} — Validation Checklist
              </div>
              <div className="font-mono text-slate-500 mt-0.5">
                Broker Symbol: {selected.brokerSymbol} · Contract: {selected.contractSize} · Tick: {selected.tickSize}
              </div>
            </div>

            {instError && (
              <div className="p-2.5 rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300">
                {instError}
              </div>
            )}

            {selected.validationNote && (
              <div className="p-3 rounded bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50 text-amber-900 dark:text-amber-200">
                {selected.validationNote}
              </div>
            )}

            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Chart Observation & Strategy Checklist
              </div>
              {CHECKLIST_LABELS.map((item) => {
                const checked = selected.checklist[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => handleToggleChecklist(item.key)}
                    className="w-full flex items-center gap-2.5 p-2 rounded border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40 text-left"
                  >
                    {checked ? (
                      <CheckSquare className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    ) : (
                      <Square className="w-4 h-4 text-slate-400 shrink-0" />
                    )}
                    <span className="text-slate-800 dark:text-slate-200">{item.label}</span>
                  </button>
                );
              })}
            </div>

            {selected.exnessValidation && (
              <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between font-mono text-[11px]">
                  <span className="font-semibold text-slate-800 dark:text-slate-200">
                    Exness Broker Spec Verification
                  </span>
                  <span
                    className={
                      selected.exnessValidation.verified && account?.exnessBridgeConnected
                        ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                        : 'text-red-600 dark:text-red-400 font-semibold'
                    }
                  >
                    {selected.exnessValidation.verified && account?.exnessBridgeConnected
                      ? 'BROKER VALIDATED'
                      : 'UNVERIFIED / BRIDGE DISCONNECTED'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
                  {selected.exnessValidation.note}
                </div>
                <div className="grid grid-cols-2 gap-1 font-mono text-[10px] text-slate-500 pt-1">
                  <span>Symbol: {selected.exnessValidation.brokerSymbolChecked ? 'OK' : 'PENDING'}</span>
                  <span>Bid/Ask: {selected.exnessValidation.bidAskChecked ? 'OK' : 'PENDING'}</span>
                  <span>Contract: {selected.exnessValidation.contractSpecsChecked ? 'OK' : 'PENDING'}</span>
                  <span>Tick Size/Val: {selected.exnessValidation.tickSizeChecked && selected.exnessValidation.tickValueChecked ? 'OK' : 'PENDING'}</span>
                  <span>Vol Step: {selected.exnessValidation.volumeStepChecked ? 'OK' : 'PENDING'}</span>
                  <span>Env Checked: {selected.exnessValidation.environmentChecked ? 'OK' : 'PENDING'}</span>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
              {(['Active', 'Paused', 'Disabled'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => handleStatusChange(st)}
                  className={`px-3 py-1.5 rounded font-medium border ${
                    selected.status === st
                      ? 'border-slate-900 dark:border-white bg-slate-900 dark:bg-white text-white dark:text-slate-900'
                      : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                  }`}
                >
                  Set {st}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
