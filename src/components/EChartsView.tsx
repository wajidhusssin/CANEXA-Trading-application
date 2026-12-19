import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as echarts from 'echarts';
import {
  AlertTriangle,
  Crosshair,
  Eye,
  EyeOff,
  Maximize2,
  Minimize2,
  RotateCcw,
  ShieldAlert,
} from 'lucide-react';
import type {
  AutopilotState,
  BrokerAccount,
  CabAnnotation,
  CabSetupDecision,
  CandleBar,
  FeedStatus,
  FeedTelemetry,
  InstrumentSpec,
  MarketTick,
  MarketWsServerMessage,
  Timeframe,
  UpstreamErrorMetadata,
} from '../types/cabnexa';
import {
  applyChartFetchFailure,
  applyChartFetchSuccess,
  deriveFeedUnavailableView,
  extractUpstreamErrorFromPayload,
  formatFeedStatusLabel,
  sanitizeValidChartBars,
} from '../utils/chartFeedState';
import {
  formatChartAxisTickNy,
  formatChartCrosshairNy,
  formatNyBarTime,
  formatNyHms,
  formatUtcBarTime,
  formatUtcHms,
  getNewYorkZoneInfo,
} from '../utils/timezone';

interface EChartsViewProps {
  instruments: InstrumentSpec[];
  theme: 'dark' | 'light';
  account: BrokerAccount;
  autopilot: AutopilotState;
  onToggleEmergencyStop: () => void;
  onExecuteDemoSetup: (setupId: string) => Promise<void>;
  onNavigateInstruments: () => void;
}

interface MarketDataResponse {
  instrument: InstrumentSpec;
  timeframe: Timeframe;
  validated: boolean;
  bars: CandleBar[];
  latestTick: MarketTick | null;
  lastSeq: number;
  serverTimeIso: string;
  serverTimeMs: number;
  volumeSource: string;
  dataGaps: number;
  isStale: boolean;
  telemetry: FeedTelemetry;
  decisions: CabSetupDecision[];
  annotations: CabAnnotation[];
}

const TIMEFRAMES: Timeframe[] = ['M1', 'M3', 'M5', 'M15', 'M30', 'H1'];

const TIMEFRAME_SECONDS: Record<Timeframe, number> = {
  M1: 60,
  M3: 180,
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
};

function formatPriceDecimals(inst: InstrumentSpec | undefined, price: number | null | undefined): string {
  if (price == null || !Number.isFinite(price)) return '--';
  const decimals = inst?.assetClass === 'Forex' || inst?.requestedLabel === 'EUR/USD' ? 5 : 2;
  return price.toFixed(decimals);
}

