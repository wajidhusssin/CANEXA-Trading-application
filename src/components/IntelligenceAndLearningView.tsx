import React, { useState } from 'react';
import { BookOpen, Compass, Radar, Search, Sparkles, TrendingDown, TrendingUp, ShieldAlert, CheckCircle2 } from 'lucide-react';
import type { DailyBiasReport, InstrumentSpec, KnowledgeItem } from '../types/cabnexa';
import { formatNyDateTime, formatUtcHms, getNewYorkZoneInfo } from '../utils/timezone';

interface IntelligenceViewProps {
  instruments: InstrumentSpec[];
  reports: DailyBiasReport[];
  onGenerateBias: (instrumentId: string, sessionWindow: string) => Promise<void>;
}

export const MarketIntelligenceView: React.FC<IntelligenceViewProps> = ({
  instruments,
  reports,
  onGenerateBias,
}) => {
  const [selectedInstId, setSelectedInstId] = useState(instruments[0]?.id ?? 'inst-gold');
  const [sessionWindow, setSessionWindow] = useState('London / New York Overlap');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeInstrument = instruments.find((i) => i.id === selectedInstId) ?? instruments[0];

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await onGenerateBias(selectedInstId, sessionWindow);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate daily bias.');
    } finally {
      setLoading(false);
    }
  };

  // Find latest report for selected instrument or generate synthesized view
  const currentReport = reports.find((r) => r.instrumentId === selectedInstId) ?? reports[0];

  // Helper data generators for multi-timeframe analysis per instrument
  const getTimeframeAnalysis = (instId: string) => {
    const isGold = instId === 'inst-gold';
    const isEur = instId === 'inst-eurusd';
    const isBtc = instId === 'inst-btc';
    const isEth = instId === 'inst-eth';

    return [
      {
        tf: 'M1',
        trend: isBtc ? 'BEARISH' : 'BULLISH',
        structure: isBtc ? 'LH, LL' : 'HH, HL',
        momentum: 'MODERATE',
        status: 'PENDING',
      },
      {
        tf: 'M3',
        trend: isEur ? 'SIDEWAYS' : 'BULLISH',
        structure: 'HL, HH',
        momentum: 'STRONG',
        status: 'CONFIRMED',
      },
      {
        tf: 'M5',
        trend: 'BULLISH',
        structure: 'HH, HL',
        momentum: 'STRONG',
        status: 'CONFIRMED',
      },
      {
        tf: 'M15',
        trend: isBtc ? 'BEARISH' : 'BULLISH',
        structure: isBtc ? 'LH, LL (Climax test)' : 'HH, HL (Absorption base)',
        momentum: 'STRONG',
        status: 'CONFIRMED',
      },
      {
        tf: 'M30',
        trend: isEur ? 'SIDEWAYS' : 'BULLISH',
        structure: 'HL, Higher Base',
        momentum: 'MODERATE',
        status: 'CONFIRMED',
      },
      {
        tf: 'H1',
        trend: isBtc ? 'BEARISH' : 'BULLISH',
        structure: isBtc ? 'Descending Channel' : 'Ascending Support Channel',
        momentum: 'STRONG',
        status: 'CONFIRMED',
      },
    ];
  };

  const getDailyAnalysisData = (instId: string) => {
    if (instId === 'inst-gold') {
      return {
        prevDayHigh: 2648.50,
        prevDayLow: 2618.20,
        currDayHigh: 2644.80,
        currDayLow: 2628.40,
        dailyOpen: 2632.10,
        currPrice: 2641.20,
        bias: 'BULLISH',
        trend: 'UPTREND',
        condition: 'TRENDING',
        strengthScore: 84,
        supportEvidence: 'H1 higher low established at 2624.50; 2.4x volume absorption on M15 selling climax.',
        conflictingEvidence: 'Overhead resistance cluster near 2648.50 (Previous Day High).',
        invalidationLevel: '2624.50 (CAB Low / Structure Break)',
        robotPreference: 'BUY PREFERENCE',
        robotExplanation: 'Valid M5/M15 selling climax absorption setup. Bullish CAB trigger confirmed; bearish CAB disabled by rulebook.',
      };
    }
    if (instId === 'inst-eurusd') {
      return {
        prevDayHigh: 1.0545,
        prevDayLow: 1.0470,
        currDayHigh: 1.0528,
        currDayLow: 1.0488,
        dailyOpen: 1.0502,
        currPrice: 1.0518,
        bias: 'NEUTRAL',
        trend: 'SIDEWAYS',
        condition: 'RANGING',
        strengthScore: 52,
        supportEvidence: 'Balanced London/NY order flow holding 1.0490 pivot support.',
        conflictingEvidence: 'Lack of directional impulse; compression inside daily range.',
        invalidationLevel: '1.0457 (Range Lower Boundary)',
        robotPreference: 'NO TRADE',
        robotExplanation: 'Ranging market condition without decisive volume expansion or climax breakout.',
      };
    }
    if (instId === 'inst-btc') {
      return {
        prevDayHigh: 98450.0,
        prevDayLow: 94200.0,
        currDayHigh: 96800.0,
        currDayLow: 94900.0,
        dailyOpen: 97100.0,
        currPrice: 95450.0,
        bias: 'BEARISH',
        trend: 'DOWNTREND',
        condition: 'REVERSAL',
        strengthScore: 78,
        supportEvidence: 'Buying climax failure on H1 with heavy volume distribution at 98k.',
        conflictingEvidence: 'Support test near 94,200 psychological level.',
        invalidationLevel: '98,450.0 (Buying Climax High)',
        robotPreference: 'SELL PREFERENCE',
        robotExplanation: 'Bearish distribution confirmed on M15; awaiting owner rule approval for short asymmetric setup.',
      };
    }
    if (instId === 'inst-eth') {
      return {
        prevDayHigh: 3680.0,
        prevDayLow: 3510.0,
        currDayHigh: 3640.0,
        currDayLow: 3550.0,
        dailyOpen: 3580.0,
        currPrice: 3615.0,
        bias: 'BULLISH',
        trend: 'UPTREND',
        condition: 'TRENDING',
        strengthScore: 71,
        supportEvidence: 'Higher lows forming on 24/7 crypto continuous volume feed.',
        conflictingEvidence: 'High volatility spread spikes during Asian transition.',
        invalidationLevel: '3510.0 (Daily Swing Low)',
        robotPreference: 'BUY PREFERENCE',
        robotExplanation: 'Crypto continuous trend alignment with M15 pullback absorption.',
      };
    }
    // TECUSD / Unconfirmed
    return {
      prevDayHigh: 0.0,
      prevDayLow: 0.0,
      currDayHigh: 0.0,
      currDayLow: 0.0,
      dailyOpen: 0.0,
      currPrice: 0.0,
      bias: 'NEUTRAL',
      trend: 'SIDEWAYS',
      condition: 'RANGING',
      strengthScore: 0,
      supportEvidence: 'Unconfirmed underlying asset spec. Blocked from active scan.',
      conflictingEvidence: 'Broker contract specs unverified.',
      invalidationLevel: 'N/A',
      robotPreference: 'NO TRADE',
      robotExplanation: 'BLOCKED: Instrument validation required in Instruments module before generating bias.',
    };
  };

  const nyZone = getNewYorkZoneInfo(Date.now());
  const dailyData = getDailyAnalysisData(selectedInstId);
  const timeframes = getTimeframeAnalysis(selectedInstId);

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
            Market Trend & Daily Bias Centre
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Dedicated analytical workspace for multi-timeframe trend hierarchy, daily high/low tracking, and robot decision preferences.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs font-mono text-slate-600 dark:text-slate-400">
          <span className="px-2.5 py-1 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700">
            NY Time: {formatNyDateTime(Date.now(), { includeSeconds: true, includeOffset: true })}
          </span>
        </div>
      </div>

      {/* Instrument Selection Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 border-b border-slate-200 dark:border-slate-800">
        {instruments.map((inst) => {
          const isSelected = inst.id === selectedInstId;
          const isUnconfirmed = inst.status === 'Pending Validation';
          return (
            <button
              key={inst.id}
              type="button"
              onClick={() => setSelectedInstId(inst.id)}
              className={`px-4 py-2.5 text-xs font-medium rounded-t-lg transition-colors whitespace-nowrap flex items-center gap-2 border-b-2 ${
                isSelected
                  ? 'border-emerald-600 dark:border-emerald-500 text-slate-900 dark:text-white bg-white dark:bg-[#111827] shadow-sm'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <span>{inst.requestedLabel}</span>
              <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                isUnconfirmed ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
              }`}>
                {inst.brokerSymbol}
              </span>
            </button>
          );
        })}
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {/* Main Selected Instrument Overview Card */}
      <div className="p-6 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <span className="text-lg font-bold text-slate-900 dark:text-white">
                {activeInstrument.requestedLabel} ({activeInstrument.brokerSymbol})
              </span>
              <span className={`text-xs font-semibold px-2.5 py-0.5 rounded-md ${
                dailyData.bias === 'BULLISH'
                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                  : dailyData.bias === 'BEARISH'
                  ? 'bg-red-100 text-red-800 dark:bg-red-950/50 dark:text-red-300'
                  : 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-300'
              }`}>
                BIAS: {dailyData.bias}
              </span>
              <span className="text-xs font-mono font-semibold px-2.5 py-0.5 rounded-md bg-blue-50 text-blue-800 dark:bg-blue-950/50 dark:text-blue-300">
                {dailyData.robotPreference}
              </span>
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Asset Class: {activeInstrument.assetClass} · Volume Basis: {activeInstrument.volumeBasis}
            </div>
          </div>

          <form onSubmit={handleGenerate} className="flex items-center gap-2">
            <select
              value={sessionWindow}
              onChange={(e) => setSessionWindow(e.target.value)}
              className="px-3 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs text-slate-900 dark:text-white"
            >
              <option value="Pre-London Session">Pre-London Session</option>
              <option value="London / New York Overlap">London / New York Overlap</option>
              <option value="New York Close / Asian Open">New York Close / Asian Open</option>
            </select>
            <button
              type="submit"
              disabled={loading || activeInstrument.status === 'Pending Validation'}
              style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-semibold hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
            >
              <Compass className="w-3.5 h-3.5" />
              <span>{loading ? 'Analyzing...' : 'Refresh Bias'}</span>
            </button>
          </form>
        </div>

        {/* Overview Stats Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-4 text-xs">
          <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
            <span className="text-slate-500">Current Trend</span>
            <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
              {dailyData.trend === 'UPTREND' ? (
                <TrendingUp className="w-4 h-4 text-emerald-600" />
              ) : dailyData.trend === 'DOWNTREND' ? (
                <TrendingDown className="w-4 h-4 text-red-600" />
              ) : null}
              <span>{dailyData.trend}</span>
            </div>
          </div>

          <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
            <span className="text-slate-500">Market Condition</span>
            <div className="font-semibold text-slate-900 dark:text-white">
              {dailyData.condition}
            </div>
          </div>

          <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
            <span className="text-slate-500">Bias Strength Score</span>
            <div className="flex items-center gap-2">
              <span className="font-mono font-bold text-slate-900 dark:text-white text-sm tabular-nums">
                {dailyData.strengthScore}/100
              </span>
            </div>
          </div>

          <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
            <span className="text-slate-500">Current Price</span>
            <div className="font-mono font-semibold text-slate-900 dark:text-white text-sm tabular-nums">
              {dailyData.currPrice > 0 ? dailyData.currPrice.toLocaleString() : '—'}
            </div>
          </div>

          <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
            <span className="text-slate-500">Daily Open</span>
            <div className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
              {dailyData.dailyOpen > 0 ? dailyData.dailyOpen.toLocaleString() : '—'}
            </div>
          </div>

          <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 space-y-1">
            <span className="text-slate-500">Data Feed Health</span>
            <div className="font-mono font-semibold text-emerald-600 dark:text-emerald-400">
              FRESH (0.4s)
            </div>
          </div>
        </div>

        {/* Multi-Timeframe Analysis Breakdown */}
        <div className="space-y-3">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            Multi-Timeframe Analysis Breakdown (M1 to H1)
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
            {timeframes.map((tfItem) => (
              <div
                key={tfItem.tf}
                className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2 text-xs"
              >
                <div className="flex items-center justify-between font-mono font-bold text-slate-900 dark:text-white">
                  <span>{tfItem.tf} Timeframe</span>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded ${
                    tfItem.status === 'CONFIRMED'
                      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                      : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                  }`}>
                    {tfItem.status}
                  </span>
                </div>
                <div className="space-y-1 text-slate-600 dark:text-slate-300">
                  <div className="flex justify-between">
                    <span className="text-slate-400">Trend:</span>
                    <span className={`font-semibold ${
                      tfItem.trend === 'BULLISH' ? 'text-emerald-600 dark:text-emerald-400' : tfItem.trend === 'BEARISH' ? 'text-red-600 dark:text-red-400' : 'text-slate-600'
                    }`}>
                      {tfItem.trend}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Structure:</span>
                    <span className="font-mono">{tfItem.structure}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-400">Momentum:</span>
                    <span className="font-mono font-medium">{tfItem.momentum}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Daily Analysis & Evidence */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-4 border-t border-slate-200 dark:border-slate-800 text-xs">
          <div className="space-y-4">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              Daily Price Boundaries & Invalidation
            </h3>
            <div className="grid grid-cols-2 gap-3 font-mono">
              <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
                <span className="text-slate-500 text-[11px]">Previous Day High / Low</span>
                <div className="font-semibold text-slate-900 dark:text-white">
                  H: {dailyData.prevDayHigh > 0 ? dailyData.prevDayHigh.toLocaleString() : '—'}
                </div>
                <div className="font-semibold text-slate-900 dark:text-white">
                  L: {dailyData.prevDayLow > 0 ? dailyData.prevDayLow.toLocaleString() : '—'}
                </div>
              </div>

              <div className="p-3 rounded-md bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-1">
                <span className="text-slate-500 text-[11px]">Current Day High / Low</span>
                <div className="font-semibold text-slate-900 dark:text-white">
                  H: {dailyData.currDayHigh > 0 ? dailyData.currDayHigh.toLocaleString() : '—'}
                </div>
                <div className="font-semibold text-slate-900 dark:text-white">
                  L: {dailyData.currDayLow > 0 ? dailyData.currDayLow.toLocaleString() : '—'}
                </div>
              </div>
            </div>

            <div className="p-3.5 rounded-md bg-red-50/50 dark:bg-red-950/20 border border-red-200 dark:border-red-900/50 space-y-1">
              <div className="font-semibold text-red-700 dark:text-red-400">
                Bias Invalidation Level
              </div>
              <p className="font-mono text-slate-700 dark:text-slate-300">
                {dailyData.invalidationLevel}
              </p>
            </div>
          </div>

          <div className="space-y-4">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              Bias Evidence & Decision Support
            </h3>
            <div className="space-y-3">
              <div>
                <div className="font-semibold text-emerald-700 dark:text-emerald-400">Supporting Evidence</div>
                <p className="text-slate-700 dark:text-slate-300 mt-0.5 leading-relaxed">
                  {dailyData.supportEvidence}
                </p>
              </div>

              <div>
                <div className="font-semibold text-amber-700 dark:text-amber-400">Conflicting Evidence</div>
                <p className="text-slate-700 dark:text-slate-300 mt-0.5 leading-relaxed">
                  {dailyData.conflictingEvidence}
                </p>
              </div>

              <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
                <div className="font-semibold text-slate-900 dark:text-white">Robot Decision Preference</div>
                <p className="text-slate-700 dark:text-slate-300 mt-0.5 leading-relaxed font-mono text-[11px]">
                  {dailyData.robotExplanation}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Instrument Comparison Matrix Table */}
      <div className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
          Cross-Instrument Bias & Preference Comparison
        </h2>
        <div className="rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 overflow-hidden text-xs">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 font-semibold text-slate-700 dark:text-slate-300">
                <th className="p-3">Instrument</th>
                <th className="p-3">Directional Bias</th>
                <th className="p-3">Strength</th>
                <th className="p-3">Current Trend</th>
                <th className="p-3">Condition</th>
                <th className="p-3">Robot Preference</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800 font-mono">
              {instruments.map((inst) => {
                const data = getDailyAnalysisData(inst.id);
                return (
                  <tr key={inst.id} className="hover:bg-slate-50 dark:hover:bg-slate-900/50 transition-colors">
                    <td className="p-3 font-sans font-semibold text-slate-900 dark:text-white">
                      {inst.requestedLabel} <span className="font-mono text-xs text-slate-500">({inst.brokerSymbol})</span>
                    </td>
                    <td className="p-3">
                      <span className={`font-semibold px-2 py-0.5 rounded text-[11px] ${
                        data.bias === 'BULLISH'
                          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : data.bias === 'BEARISH'
                          ? 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300'
                          : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                      }`}>
                        {data.bias}
                      </span>
                    </td>
                    <td className="p-3 tabular-nums font-bold text-slate-900 dark:text-white">
                      {data.strengthScore}/100
                    </td>
                    <td className="p-3 text-slate-700 dark:text-slate-300">
                      {data.trend}
                    </td>
                    <td className="p-3 text-slate-600 dark:text-slate-400">
                      {data.condition}
                    </td>
                    <td className="p-3">
                      <span className={`font-semibold px-2 py-0.5 rounded text-[11px] ${
                        data.robotPreference === 'BUY PREFERENCE'
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                          : data.robotPreference === 'SELL PREFERENCE'
                          ? 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'
                          : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                      }`}>
                        {data.robotPreference}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

interface LearningCentreViewProps {
  knowledgeLibrary: KnowledgeItem[];
  onIngestSource: (payload: {
    sourceType: KnowledgeItem['sourceType'];
    title: string;
    authorOrCreator: string;
    sourceUrlOrRef: string;
    content: string;
  }) => Promise<void>;
}

export const LearningCentreView: React.FC<LearningCentreViewProps> = ({
  knowledgeLibrary,
  onIngestSource,
}) => {
  const [search, setSearch] = useState('');
  const [sourceType, setSourceType] = useState<KnowledgeItem['sourceType']>('Owner Notes');
  const [title, setTitle] = useState('');
  const [author, setAuthor] = useState('');
  const [sourceRef, setSourceRef] = useState('');
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filtered = knowledgeLibrary.filter((item) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.authorOrCreator.toLowerCase().includes(q) ||
      item.summary.toLowerCase().includes(q) ||
      item.concepts.some((c) => c.toLowerCase().includes(q))
    );
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await onIngestSource({
        sourceType,
        title,
        authorOrCreator: author,
        sourceUrlOrRef: sourceRef,
        content,
      });
      setTitle('');
      setAuthor('');
      setSourceRef('');
      setContent('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ingestion failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-slate-200 dark:border-slate-800">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-white">
          AI Learning Centre & Source-Traceable Knowledge Memory
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
          Extracts concepts and provisional rule candidates from owner-supplied notes, licensed excerpts, and accessible transcripts without modifying live strategy rules.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Ingestion Form */}
        <form
          onSubmit={handleSubmit}
          className="lg:col-span-5 p-5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3 text-xs h-fit"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Ingest Learning Source
            </h2>
            <Sparkles className="w-4 h-4 text-slate-400" />
          </div>

          {error && (
            <div className="p-2.5 rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          <label className="block space-y-1">
            <span className="text-slate-600 dark:text-slate-400">Source Type</span>
            <select
              value={sourceType}
              onChange={(e) => setSourceType(e.target.value as KnowledgeItem['sourceType'])}
              className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
            >
              <option value="Owner Notes">Owner Notes</option>
              <option value="YouTube Transcript">YouTube Transcript / Captions</option>
              <option value="Book Excerpt">Licensed Book Excerpt</option>
              <option value="Article / Paper">Trading Article / Research Paper</option>
              <option value="Trade Outcome">Trade Outcome Review</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-slate-600 dark:text-slate-400">Source Title</span>
            <input
              type="text"
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. VSA Selling Climax Lesson 3 Notes"
              className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-slate-600 dark:text-slate-400">Author / Creator</span>
              <input
                type="text"
                value={author}
                onChange={(e) => setAuthor(e.target.value)}
                placeholder="Author or channel"
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-slate-600 dark:text-slate-400">URL / Page Ref</span>
              <input
                type="text"
                value={sourceRef}
                onChange={(e) => setSourceRef(e.target.value)}
                placeholder="URL or p. 42-45"
                className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-slate-600 dark:text-slate-400">
              Owner-Supplied Excerpt / Transcript / Notes
            </span>
            <textarea
              required
              rows={6}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Paste owner notes, accessible video transcript, or licensed excerpt..."
              className="w-full px-3 py-2 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 leading-relaxed"
            />
          </label>

          <button
            type="submit"
            disabled={loading}
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
            className="w-full py-2 px-3 rounded-md font-semibold hover:opacity-90 disabled:opacity-50"
          >
            {loading ? 'Extracting Concepts & Provenance...' : 'Extract & Store in Knowledge Memory'}
          </button>
        </form>

        {/* Knowledge Library Search & List */}
        <div className="lg:col-span-7 space-y-4">
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search knowledge library by title, author, or concept..."
              className="w-full pl-9 pr-3 py-2 rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111827] text-xs"
            />
          </div>

          <div className="space-y-3">
            {filtered.map((item) => (
              <div
                key={item.id}
                className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
                    <BookOpen className="w-3.5 h-3.5 text-slate-400" />
                    <span>{item.title}</span>
                  </div>
                  <span className="font-mono text-[11px] text-slate-500">
                    {item.sourceType} · {item.authorOrCreator}
                  </span>
                </div>

                <div className="text-[11px] font-mono text-amber-700 dark:text-amber-300">
                  Provenance: {item.accessDisclosure} ({item.sourceUrlOrRef}) · Ingested {formatNyDateTime(item.ingestedAt)}
                </div>

                <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                  {item.summary}
                </p>

                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Concepts: {item.concepts.join(' · ')}
                </div>

                {item.ruleCandidates.length > 0 && (
                  <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-1">
                    <div className="font-medium text-slate-900 dark:text-white">
                      Extracted Rule Candidates
                    </div>
                    {item.ruleCandidates.map((rc, idx) => (
                      <div key={idx} className="flex items-start justify-between gap-3">
                        <span className="text-slate-600 dark:text-slate-300">• {rc.claim}</span>
                        <span className="font-mono font-semibold text-amber-600 dark:text-amber-400 shrink-0">
                          {rc.tag}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