export const EChartsView: React.FC<EChartsViewProps> = ({
  instruments,
  theme,
  account,
  autopilot,
  onToggleEmergencyStop,
  onExecuteDemoSetup,
  onNavigateInstruments,
}) => {
  const [selectedInstrumentId, setSelectedInstrumentId] = useState<string>(
    instruments[0]?.id ?? 'inst-gold'
  );
  const [timeframe, setTimeframe] = useState<Timeframe>('M15');
  const [marketData, setMarketData] = useState<MarketDataResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [upstreamError, setUpstreamError] = useState<UpstreamErrorMetadata | null>(null);
  const [feedStatus, setFeedStatus] = useState<FeedStatus>('DISCONNECTED');
  const [feedStatusReason, setFeedStatusReason] = useState<string>('Initializing Apache ECharts feed...');
  const [activeCandle, setActiveCandle] = useState<CandleBar | null>(null);
  const [showAnnotations, setShowAnnotations] = useState<boolean>(true);
  const [feedRowsVisible, setFeedRowsVisible] = useState<boolean>(true);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [quoteCount60s, setQuoteCount60s] = useState<number>(0);
  const [tradeCount60s, setTradeCount60s] = useState<number>(0);

  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartInstanceRef = useRef<echarts.ECharts | null>(null);
  const fullscreenWrapperRef = useRef<HTMLDivElement>(null);
  const barsRef = useRef<CandleBar[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  const activeInst = instruments.find((i) => i.id === selectedInstrumentId) ?? instruments[0];
  const isChartReady = Boolean(marketData?.validated && marketData.bars.length > 0);

  const toggleFullscreen = () => {
    if (!fullscreenWrapperRef.current) return;
    if (!isFullscreen) {
      if (fullscreenWrapperRef.current.requestFullscreen) {
        fullscreenWrapperRef.current.requestFullscreen().catch(() => {});
      }
      setIsFullscreen(true);
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
      setIsFullscreen(false);
    }
  };

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const fetchMarketData = useCallback(async (instId: string, tf: Timeframe) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/market-data?instrumentId=${encodeURIComponent(instId)}&timeframe=${tf}`);
      const raw = await res.json().catch(() => null);
      if (!res.ok) {
        const parsed = extractUpstreamErrorFromPayload(raw, res.status);
        setMarketData(null);
        setError(parsed.message);
        setUpstreamError(parsed.upstreamError);
        setFeedStatus('DISCONNECTED');
        setFeedStatusReason(parsed.upstreamError?.message ?? parsed.message);
        setLoading(false);
        return;
      }
      const data = raw as MarketDataResponse;
      const validatedBars = sanitizeValidChartBars(data.bars);
      barsRef.current = validatedBars;
      setMarketData(data);
      setActiveCandle(validatedBars[validatedBars.length - 1] ?? null);
      setFeedStatus(data.telemetry?.feedStatus ?? 'FRESH');
      setLoading(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to retrieve market data.');
      setFeedStatus('DISCONNECTED');
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchMarketData(selectedInstrumentId, timeframe);
  }, [selectedInstrumentId, timeframe, fetchMarketData]);

  // WebSocket Live Subscription
  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws/market`;
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'subscribe', instrumentId: selectedInstrumentId, timeframe }));
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as MarketWsServerMessage;
        if (msg.type === 'tick' && msg.tick.instrumentId === selectedInstrumentId) {
          const tick = msg.tick;
          if (tick.mid > 0) {
            const bars = barsRef.current;
            const last = bars[bars.length - 1];
            const tfSec = TIMEFRAME_SECONDS[timeframe];
            const tickSec = Math.floor(tick.sourceTimestampMs! / 1000);
            const bucketTime = Math.floor(tickSec / tfSec) * tfSec;

            if (last && bucketTime === last.time) {
              last.high = Math.max(last.high, tick.mid);
              last.low = Math.min(last.low, tick.mid);
              last.close = tick.mid;
              last.volume += 1;
              setActiveCandle({ ...last });
            } else if (!last || bucketTime > last.time) {
              const newBar: CandleBar = {
                time: bucketTime,
                open: tick.mid,
                high: tick.mid,
                low: tick.mid,
                close: tick.mid,
                volume: 1,
                completionStatus: 'FORMING',
              };
              bars.push(newBar);
              if (bars.length > 300) bars.shift();
              setActiveCandle(newBar);
            }
            // Trigger chart update
            if (chartInstanceRef.current) {
              updateChartInstance(chartInstanceRef.current, barsRef.current, showAnnotations);
            }
          }
        }
      } catch {
        // ignore malformed ws frame
      }
    };

    return () => {
      ws.close();
    };
  }, [selectedInstrumentId, timeframe, showAnnotations]);

  const updateChartInstance = (
    instance: echarts.ECharts,
    bars: CandleBar[],
    annotationsVisible: boolean
  ) => {
    const categories = bars.map((b) => formatNyBarTime(b.time));
    const candlestickData = bars.map((b) => [b.open, b.close, b.low, b.high]);
    const volumeData = bars.map((b) => ({
      value: b.volume,
      itemStyle: {
        color: b.close >= b.open ? 'rgba(22, 163, 74, 0.6)' : 'rgba(220, 38, 38, 0.6)',
      },
    }));

    const option: any = {
      animation: false,
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'cross' },
        borderWidth: 1,
        borderColor: theme === 'dark' ? '#334155' : '#cbd5e1',
        backgroundColor: theme === 'dark' ? '#0f1521' : '#ffffff',
        textStyle: { color: theme === 'dark' ? '#f8fafc' : '#0f172a', fontSize: 11 },
      },
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      grid: [
        { left: '8%', right: '6%', top: '10%', height: '58%' },
        { left: '8%', right: '6%', top: '74%', height: '16%' },
      ],
      xAxis: [
        {
          type: 'category',
          data: categories,
          boundaryGap: false,
          axisLine: { lineStyle: { color: theme === 'dark' ? '#334155' : '#cbd5e1' } },
          axisLabel: { show: false },
        },
        {
          type: 'category',
          gridIndex: 1,
          data: categories,
          boundaryGap: false,
          axisLine: { lineStyle: { color: theme === 'dark' ? '#334155' : '#cbd5e1' } },
          axisTick: { show: false },
          axisLabel: { color: theme === 'dark' ? '#94a3b8' : '#64748b', fontSize: 10 },
        },
      ],
      yAxis: [
        {
          scale: true,
          splitArea: { show: false },
          axisLine: { lineStyle: { color: theme === 'dark' ? '#334155' : '#cbd5e1' } },
          splitLine: { lineStyle: { color: theme === 'dark' ? 'rgba(51, 65, 85, 0.4)' : 'rgba(226, 232, 240, 0.6)' } },
          axisLabel: { color: theme === 'dark' ? '#94a3b8' : '#64748b', fontSize: 10 },
        },
        {
          scale: true,
          gridIndex: 1,
          splitNumber: 2,
          axisLabel: { show: false },
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { show: false },
        },
      ],
      dataZoom: [
        { type: 'inside', xAxisIndex: [0, 1], start: 30, end: 100 },
        { show: true, xAxisIndex: [0, 1], type: 'slider', top: '94%', height: '4%', start: 30, end: 100 },
      ],
      series: [
        {
          name: 'Candlestick',
          type: 'candlestick',
          data: candlestickData,
          itemStyle: {
            color: '#16a34a',
            color0: '#dc2626',
            borderColor: '#16a34a',
            borderColor0: '#dc2626',
          },
          markPoint: annotationsVisible && marketData?.annotations
            ? {
                data: marketData.annotations.map((ann) => ({
                  coord: [formatNyBarTime(ann.cabTime), ann.cabHigh],
                  value: `CAB (${ann.status})`,
                  itemStyle: { color: '#d97706' },
                })),
              }
            : undefined,
        },
        {
          name: 'Volume',
          type: 'bar',
          xAxisIndex: 1,
          yAxisIndex: 1,
          data: volumeData,
        },
      ],
    };

    instance.setOption(option as echarts.EChartsOption, true);
  };

  useEffect(() => {
    if (!chartContainerRef.current) return;
    const instance = echarts.init(chartContainerRef.current, theme === 'dark' ? 'dark' : undefined);
    chartInstanceRef.current = instance;

    updateChartInstance(instance, barsRef.current, showAnnotations);

    const handleResize = () => instance.resize();
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('resize', handleResize);
      instance.dispose();
      chartInstanceRef.current = null;
    };
  }, [isChartReady, theme, showAnnotations]);

  const nowMs = Date.now();
  const nyZone = getNewYorkZoneInfo(nowMs);
  const displayStatus = formatFeedStatusLabel(feedStatus);

  return (
    <div
      ref={fullscreenWrapperRef}
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 flex flex-col gap-2.5 p-3 bg-slate-50 dark:bg-[#0B0F17] overflow-hidden'
          : 'space-y-4'
      }
    >
      {isFullscreen && autopilot.emergencyStopLocked && (
        <div className="px-4 py-2 rounded-md bg-red-600 text-white text-xs font-medium flex items-center justify-between gap-4 shrink-0">
          <span>EMERGENCY STOP LOCK ACTIVE — All new demo entries are blocked.</span>
          <span className="font-mono whitespace-nowrap">RESTART-PERSISTENT LOCK</span>
        </div>
      )}

      {/* Top Chart Toolbar */}
      <div className="p-3 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Select Instrument"
            value={selectedInstrumentId}
            onChange={(e) => setSelectedInstrumentId(e.target.value)}
            className="px-3 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-sm font-semibold text-slate-900 dark:text-white focus:outline-none"
          >
            {instruments.map((inst) => (
              <option key={inst.id} value={inst.id}>
                {inst.requestedLabel} ({inst.brokerSymbol}) — {inst.status}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1 p-1 rounded-md bg-slate-100 dark:bg-slate-900">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => setTimeframe(tf)}
                style={
                  timeframe === tf
                    ? { backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }
                    : undefined
                }
                className={`px-2.5 py-1 rounded text-xs font-mono font-medium transition-colors whitespace-nowrap ${
                  timeframe === tf ? '' : 'text-slate-600 dark:text-slate-300 hover:text-white'
                }`}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setFeedRowsVisible((v) => !v)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800/80 text-slate-800 dark:text-slate-100 text-xs font-medium"
          >
            {feedRowsVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            <span>{feedRowsVisible ? 'Hide Feed Rows' : 'Show Feed Rows'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowAnnotations((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-medium ${
              showAnnotations ? 'border-amber-500/40 bg-amber-500/10 text-amber-500' : 'border-slate-700 text-slate-400'
            }`}
          >
            <Crosshair className="w-3.5 h-3.5" />
            <span>CAB Annotations: {showAnnotations ? 'Visible' : 'Hidden'}</span>
          </button>

          <button
            type="button"
            onClick={() => fetchMarketData(selectedInstrumentId, timeframe)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-800"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Refresh Feed</span>
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs font-semibold"
          >
            {isFullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
            <span>{isFullscreen ? 'Exit Full Screen' : 'Full Screen'}</span>
          </button>
        </div>
      </div>

      {/* Feed Status Summary */}
      {feedRowsVisible && (
        <div className="p-3.5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300">
          <div className="flex items-center justify-between">
            <span>Instrument: <strong>{activeInst?.requestedLabel} ({activeInst?.brokerSymbol})</strong> | {timeframe}</span>
            <span className={`font-bold ${displayStatus === 'LIVE' ? 'text-emerald-400' : displayStatus === 'UNAVAILABLE' ? 'text-red-400' : 'text-amber-400'}`}>
              FEED STATUS: {displayStatus}
            </span>
          </div>
          <div className="flex items-center justify-between text-[11px] text-slate-500">
            <span>Engine: Apache ECharts (Free / Open Source Apache 2.0)</span>
            <span>NY: {formatNyHms(nowMs)} | UTC: {formatUtcHms(nowMs)}</span>
          </div>
        </div>
      )}

      {/* Main ECharts Container */}
      <div className={`rounded-lg bg-white dark:bg-[#0F1521] border border-slate-200 dark:border-slate-800 overflow-hidden ${isFullscreen ? 'flex-1 min-h-0 flex flex-col' : 'h-[540px] flex flex-col'}`}>
        <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-800 text-xs font-mono flex items-center justify-between shrink-0">
          <span>Apache ECharts Interactive Candlestick & Volume Suite</span>
          {activeCandle && (
            <span className="text-slate-400">
              O: {activeCandle.open} | H: {activeCandle.high} | L: {activeCandle.low} | C: {activeCandle.close} | Vol: {activeCandle.volume}
            </span>
          )}
        </div>

        <div className="relative flex-1 min-w-0 h-full min-h-0 overflow-hidden">
          {loading && !marketData && (
            <div className="absolute inset-0 flex items-center justify-center text-xs font-mono text-slate-500">
              Loading ECharts Market Series...
            </div>
          )}
          {error && !isChartReady && (
            <div className="absolute inset-0 flex items-center justify-center p-6 text-center">
              <div className="max-w-md p-6 rounded-xl border border-red-800 bg-[#111827] space-y-3">
                <AlertTriangle className="w-6 h-6 text-red-400 mx-auto" />
                <h3 className="text-sm font-semibold text-white">Feed Unavailable</h3>
                <p className="text-xs text-slate-300">{error}</p>
                <button
                  type="button"
                  onClick={() => fetchMarketData(selectedInstrumentId, timeframe)}
                  className="px-3 py-1.5 rounded bg-slate-800 text-white text-xs font-semibold hover:bg-slate-700"
                >
                  Retry Feed
                </button>
              </div>
            </div>
          )}
          {!loading && !error && (!marketData || marketData.bars.length === 0) && (
            <div className="absolute inset-0 z-10 flex items-center justify-center p-6 text-center pointer-events-none">
              <div className="max-w-md rounded-xl border border-amber-700/50 bg-slate-950/90 p-5 space-y-2">
                <div className="text-sm font-semibold text-slate-100">Waiting for Exness MT5 DEMO data</div>
                <p className="text-xs leading-relaxed text-slate-300">
                  The chart engine is ready, but no verified broker candles have arrived.
                  Connect the authenticated DEMO bridge and wait for genuine ticks.
                  No proxy or simulated prices are displayed.
                </p>
              </div>
            </div>
          )}
          <div ref={chartContainerRef} className="absolute inset-0 block" />
        </div>
      </div>
    </div>
  );
};
