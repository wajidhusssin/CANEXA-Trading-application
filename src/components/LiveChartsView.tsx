import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Crosshair,
  Maximize2,
  Minimize2,
  RotateCcw,
} from 'lucide-react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import type {
  CabAnnotation,
  CabSetupDecision,
  CandleBar,
  FeedStatus,
  FeedTelemetry,
  InstrumentSpec,
  MarketTick,
  MarketWsServerMessage,
  Timeframe,
} from '../types/cabnexa';
import type {
  ChartDrawing,
  DrawingPoint,
  DrawingToolType,
  LineStyleType,
  MagnetMode,
} from '../types/drawings';
import { ChartDrawingPrimitive } from './chart/ChartDrawingPrimitive';
import { DrawingStyleBar } from './chart/DrawingStyleBar';
import { DrawingToolbar } from './chart/DrawingToolbar';
import { TOOL_BY_ID } from './chart/drawingToolsConfig';

interface LiveChartsViewProps {
  instruments: InstrumentSpec[];
  theme: 'dark' | 'light';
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

interface LiveQuoteSnapshot {
  bid: number | null;
  ask: number | null;
  mid: number | null;
  spreadPoints: number | null;
  sourceSymbol: string;
  sourceName: string;
  sourceTimestampMs: number | null;
  serverTimeMs: number;
  eventType: MarketTick['eventType'] | null;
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

const LOCAL_DRAWINGS_KEY = 'cabnexa_drawings_v1';

function getPriceDecimalsCount(instrument: InstrumentSpec | undefined): number {
  if (!instrument) return 2;
  if (instrument.tickSize <= 0.00005) return 5;
  if (instrument.tickSize <= 0.001) return 3;
  if (instrument.tickSize >= 0.1) return 1;
  return 2;
}

function formatPriceDecimals(instrument: InstrumentSpec | undefined, value: number): string {
  return value.toFixed(getPriceDecimalsCount(instrument));
}

function formatUtcHms(ms: number | null): string {
  if (!ms) return '--:--:--';
  return new Date(ms).toISOString().slice(11, 19);
}

function formatUtcHmsMs(ms: number | null): string {
  if (!ms) return '--:--:--.---';
  return new Date(ms).toISOString().slice(11, 23);
}

function formatUtcBarTime(sec: number): string {
  return new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function readLocalDrawings(key: string): ChartDrawing[] {
  try {
    const raw = localStorage.getItem(LOCAL_DRAWINGS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Record<string, ChartDrawing[]>;
    return Array.isArray(parsed[key]) ? parsed[key] : [];
  } catch {
    return [];
  }
}

function writeLocalDrawings(key: string, drawings: ChartDrawing[]): void {
  try {
    const raw = localStorage.getItem(LOCAL_DRAWINGS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, ChartDrawing[]>) : {};
    parsed[key] = drawings;
    localStorage.setItem(LOCAL_DRAWINGS_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage quota errors
  }
}

export const LiveChartsView: React.FC<LiveChartsViewProps> = ({
  instruments,
  theme,
  onExecuteDemoSetup,
  onNavigateInstruments,
}) => {
  const [selectedInstrumentId, setSelectedInstrumentId] = useState<string>(
    instruments[0]?.id ?? 'inst-gold'
  );
  const [timeframe, setTimeframe] = useState<Timeframe>('M15');
  const [marketData, setMarketData] = useState<MarketDataResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [activeCandle, setActiveCandle] = useState<CandleBar | null>(null);
  const [inspectedBar, setInspectedBar] = useState<CandleBar | null>(null);

  const [liveQuote, setLiveQuote] = useState<LiveQuoteSnapshot | null>(null);
  const [feedStatus, setFeedStatus] = useState<FeedStatus>('RECONNECTING');
  const [feedStatusReason, setFeedStatusReason] = useState<string | undefined>(
    'Connecting to market stream...'
  );
  const [actualSource, setActualSource] = useState<string>('Resolving upstream stream...');
  const [exnessBridgeConnected, setExnessBridgeConnected] = useState<boolean>(false);
  const [ticksLast60s, setTicksLast60s] = useState<number>(0);
  const [tickStream, setTickStream] = useState<MarketTick[]>([]);
  const [lastTickReceivedAtMs, setLastTickReceivedAtMs] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [showAnnotations, setShowAnnotations] = useState(true);
  const [executingId, setExecutingId] = useState<string | null>(null);

  // Full Screen & Drawing Studio state
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [toolbarCollapsed, setToolbarCollapsed] = useState<boolean>(false);
  const [activeTool, setActiveTool] = useState<DrawingToolType>('select');
  const [magnetMode, setMagnetMode] = useState<MagnetMode>('off');
  const [hideAllDrawings, setHideAllDrawings] = useState<boolean>(false);
  const [drawings, setDrawings] = useState<ChartDrawing[]>([]);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [draftDrawing, setDraftDrawing] = useState<ChartDrawing | null>(null);
  const [defaultColor, setDefaultColor] = useState<string>('#3B82F6');
  const [defaultLineWidth, setDefaultLineWidth] = useState<number>(2);
  const [defaultLineStyle, setDefaultLineStyle] = useState<LineStyleType>('solid');
  const [undoCount, setUndoCount] = useState<number>(0);
  const [redoCount, setRedoCount] = useState<number>(0);

  // Undo/Redo history refs
  const undoStackRef = useRef<ChartDrawing[][]>([]);
  const redoStackRef = useRef<ChartDrawing[][]>([]);
  const drawingsRef = useRef<ChartDrawing[]>(drawings);
  const draftDrawingRef = useRef<ChartDrawing | null>(draftDrawing);
  const activeToolRef = useRef<DrawingToolType>(activeTool);
  const magnetModeRef = useRef<MagnetMode>(magnetMode);
  const selectedDrawingIdRef = useRef<string | null>(selectedDrawingId);
  const defaultStyleRef = useRef({
    color: defaultColor,
    lineWidth: defaultLineWidth,
    lineStyle: defaultLineStyle,
  });

  drawingsRef.current = drawings;
  draftDrawingRef.current = draftDrawing;
  activeToolRef.current = activeTool;
  magnetModeRef.current = magnetMode;
  selectedDrawingIdRef.current = selectedDrawingId;
  defaultStyleRef.current = {
    color: defaultColor,
    lineWidth: defaultLineWidth,
    lineStyle: defaultLineStyle,
  };

  // Layout & Chart Refs
  const fullscreenWrapperRef = useRef<HTMLDivElement | null>(null);
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartApiRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick', Time> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram', Time> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const drawingPrimitiveRef = useRef<ChartDrawingPrimitive | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);

  // Pointer drag interaction state ref
  const dragStateRef = useRef<{
    mode: 'idle' | 'move_object' | 'move_handle' | 'freehand' | 'drag_2pt';
    drawingId?: string;
    handleIndex?: number;
    startPoint?: DrawingPoint;
    initialPoints?: DrawingPoint[];
    startXY?: { x: number; y: number };
    movedPx?: number;
  }>({ mode: 'idle' });

  // Authoritative client-side bar buffer & sequence guards
  const barsRef = useRef<CandleBar[]>([]);
  const lastSeqRef = useRef<number>(0);
  const syncingRef = useRef<boolean>(false);
  const selectedInstrumentIdRef = useRef<string>(selectedInstrumentId);
  const timeframeRef = useRef<Timeframe>(timeframe);
  const marketMetaRef = useRef<{
    validated: boolean;
    volumeSource: string;
    staleThresholdMs: number;
    disconnectThresholdMs: number;
  }>({
    validated: false,
    volumeSource: '',
    staleThresholdMs: 5000,
    disconnectThresholdMs: 20000,
  });

  // WebSocket lifecycle refs
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef<number>(0);
  const needsResyncRef = useRef<boolean>(false);
  const lastTickReceivedAtRef = useRef<number | null>(null);
  const gatewayDisconnectedRef = useRef<boolean>(false);

  selectedInstrumentIdRef.current = selectedInstrumentId;
  timeframeRef.current = timeframe;

  const activeInst = instruments.find((i) => i.id === selectedInstrumentId);
  const activeDecimals = getPriceDecimalsCount(activeInst);
  const drawingStorageKey = `${selectedInstrumentId}::${timeframe}`;

  // Persist drawings to localStorage + backend API
  const persistDrawings = useCallback(
    (instId: string, tf: Timeframe, nextDrawings: ChartDrawing[]) => {
      const key = `${instId}::${tf}`;
      writeLocalDrawings(key, nextDrawings);
      fetch('/api/drawings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instrumentId: instId, timeframe: tf, drawings: nextDrawings }),
      }).catch(() => {
        // localStorage already saved locally if network temporarily drops
      });
    },
    []
  );

  const commitDrawings = useCallback(
    (next: ChartDrawing[], recordHistory = true) => {
      if (recordHistory) {
        undoStackRef.current = [...undoStackRef.current.slice(-49), drawingsRef.current];
        redoStackRef.current = [];
        setUndoCount(undoStackRef.current.length);
        setRedoCount(0);
      }
      setDrawings(next);
      persistDrawings(selectedInstrumentIdRef.current, timeframeRef.current, next);
    },
    [persistDrawings]
  );

  const handleUndo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const prev = stack[stack.length - 1];
    undoStackRef.current = stack.slice(0, -1);
    redoStackRef.current = [...redoStackRef.current, drawingsRef.current];
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    setDrawings(prev);
    persistDrawings(selectedInstrumentIdRef.current, timeframeRef.current, prev);
  }, [persistDrawings]);

  const handleRedo = useCallback(() => {
    const stack = redoStackRef.current;
    if (stack.length === 0) return;
    const next = stack[stack.length - 1];
    redoStackRef.current = stack.slice(0, -1);
    undoStackRef.current = [...undoStackRef.current, drawingsRef.current];
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    setDrawings(next);
    persistDrawings(selectedInstrumentIdRef.current, timeframeRef.current, next);
  }, [persistDrawings]);

  const handleUpdateDrawing = useCallback(
    (id: string, patch: Partial<ChartDrawing>) => {
      const next = drawingsRef.current.map((d) =>
        d.id === id ? { ...d, ...patch, updatedAt: new Date().toISOString() } : d
      );
      commitDrawings(next, true);
    },
    [commitDrawings]
  );

  const handleDeleteDrawing = useCallback(
    (id: string) => {
      const next = drawingsRef.current.filter((d) => d.id !== id);
      if (selectedDrawingIdRef.current === id) setSelectedDrawingId(null);
      commitDrawings(next, true);
    },
    [commitDrawings]
  );

  const handleClearAllDrawings = useCallback(() => {
    if (drawingsRef.current.length === 0) return;
    setSelectedDrawingId(null);
    commitDrawings([], true);
  }, [commitDrawings]);

  // Load persisted drawings whenever instrument or timeframe changes
  useEffect(() => {
    const local = readLocalDrawings(drawingStorageKey);
    setDrawings(local);
    setSelectedDrawingId(null);
    setDraftDrawing(null);
    undoStackRef.current = [];
    redoStackRef.current = [];
    setUndoCount(0);
    setRedoCount(0);

    let cancelled = false;
    fetch(
      `/api/drawings?instrumentId=${encodeURIComponent(selectedInstrumentId)}&timeframe=${encodeURIComponent(timeframe)}`
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((res: { drawings?: ChartDrawing[] } | null) => {
        if (cancelled || !res?.drawings) return;
        if (res.drawings.length > 0 || local.length === 0) {
          setDrawings(res.drawings);
          writeLocalDrawings(drawingStorageKey, res.drawings);
        }
      })
      .catch(() => {
        // Keep localStorage copy
      });

    return () => {
      cancelled = true;
    };
  }, [drawingStorageKey, selectedInstrumentId, timeframe]);

  // Sync primitive render state whenever drawings, draft, selection, bars, theme, or visibility change
  useEffect(() => {
    drawingPrimitiveRef.current?.updateState({
      drawings,
      draftDrawing,
      selectedId: selectedDrawingId,
      hideAll: hideAllDrawings,
      bars: barsRef.current,
      timeframeSec: TIMEFRAME_SECONDS[timeframe],
      priceDecimals: activeDecimals,
      theme,
    });
  }, [drawings, draftDrawing, selectedDrawingId, hideAllDrawings, timeframe, activeDecimals, theme]);

  // Update default color smoothly when selecting a new tool category
  const handleSelectTool = useCallback((toolId: DrawingToolType) => {
    setActiveTool(toolId);
    setDraftDrawing(null);
    if (toolId !== 'select') {
      setSelectedDrawingId(null);
      const def = TOOL_BY_ID[toolId];
      if (def?.defaultColor) {
        setDefaultColor(def.defaultColor);
      }
    }
  }, []);

  const finalizeDraft = useCallback(
    (completed: ChartDrawing) => {
      setDraftDrawing(null);
      setActiveTool('select');
      setSelectedDrawingId(completed.id);
      commitDrawings([...drawingsRef.current, completed], true);
    },
    [commitDrawings]
  );

  // Keyboard shortcuts: Ctrl+Z, Ctrl+Y, Delete/Backspace, Enter (finish polyline), Esc
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const targetTag = (e.target as HTMLElement | null)?.tagName;
      const isEditingInput =
        targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT';
      if (isEditingInput) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))
      ) {
        e.preventDefault();
        handleRedo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedDrawingIdRef.current) {
        e.preventDefault();
        handleDeleteDrawing(selectedDrawingIdRef.current);
      } else if (e.key === 'Enter' && draftDrawingRef.current?.type === 'shape_polyline') {
        if (draftDrawingRef.current.points.length >= 2) {
          e.preventDefault();
          finalizeDraft(draftDrawingRef.current);
        }
      } else if (e.key === 'Escape') {
        if (draftDrawingRef.current) {
          setDraftDrawing(null);
          setActiveTool('select');
        } else if (activeToolRef.current !== 'select') {
          setActiveTool('select');
        } else if (selectedDrawingIdRef.current) {
          setSelectedDrawingId(null);
        } else if (isFullscreen && !document.fullscreenElement) {
          setIsFullscreen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [finalizeDraft, handleDeleteDrawing, handleRedo, handleUndo, isFullscreen]);

  // Native Fullscreen API + graceful fallback sync
  useEffect(() => {
    const onFsChange = () => {
      if (!document.fullscreenElement && isFullscreen) {
        setIsFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, [isFullscreen]);

  const toggleFullscreen = async () => {
    if (isFullscreen) {
      if (document.fullscreenElement) {
        try {
          await document.exitFullscreen();
        } catch {
          // ignore
        }
      }
      setIsFullscreen(false);
    } else {
      setIsFullscreen(true);
      try {
        if (fullscreenWrapperRef.current?.requestFullscreen) {
          await fullscreenWrapperRef.current.requestFullscreen();
        }
      } catch {
        // Fallback CSS fixed inset-0 z-50 already active via isFullscreen state
      }
    }
  };

  const applyAnnotationsToSeries = useCallback(
    (annotations: CabAnnotation[], visible: boolean) => {
      const candleSeries = candleSeriesRef.current;
      if (!candleSeries) return;

      for (const line of priceLinesRef.current) {
        try {
          candleSeries.removePriceLine(line);
        } catch {
          // Ignore if series was disposed
        }
      }
      priceLinesRef.current = [];

      if (markersPluginRef.current) {
        markersPluginRef.current.setMarkers(
          visible
            ? annotations.map((ann) => ({
                time: ann.cabTime as UTCTimestamp,
                position: 'belowBar' as const,
                color: '#D97706',
                shape: 'arrowUp' as const,
                text: `CAB (${ann.status})`,
              }))
            : []
        );
      }

      if (!visible || annotations.length === 0) return;

      const latestAnn = annotations[annotations.length - 1];
      const createdLines: IPriceLine[] = [
        candleSeries.createPriceLine({
          price: latestAnn.cabHigh,
          color: '#D97706',
          lineWidth: 1,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: 'CAB High',
        }),
        candleSeries.createPriceLine({
          price: latestAnn.cabLow,
          color: '#64748B',
          lineWidth: 1,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: 'CAB Low',
        }),
        candleSeries.createPriceLine({
          price: latestAnn.triggerPrice,
          color: '#2563EB',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: 'Buy Trigger',
        }),
        candleSeries.createPriceLine({
          price: latestAnn.stopLoss,
          color: '#DC2626',
          lineWidth: 1,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: 'Mandatory SL',
        }),
      ];

      if (latestAnn.takeProfit) {
        createdLines.push(
          candleSeries.createPriceLine({
            price: latestAnn.takeProfit,
            color: '#16A34A',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: 'Target (2R)',
          })
        );
      }

      priceLinesRef.current = createdLines;
    },
    []
  );

  const syncSeriesData = useCallback(
    (data: MarketDataResponse, fitViewport: boolean) => {
      const candleSeries = candleSeriesRef.current;
      const volumeSeries = volumeSeriesRef.current;
      if (!candleSeries || !volumeSeries) return;

      barsRef.current = data.bars.map((b) => ({ ...b }));
      lastSeqRef.current = data.lastSeq ?? 0;

      candleSeries.setData(
        data.bars.map((b) => ({
          time: b.time as UTCTimestamp,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        }))
      );

      volumeSeries.setData(
        data.bars.map((b) => ({
          time: b.time as UTCTimestamp,
          value: b.volume,
          color: b.isCabCandidate
            ? '#D97706'
            : b.close >= b.open
              ? 'rgba(22, 163, 74, 0.45)'
              : 'rgba(220, 38, 38, 0.45)',
        }))
      );

      applyAnnotationsToSeries(data.annotations, showAnnotations);

      drawingPrimitiveRef.current?.updateState({
        bars: barsRef.current,
        timeframeSec: TIMEFRAME_SECONDS[data.timeframe],
        priceDecimals: getPriceDecimalsCount(data.instrument),
      });

      if (fitViewport) {
        chartApiRef.current?.timeScale().fitContent();
      }
    },
    [applyAnnotationsToSeries, showAnnotations]
  );

  const fetchMarketData = useCallback(
    async (instId: string, tf: Timeframe, options?: { silent?: boolean; fit?: boolean }) => {
      syncingRef.current = true;
      if (!options?.silent) {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await fetch(
          `/api/market-data?instrumentId=${encodeURIComponent(instId)}&timeframe=${encodeURIComponent(tf)}`
        );
        const data = (await res.json()) as MarketDataResponse & { error?: string };
        if (!res.ok) {
          throw new Error(data.error || 'Failed to load market data.');
        }

        if (instId !== selectedInstrumentIdRef.current || tf !== timeframeRef.current) {
          return;
        }

        marketMetaRef.current = {
          validated: data.validated,
          volumeSource: data.volumeSource,
          staleThresholdMs: data.telemetry?.staleThresholdMs ?? 5000,
          disconnectThresholdMs: data.telemetry?.disconnectThresholdMs ?? 20000,
        };
        setMarketData(data);

        const lastBar = data.bars[data.bars.length - 1] ?? null;
        setActiveCandle(lastBar ? { ...lastBar } : null);

        if (data.latestTick) {
          setLiveQuote({
            bid: data.latestTick.bid,
            ask: data.latestTick.ask,
            mid: data.latestTick.mid,
            spreadPoints: data.latestTick.spreadPoints,
            sourceSymbol: data.latestTick.sourceSymbol,
            sourceName: data.latestTick.sourceName,
            sourceTimestampMs: data.latestTick.sourceTimestampMs,
            serverTimeMs: data.latestTick.serverTimeMs,
            eventType: data.latestTick.eventType,
          });
        } else {
          setLiveQuote({
            bid: null,
            ask: null,
            mid: null,
            spreadPoints: null,
            sourceSymbol: data.instrument.brokerSymbol,
            sourceName: data.telemetry?.actualSource ?? 'Awaiting first tick',
            sourceTimestampMs: null,
            serverTimeMs: data.serverTimeMs,
            eventType: null,
          });
        }

        if (data.telemetry) {
          setActualSource(data.telemetry.actualSource);
          setExnessBridgeConnected(data.telemetry.exnessBridgeConnected);
          setTicksLast60s(data.telemetry.ticksLast60s);
          setTickStream(data.telemetry.recentTicks ?? []);
          setFeedStatus(data.telemetry.feedStatus);
          lastTickReceivedAtRef.current = data.telemetry.lastTickReceivedAtMs;
          setLastTickReceivedAtMs(data.telemetry.lastTickReceivedAtMs);
          gatewayDisconnectedRef.current =
            data.telemetry.feedStatus === 'DISCONNECTED' && !data.telemetry.upstreamConnected;
          if (data.telemetry.feedStatus !== 'LIVE') {
            setFeedStatusReason(
              data.telemetry.lastTickReceivedAtMs
                ? `Last tick ${Math.round((Date.now() - data.telemetry.lastTickReceivedAtMs) / 1000)}s ago`
                : 'Awaiting live upstream tick'
            );
          } else {
            setFeedStatusReason(undefined);
          }
        }

        if (data.validated && candleSeriesRef.current) {
          syncSeriesData(data, options?.fit ?? true);
        }
        syncingRef.current = false;
      } catch (e) {
        syncingRef.current = false;
        setError(e instanceof Error ? e.message : 'Unable to fetch market data.');
      } finally {
        if (!options?.silent) {
          setLoading(false);
        }
      }
    },
    [syncSeriesData]
  );

  // Initial & instrument/timeframe change fetch
  useEffect(() => {
    setInspectedBar(null);
    lastSeqRef.current = 0;
    fetchMarketData(selectedInstrumentId, timeframe, { silent: false, fit: true });
  }, [selectedInstrumentId, timeframe, fetchMarketData]);

  // Create chart instance + attach DrawingPrimitive + attach Pointer Interaction Layer
  const isChartReady = Boolean(marketData?.validated);
  useEffect(() => {
    if (!isChartReady || !chartContainerRef.current) {
      return;
    }

    const container = chartContainerRef.current;
    const isDark = theme === 'dark';

    const chart = createChart(container, {
      width: Math.max(300, container.clientWidth),
      height: Math.max(380, container.clientHeight || 480),
      layout: {
        background: {
          type: ColorType.Solid,
          color: isDark ? '#0F1521' : '#FFFFFF',
        },
        textColor: isDark ? '#94A3B8' : '#475569',
        fontFamily: '"IBM Plex Mono", monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: {
          color: isDark ? 'rgba(30, 41, 59, 0.55)' : 'rgba(226, 232, 240, 0.7)',
        },
        horzLines: {
          color: isDark ? 'rgba(30, 41, 59, 0.55)' : 'rgba(226, 232, 240, 0.7)',
        },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
      },
      rightPriceScale: {
        borderColor: isDark ? '#1E293B' : '#CBD5E1',
      },
      timeScale: {
        borderColor: isDark ? '#1E293B' : '#CBD5E1',
        timeVisible: true,
        secondsVisible: timeframeRef.current === 'M1',
        rightOffset: 12,
      },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#16A34A',
      downColor: '#DC2626',
      borderVisible: false,
      wickUpColor: '#16A34A',
      wickDownColor: '#DC2626',
      lastValueVisible: true,
      priceLineVisible: true,
    });

    candleSeries.priceScale().applyOptions({
      scaleMargins: {
        top: 0.06,
        bottom: 0.25,
      },
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });

    volumeSeries.priceScale().applyOptions({
      scaleMargins: {
        top: 0.78,
        bottom: 0,
      },
    });

    const markersPlugin = createSeriesMarkers(candleSeries, []);
    const drawingPrimitive = new ChartDrawingPrimitive({
      drawings: drawingsRef.current,
      draftDrawing: draftDrawingRef.current,
      selectedId: selectedDrawingIdRef.current,
      hideAll: false,
      bars: barsRef.current,
      timeframeSec: TIMEFRAME_SECONDS[timeframeRef.current],
      priceDecimals: activeDecimals,
      theme: isDark ? 'dark' : 'light',
      magnetSnapPoint: null,
    });
    candleSeries.attachPrimitive(drawingPrimitive);

    chartApiRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;
    markersPluginRef.current = markersPlugin;
    drawingPrimitiveRef.current = drawingPrimitive;

    if (marketData && marketData.validated) {
      syncSeriesData(marketData, true);
    }

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || !param.point) {
        setInspectedBar(null);
        return;
      }
      const t = Number(param.time);
      const bar = barsRef.current.find((b) => b.time === t);
      setInspectedBar(bar ? { ...bar } : null);
    });

    // Interactive Drawing Placement, Selection, Drag & Anchor Resize Handlers
    const getLocalXY = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      return { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    };

    const setChartInteractionEnabled = (enabled: boolean) => {
      chart.applyOptions({
        handleScroll: enabled,
        handleScale: enabled,
      });
    };

    const makeNewDrawing = (toolId: DrawingToolType, points: DrawingPoint[]): ChartDrawing => {
      const def = TOOL_BY_ID[toolId];
      const nowIso = new Date().toISOString();
      return {
        id: `DRW-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        instrumentId: selectedInstrumentIdRef.current,
        timeframe: timeframeRef.current,
        type: toolId,
        points,
        color: defaultStyleRef.current.color || def.defaultColor,
        lineWidth: defaultStyleRef.current.lineWidth,
        lineStyle: defaultStyleRef.current.lineStyle,
        fillOpacity: 0.14,
        extendRight: false,
        showPriceLabels: def.supportsPriceLabels ?? false,
        fibLevels: def.defaultFibLevels ? [...def.defaultFibLevels] : undefined,
        text:
          toolId === 'text_label'
            ? 'CAB Note'
            : toolId === 'callout_note'
              ? 'Liquidity / VSA'
              : toolId === 'price_level_line'
                ? 'Key Level'
                : toolId === 'price_tag'
                  ? 'Ref'
                  : undefined,
        locked: false,
        hidden: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    };

    const handleMouseDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      const { x, y } = getLocalXY(ev);
      const prim = drawingPrimitiveRef.current;
      if (!prim) return;

      const tool = activeToolRef.current;

      if (tool === 'select') {
        const hit = prim.hitTestDrawings(x, y);
        if (!hit) {
          setSelectedDrawingId(null);
          return; // Let Lightweight Charts handle normal panning
        }

        ev.stopPropagation();
        setSelectedDrawingId(hit.drawing.id);
        if (hit.drawing.locked) return;

        const mapped = prim.xyToPoint(x, y, magnetModeRef.current);
        if (!mapped) return;

        setChartInteractionEnabled(false);
        dragStateRef.current = {
          mode: hit.handleIndex !== null ? 'move_handle' : 'move_object',
          drawingId: hit.drawing.id,
          handleIndex: hit.handleIndex ?? undefined,
          startPoint: mapped.point,
          initialPoints: hit.drawing.points.map((p) => ({ ...p })),
          startXY: { x, y },
          movedPx: 0,
        };
        return;
      }

      // Drawing placement mode
      ev.stopPropagation();
      const mapped = prim.xyToPoint(x, y, magnetModeRef.current);
      if (!mapped) return;

      const def = TOOL_BY_ID[tool];
      if (!def) return;

      if (def.requiredPoints === 1) {
        const created = makeNewDrawing(tool, [mapped.point]);
        finalizeDraft(created);
        return;
      }

      if (def.requiredPoints === 'freehand') {
        setChartInteractionEnabled(false);
        const draft = makeNewDrawing(tool, [mapped.point]);
        setDraftDrawing(draft);
        dragStateRef.current = {
          mode: 'freehand',
          startXY: { x, y },
          movedPx: 0,
        };
        return;
      }

      if (def.requiredPoints === 'polyline') {
        const curDraft = draftDrawingRef.current;
        if (!curDraft) {
          setDraftDrawing(makeNewDrawing(tool, [mapped.point, mapped.point]));
        } else {
          const pts = [...curDraft.points.slice(0, -1), mapped.point, mapped.point];
          setDraftDrawing({ ...curDraft, points: pts });
        }
        return;
      }

      // Fixed N-point tools (2..6)
      const curDraft = draftDrawingRef.current;
      if (!curDraft) {
        const draft = makeNewDrawing(tool, [mapped.point, mapped.point]);
        setDraftDrawing(draft);
        if (def.requiredPoints === 2) {
          setChartInteractionEnabled(false);
          dragStateRef.current = {
            mode: 'drag_2pt',
            startXY: { x, y },
            movedPx: 0,
          };
        }
      } else {
        const committedCount = curDraft.points.length; // includes preview tail
        const anchoredPts = [...curDraft.points.slice(0, committedCount - 1), mapped.point];
        if (anchoredPts.length >= (def.requiredPoints as number)) {
          finalizeDraft({ ...curDraft, points: anchoredPts });
        } else {
          setDraftDrawing({
            ...curDraft,
            points: [...anchoredPts, mapped.point],
          });
        }
      }
    };

    const handleMouseMove = (ev: MouseEvent) => {
      const { x, y } = getLocalXY(ev);
      const prim = drawingPrimitiveRef.current;
      if (!prim) return;

      const mapped = prim.xyToPoint(x, y, magnetModeRef.current);
      prim.updateState({ magnetSnapPoint: mapped?.snappedXY ?? null });

      const drag = dragStateRef.current;

      if (drag.mode === 'move_handle' && drag.drawingId && drag.handleIndex !== undefined && mapped) {
        const target = drawingsRef.current.find((d) => d.id === drag.drawingId);
        if (!target || target.locked) return;
        const nextPts = target.points.map((p, idx) =>
          idx === drag.handleIndex ? mapped.point : p
        );
        const updated = drawingsRef.current.map((d) =>
          d.id === drag.drawingId ? { ...d, points: nextPts } : d
        );
        setDrawings(updated);
        return;
      }

      if (drag.mode === 'move_object' && drag.drawingId && drag.startPoint && drag.initialPoints && mapped) {
        const dt = mapped.point.time - drag.startPoint.time;
        const dp = mapped.point.price - drag.startPoint.price;
        const nextPts = drag.initialPoints.map((p) => ({
          time: Math.round(p.time + dt),
          price: Number((p.price + dp).toFixed(getPriceDecimalsCount(activeInst))),
        }));
        const updated = drawingsRef.current.map((d) =>
          d.id === drag.drawingId ? { ...d, points: nextPts } : d
        );
        setDrawings(updated);
        return;
      }

      if (drag.mode === 'freehand' && draftDrawingRef.current && mapped) {
        const lastXY = drag.startXY ?? { x, y };
        if (Math.hypot(x - lastXY.x, y - lastXY.y) >= 4) {
          drag.startXY = { x, y };
          const next = {
            ...draftDrawingRef.current,
            points: [...draftDrawingRef.current.points, mapped.point],
          };
          setDraftDrawing(next);
        }
        return;
      }

      if (drag.mode === 'drag_2pt' && draftDrawingRef.current && mapped && drag.startXY) {
        drag.movedPx = Math.hypot(x - drag.startXY.x, y - drag.startXY.y);
        const nextPts = [draftDrawingRef.current.points[0], mapped.point];
        setDraftDrawing({ ...draftDrawingRef.current, points: nextPts });
        return;
      }

      // Update rubberband preview point for multi-click placement
      if (draftDrawingRef.current && mapped) {
        const pts = [...draftDrawingRef.current.points];
        pts[pts.length - 1] = mapped.point;
        setDraftDrawing({ ...draftDrawingRef.current, points: pts });
      }
    };

    const handleMouseUp = (ev: MouseEvent) => {
      const drag = dragStateRef.current;
      if (drag.mode === 'idle') return;

      setChartInteractionEnabled(true);

      if (drag.mode === 'move_handle' || drag.mode === 'move_object') {
        dragStateRef.current = { mode: 'idle' };
        commitDrawings(drawingsRef.current, true);
        return;
      }

      if (drag.mode === 'freehand' && draftDrawingRef.current) {
        dragStateRef.current = { mode: 'idle' };
        if (draftDrawingRef.current.points.length >= 2) {
          finalizeDraft(draftDrawingRef.current);
        } else {
          setDraftDrawing(null);
        }
        return;
      }

      if (drag.mode === 'drag_2pt' && draftDrawingRef.current) {
        const moved = drag.movedPx ?? 0;
        dragStateRef.current = { mode: 'idle' };
        if (moved >= 14) {
          const { x, y } = getLocalXY(ev);
          const mapped = drawingPrimitiveRef.current?.xyToPoint(x, y, magnetModeRef.current);
          const p0 = draftDrawingRef.current.points[0];
          const p1 = mapped?.point ?? draftDrawingRef.current.points[1];
          finalizeDraft({ ...draftDrawingRef.current, points: [p0, p1] });
        }
      }
    };

    const handleDoubleClick = (ev: MouseEvent) => {
      if (draftDrawingRef.current?.type === 'shape_polyline') {
        ev.stopPropagation();
        const pts = draftDrawingRef.current.points.slice(0, -1);
        if (pts.length >= 2) {
          finalizeDraft({ ...draftDrawingRef.current, points: pts });
        } else {
          setDraftDrawing(null);
        }
      }
    };

    const handleMouseLeave = () => {
      drawingPrimitiveRef.current?.updateState({ magnetSnapPoint: null });
    };

    container.addEventListener('mousedown', handleMouseDown, true);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    container.addEventListener('dblclick', handleDoubleClick, true);
    container.addEventListener('mouseleave', handleMouseLeave);

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (chartApiRef.current && width > 50 && height > 100) {
          chartApiRef.current.applyOptions({
            width: Math.floor(width),
            height: Math.floor(height),
          });
        }
      }
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      container.removeEventListener('mousedown', handleMouseDown, true);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      container.removeEventListener('dblclick', handleDoubleClick, true);
      container.removeEventListener('mouseleave', handleMouseLeave);
      priceLinesRef.current = [];
      markersPluginRef.current = null;
      if (drawingPrimitiveRef.current && candleSeriesRef.current) {
        try {
          candleSeriesRef.current.detachPrimitive(drawingPrimitiveRef.current);
        } catch {
          // ignore
        }
      }
      drawingPrimitiveRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      chart.remove();
      chartApiRef.current = null;
    };
    // Intentionally only mount/dispose when validated status flips
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isChartReady]);

  // Apply theme & timeScale updates smoothly without destroying chart or zoom position
  useEffect(() => {
    const chart = chartApiRef.current;
    if (!chart) return;
    const isDark = theme === 'dark';
    chart.applyOptions({
      layout: {
        background: {
          type: ColorType.Solid,
          color: isDark ? '#0F1521' : '#FFFFFF',
        },
        textColor: isDark ? '#94A3B8' : '#475569',
      },
      grid: {
        vertLines: {
          color: isDark ? 'rgba(30, 41, 59, 0.55)' : 'rgba(226, 232, 240, 0.7)',
        },
        horzLines: {
          color: isDark ? 'rgba(30, 41, 59, 0.55)' : 'rgba(226, 232, 240, 0.7)',
        },
      },
      rightPriceScale: {
        borderColor: isDark ? '#1E293B' : '#CBD5E1',
      },
      timeScale: {
        borderColor: isDark ? '#1E293B' : '#CBD5E1',
        secondsVisible: timeframe === 'M1',
      },
    });
  }, [theme, timeframe]);

  // Toggle or refresh CAB annotations cleanly without touching candle data
  useEffect(() => {
    if (!marketData?.validated) return;
    applyAnnotationsToSeries(marketData.annotations, showAnnotations);
  }, [marketData, showAnnotations, applyAnnotationsToSeries]);

  // Incremental tick handler — updates current candle or creates new UTC timeframe bucket without reloading chart
  const handleIncomingTick = useCallback((tick: MarketTick, windowCount60s: number) => {
    if (syncingRef.current) return;
    if (tick.instrumentId !== selectedInstrumentIdRef.current) return;
    if (tick.seq <= lastSeqRef.current) return;

    lastSeqRef.current = tick.seq;
    lastTickReceivedAtRef.current = tick.serverTimeMs;
    setLastTickReceivedAtMs(tick.serverTimeMs);
    gatewayDisconnectedRef.current = false;
    setFeedStatus('LIVE');
    setFeedStatusReason(undefined);
    setActualSource(
      tick.eventType === 'EXNESS_BRIDGE'
        ? tick.sourceName
        : `${tick.sourceName} · Exness MT5 Bridge: Not Connected`
    );
    setExnessBridgeConnected(tick.eventType === 'EXNESS_BRIDGE');
    setTicksLast60s(windowCount60s);

    setTickStream((prev) => [tick, ...prev].slice(0, 40));

    const tfSec = TIMEFRAME_SECONDS[timeframeRef.current];
    const tickSec = Math.floor(tick.sourceTimestampMs / 1000);
    const bucketTime = Math.floor(tickSec / tfSec) * tfSec;

    const bars = barsRef.current;
    const lastBar = bars[bars.length - 1];
    const volIncrement = tick.tradeQty > 0 ? tick.tradeQty : 0;

    let updatedBar: CandleBar;

    if (!lastBar || bucketTime > lastBar.time) {
      updatedBar = {
        time: bucketTime,
        open: tick.mid,
        high: tick.mid,
        low: tick.mid,
        close: tick.mid,
        volume: volIncrement,
      };
      bars.push(updatedBar);
      if (bars.length > 300) {
        bars.shift();
      }
    } else if (bucketTime === lastBar.time) {
      lastBar.high = Math.max(lastBar.high, tick.mid);
      lastBar.low = Math.min(lastBar.low, tick.mid);
      lastBar.close = tick.mid;
      if (volIncrement > 0) {
        lastBar.volume = Math.round((lastBar.volume + volIncrement) * 10000) / 10000;
      }
      updatedBar = lastBar;
    } else {
      return;
    }

    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;

    if (candleSeries) {
      candleSeries.update({
        time: updatedBar.time as UTCTimestamp,
        open: updatedBar.open,
        high: updatedBar.high,
        low: updatedBar.low,
        close: updatedBar.close,
      });
    }

    if (volumeSeries) {
      volumeSeries.update({
        time: updatedBar.time as UTCTimestamp,
        value: updatedBar.volume,
        color:
          updatedBar.close >= updatedBar.open
            ? 'rgba(22, 163, 74, 0.45)'
            : 'rgba(220, 38, 38, 0.45)',
      });
    }

    drawingPrimitiveRef.current?.updateState({ bars: barsRef.current });

    setLiveQuote({
      bid: tick.bid,
      ask: tick.ask,
      mid: tick.mid,
      spreadPoints: tick.spreadPoints,
      sourceSymbol: tick.sourceSymbol,
      sourceName: tick.sourceName,
      sourceTimestampMs: tick.sourceTimestampMs,
      serverTimeMs: tick.serverTimeMs,
      eventType: tick.eventType,
    });
    setActiveCandle({ ...updatedBar });
  }, []);

  // Managed WebSocket connection lifecycle with controlled exponential backoff + stale-feed watchdog
  useEffect(() => {
    let unmounted = false;

    const sendSubscription = (ws: WebSocket, instId: string) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'subscribe', instrumentId: instId }));
      }
    };

    const connect = () => {
      if (unmounted) return;
      if (
        wsRef.current &&
        (wsRef.current.readyState === WebSocket.OPEN ||
          wsRef.current.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/ws/market`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (unmounted) {
          ws.close();
          return;
        }
        reconnectAttemptRef.current = 0;
        sendSubscription(ws, selectedInstrumentIdRef.current);

        if (needsResyncRef.current) {
          needsResyncRef.current = false;
          fetchMarketData(selectedInstrumentIdRef.current, timeframeRef.current, {
            silent: true,
            fit: false,
          });
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as MarketWsServerMessage;
          if (msg.type === 'tick') {
            handleIncomingTick(msg.tick, msg.ticksLast60s);
          } else if (msg.type === 'subscribed') {
            gatewayDisconnectedRef.current = msg.status === 'DISCONNECTED';
            lastTickReceivedAtRef.current = msg.lastTickReceivedAtMs;
            setLastTickReceivedAtMs(msg.lastTickReceivedAtMs);
            setTicksLast60s(msg.ticksLast60s);
            setActualSource(msg.actualSource);
            setExnessBridgeConnected(msg.exnessBridgeConnected);
            setFeedStatus(msg.status);
            setFeedStatusReason(
              msg.status === 'LIVE'
                ? undefined
                : msg.lastTickReceivedAtMs
                  ? `Last tick ${Math.round((Date.now() - msg.lastTickReceivedAtMs) / 1000)}s ago`
                  : 'Awaiting live tick receipt'
            );
          } else if (msg.type === 'feed:status') {
            if (!msg.instrumentId || msg.instrumentId === selectedInstrumentIdRef.current) {
              gatewayDisconnectedRef.current = msg.status === 'DISCONNECTED';
              setFeedStatus(msg.status);
              setFeedStatusReason(msg.reason);
              if (typeof msg.ticksLast60s === 'number') {
                setTicksLast60s(msg.ticksLast60s);
              }
              if (msg.lastTickReceivedAtMs !== undefined) {
                lastTickReceivedAtRef.current = msg.lastTickReceivedAtMs;
                setLastTickReceivedAtMs(msg.lastTickReceivedAtMs);
              }
            }
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onerror = () => {
        // Close handler manages exponential backoff
      };

      ws.onclose = () => {
        wsRef.current = null;
        if (unmounted) return;
        needsResyncRef.current = true;
        setFeedStatus('RECONNECTING');
        setFeedStatusReason('WebSocket closed; reconnecting with backoff');

        const attempt = reconnectAttemptRef.current;
        reconnectAttemptRef.current = Math.min(attempt + 1, 6);
        const backoffMs = Math.min(15000, 1000 * Math.pow(2, attempt));

        reconnectTimerRef.current = window.setTimeout(() => {
          connect();
        }, backoffMs);
      };
    };

    connect();

    const watchdog = window.setInterval(() => {
      if (unmounted) return;
      const tNow = Date.now();
      setNowMs(tNow);

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (gatewayDisconnectedRef.current || !marketMetaRef.current.validated) {
          setFeedStatus('DISCONNECTED');
          return;
        }
        const lastRx = lastTickReceivedAtRef.current;
        if (lastRx === null) {
          setFeedStatus('DELAYED');
          setFeedStatusReason('No tick received yet');
          return;
        }
        const ageMs = tNow - lastRx;
        if (ageMs > marketMetaRef.current.disconnectThresholdMs) {
          setFeedStatus('DISCONNECTED');
          setFeedStatusReason(
            `No tick received for ${Math.round(ageMs / 1000)}s (>20s disconnect threshold)`
          );
        } else if (ageMs > marketMetaRef.current.staleThresholdMs) {
          setFeedStatus('DELAYED');
          setFeedStatusReason(
            `No tick received for ${Math.round(ageMs / 1000)}s (>5s stale threshold)`
          );
        }
      } else if (!reconnectTimerRef.current) {
        setFeedStatus('DISCONNECTED');
      }
    }, 1000);

    return () => {
      unmounted = true;
      window.clearInterval(watchdog);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [fetchMarketData, handleIncomingTick]);

  // Resubscribe cleanly whenever user switches instrument
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'subscribe', instrumentId: selectedInstrumentId }));
    }
  }, [selectedInstrumentId]);

  const latestDecision = marketData?.decisions[marketData.decisions.length - 1];
  const selectedDrawing = drawings.find((d) => d.id === selectedDrawingId) ?? null;

  const handleExecute = async (setupId: string) => {
    setExecutingId(setupId);
    try {
      await onExecuteDemoSetup(setupId);
      await fetchMarketData(selectedInstrumentId, timeframe, { silent: true, fit: false });
    } finally {
      setExecutingId(null);
    }
  };

  const statusColorClass =
    feedStatus === 'LIVE'
      ? 'text-emerald-600 dark:text-emerald-400'
      : feedStatus === 'DELAYED' || feedStatus === 'RECONNECTING'
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-red-600 dark:text-red-400';

  const lastTickAgeSec =
    lastTickReceivedAtMs !== null ? Math.max(0, (nowMs - lastTickReceivedAtMs) / 1000) : null;

  const quoteMidDelta =
    activeCandle && liveQuote?.mid !== null && liveQuote?.mid !== undefined
      ? Math.abs(activeCandle.close - liveQuote.mid)
      : null;

  const expectedBucketSec =
    Math.floor(Math.floor(nowMs / 1000) / TIMEFRAME_SECONDS[timeframe]) *
    TIMEFRAME_SECONDS[timeframe];
  const isActiveCandleBucketCurrent = activeCandle ? activeCandle.time === expectedBucketSec : false;

  return (
    <div
      ref={fullscreenWrapperRef}
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 flex flex-col gap-3 p-3 bg-slate-50 dark:bg-[#0B0F17] overflow-hidden'
          : 'space-y-4'
      }
    >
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

          <div
            className="flex items-center gap-1 p-1 rounded-md bg-slate-100 dark:bg-slate-900"
            role="group"
            aria-label="Timeframe Selector"
          >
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
                  timeframe === tf
                    ? ''
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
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
            onClick={() => setShowAnnotations((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-medium transition-colors whitespace-nowrap ${
              showAnnotations
                ? 'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400'
                : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
            }`}
          >
            <Crosshair className="w-3.5 h-3.5" />
            <span>CAB Annotations: {showAnnotations ? 'Visible' : 'Hidden'}</span>
          </button>

          <button
            type="button"
            onClick={() => chartApiRef.current?.timeScale().fitContent()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset Zoom</span>
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            title={isFullscreen ? 'Exit Full Screen Chart (Esc)' : 'Enter Full Screen Chart'}
            aria-label={isFullscreen ? 'Exit Full Screen' : 'Full Screen'}
            style={
              isFullscreen
                ? { backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }
                : undefined
            }
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-semibold transition-colors whitespace-nowrap ${
              isFullscreen
                ? 'border-transparent'
                : 'border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {isFullscreen ? (
              <>
                <Minimize2 className="w-3.5 h-3.5" />
                <span>Exit Full Screen</span>
              </>
            ) : (
              <>
                <Maximize2 className="w-3.5 h-3.5" />
                <span>Full Screen</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Live Bid/Ask, Provenance & Status Bar */}
      <div className="px-4 py-2 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-1 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-400 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              {activeInst?.requestedLabel} ({activeInst?.brokerSymbol}) · {timeframe}
            </span>
            {marketData?.validated && (
              <>
                <span aria-hidden="true">|</span>
                {liveQuote?.bid !== null && liveQuote?.ask !== null && liveQuote ? (
                  <>
                    <span>
                      Bid{' '}
                      <strong className="text-red-600 dark:text-red-400">
                        {formatPriceDecimals(activeInst, liveQuote.bid)}
                      </strong>
                    </span>
                    <span>
                      Ask{' '}
                      <strong className="text-emerald-600 dark:text-emerald-400">
                        {formatPriceDecimals(activeInst, liveQuote.ask)}
                      </strong>
                    </span>
                    <span>
                      Mid{' '}
                      <strong className="text-slate-900 dark:text-slate-100">
                        {liveQuote.mid !== null
                          ? formatPriceDecimals(activeInst, liveQuote.mid)
                          : '--'}
                      </strong>
                    </span>
                    <span>Spread {liveQuote.spreadPoints ?? 0} pts</span>
                  </>
                ) : (
                  <span className="text-amber-600 dark:text-amber-400">
                    Bid/Ask awaiting first live tick
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span>Server UTC: {formatUtcHms(nowMs)}</span>
            <span aria-hidden="true">|</span>
            <span>
              Last Tick UTC:{' '}
              <strong className="text-slate-900 dark:text-slate-200">
                {formatUtcHms(lastTickReceivedAtMs)}
              </strong>
              {lastTickAgeSec !== null ? ` (${lastTickAgeSec.toFixed(1)}s ago)` : ''}
            </span>
            <span aria-hidden="true">|</span>
            <span>
              60s Ticks:{' '}
              <strong className="text-slate-900 dark:text-slate-200">{ticksLast60s}</strong>
            </span>
            <span aria-hidden="true">|</span>
            <span className={`font-semibold ${statusColorClass}`}>
              FEED: {feedStatus}
              {feedStatusReason ? ` (${feedStatusReason})` : ''}
            </span>
          </div>
        </div>

        {!isFullscreen && (
          <div className="pt-1 border-t border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span>
              Actual Data Source:{' '}
              <strong className="text-slate-800 dark:text-slate-200">{actualSource}</strong>
            </span>
            <span>
              Exness MT5 Bridge:{' '}
              <strong
                className={
                  exnessBridgeConnected
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-amber-600 dark:text-amber-400'
                }
              >
                {exnessBridgeConnected ? 'CONNECTED' : 'NOT CONNECTED (Public Proxy Active)'}
              </strong>{' '}
              · Volume: {marketData?.volumeSource ?? activeInst?.volumeBasis}
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="p-3 rounded-lg border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {marketData && !marketData.validated ? (
        <div className="p-8 rounded-lg bg-white dark:bg-[#111827] border border-amber-300 dark:border-amber-800/60 text-center space-y-3">
          <AlertTriangle className="w-8 h-8 text-amber-500 mx-auto" />
          <h3 className="text-base font-semibold text-slate-900 dark:text-white">
            {marketData.instrument.requestedLabel} — Charting & Scanning Blocked Pending Validation
          </h3>
          <p className="text-sm text-slate-600 dark:text-slate-300 max-w-xl mx-auto">
            {marketData.instrument.validationNote ||
              'Broker symbol, contract specs, and volume basis must pass the 6-point validation checklist before live charting or scanning is enabled.'}
          </p>
          <button
            type="button"
            onClick={onNavigateInstruments}
            style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }}
            className="px-4 py-2 rounded-md text-xs font-semibold hover:opacity-90"
          >
            Open Instrument Validation Checklist
          </button>
        </div>
      ) : (
        <div className={isFullscreen ? 'flex-1 min-h-0 flex flex-col' : 'space-y-5'}>
          <div
            className={
              isFullscreen
                ? 'flex-1 min-h-0 flex flex-col'
                : 'grid grid-cols-1 xl:grid-cols-12 gap-5 items-start'
            }
          >
            {/* Primary Chart Panel with Left Drawing Toolbar & Drawing Style Bar */}
            <div
              className={`${
                isFullscreen ? 'flex-1 min-h-0 flex flex-col' : 'xl:col-span-8 flex flex-col'
              } rounded-lg bg-white dark:bg-[#0F1521] border border-slate-200 dark:border-slate-800 overflow-hidden`}
            >
              {/* Active Forming Candle OHLCV Strip */}
              <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-800 space-y-1 text-xs font-mono tabular-nums shrink-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {activeCandle ? (
                    <div className="flex flex-wrap items-center gap-3 text-slate-800 dark:text-slate-200">
                      <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                        Active {timeframe}: {formatUtcBarTime(activeCandle.time)} UTC
                      </span>
                      <span>O {formatPriceDecimals(activeInst, activeCandle.open)}</span>
                      <span>H {formatPriceDecimals(activeInst, activeCandle.high)}</span>
                      <span>L {formatPriceDecimals(activeInst, activeCandle.low)}</span>
                      <span>
                        C{' '}
                        <strong className="text-slate-900 dark:text-white">
                          {formatPriceDecimals(activeInst, activeCandle.close)}
                        </strong>
                      </span>
                      <span>Vol {activeCandle.volume}</span>
                      {activeCandle.relativeVolume !== undefined && (
                        <span className="text-amber-600 dark:text-amber-400">
                          RelVol {activeCandle.relativeVolume}x
                        </span>
                      )}
                    </div>
                  ) : (
                    <span className="text-slate-500">Awaiting active candle...</span>
                  )}

                  <span
                    className={`text-[11px] font-semibold ${
                      isActiveCandleBucketCurrent
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {isActiveCandleBucketCurrent
                      ? `UTC Aligned (${formatUtcHms(expectedBucketSec * 1000).slice(0, 5)})`
                      : `Bucket Lag (Expected ${formatUtcHms(expectedBucketSec * 1000).slice(0, 5)} UTC)`}
                  </span>
                </div>

                {inspectedBar && (
                  <div className="pt-1 border-t border-slate-100 dark:border-slate-800/70 flex flex-wrap items-center gap-3 text-[11px] text-amber-700 dark:text-amber-300">
                    <span className="font-semibold">
                      Inspecting Bar: {formatUtcBarTime(inspectedBar.time)} UTC
                    </span>
                    <span>O {formatPriceDecimals(activeInst, inspectedBar.open)}</span>
                    <span>H {formatPriceDecimals(activeInst, inspectedBar.high)}</span>
                    <span>L {formatPriceDecimals(activeInst, inspectedBar.low)}</span>
                    <span>C {formatPriceDecimals(activeInst, inspectedBar.close)}</span>
                    <span>Vol {inspectedBar.volume}</span>
                  </div>
                )}
              </div>

              {/* Drawing Context & Style Inspector Strip */}
              <DrawingStyleBar
                activeTool={activeTool}
                selectedDrawing={selectedDrawing}
                drawings={drawings}
                defaultColor={defaultColor}
                defaultLineWidth={defaultLineWidth}
                defaultLineStyle={defaultLineStyle}
                onChangeDefaultStyle={(patch) => {
                  if (patch.color !== undefined) setDefaultColor(patch.color);
                  if (patch.lineWidth !== undefined) setDefaultLineWidth(patch.lineWidth);
                  if (patch.lineStyle !== undefined) setDefaultLineStyle(patch.lineStyle);
                }}
                onUpdateDrawing={handleUpdateDrawing}
                onSelectDrawing={(id) => {
                  setActiveTool('select');
                  setSelectedDrawingId(id);
                }}
                onDeleteDrawing={handleDeleteDrawing}
                draftPointCount={draftDrawing ? draftDrawing.points.length : 0}
                onFinishDraftPolyline={() => {
                  if (draftDrawing && draftDrawing.points.length >= 2) {
                    finalizeDraft({
                      ...draftDrawing,
                      points: draftDrawing.points.slice(0, -1),
                    });
                  }
                }}
                onCancelDraft={() => {
                  setDraftDrawing(null);
                  setActiveTool('select');
                }}
              />

              {/* Left Drawing Toolbar + Responsive Chart Viewport */}
              <div
                className={`flex items-stretch ${
                  isFullscreen ? 'flex-1 min-h-0' : 'h-[500px]'
                }`}
              >
                <DrawingToolbar
                  activeTool={activeTool}
                  onSelectTool={handleSelectTool}
                  magnetMode={magnetMode}
                  onCycleMagnet={() =>
                    setMagnetMode((m) => (m === 'off' ? 'weak' : m === 'weak' ? 'strong' : 'off'))
                  }
                  hideAll={hideAllDrawings}
                  onToggleHideAll={() => setHideAllDrawings((v) => !v)}
                  hasSelection={Boolean(selectedDrawing)}
                  selectedLocked={Boolean(selectedDrawing?.locked)}
                  onToggleLockSelected={() => {
                    if (selectedDrawing) {
                      handleUpdateDrawing(selectedDrawing.id, { locked: !selectedDrawing.locked });
                    }
                  }}
                  onClearSelection={() => setSelectedDrawingId(null)}
                  onDeleteSelected={() => {
                    if (selectedDrawing) handleDeleteDrawing(selectedDrawing.id);
                  }}
                  onClearAll={handleClearAllDrawings}
                  canUndo={undoCount > 0}
                  canRedo={redoCount > 0}
                  onUndo={handleUndo}
                  onRedo={handleRedo}
                  collapsed={toolbarCollapsed}
                  onToggleCollapse={() => setToolbarCollapsed((v) => !v)}
                  drawingCount={drawings.length}
                />

                <div
                  className={`relative flex-1 min-w-0 ${
                    activeTool !== 'select' ? 'cursor-crosshair' : 'cursor-default'
                  }`}
                >
                  {loading && !marketData && (
                    <div className="absolute inset-0 flex items-center justify-center text-xs font-mono text-slate-500">
                      Loading OHLCV & Volume Series...
                    </div>
                  )}
                  <div
                    ref={chartContainerRef}
                    className={`w-full h-full ${loading && !marketData ? 'hidden' : 'block'}`}
                  />
                </div>
              </div>
            </div>

            {/* CAB Annotation & Setup Inspector (hidden in Full Screen for maximum chart area) */}
            {!isFullscreen && (
              <div className="xl:col-span-4 p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Latest CAB Setup Evaluation
                  </h2>
                  {latestDecision && (
                    <span className="text-xs font-mono font-semibold text-slate-700 dark:text-slate-300">
                      {latestDecision.disposition}
                    </span>
                  )}
                </div>

                {!latestDecision ? (
                  <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
                    No CAB candidates detected in current {timeframe} window.
                  </div>
                ) : (
                  <div className="space-y-4 text-xs">
                    <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 space-y-1">
                      <div>Setup ID: {latestDecision.id}</div>
                      <div>
                        Rule Version: {latestDecision.strategyVersion} · {latestDecision.direction}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 p-3 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 font-mono tabular-nums">
                      <div>
                        <div className="text-slate-500">CAB High / Trigger</div>
                        <div className="font-semibold text-slate-900 dark:text-white">
                          {latestDecision.triggerLevel}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500">CAB Low</div>
                        <div className="font-semibold text-slate-900 dark:text-white">
                          {latestDecision.cabLow}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500">Mandatory SL</div>
                        <div className="font-semibold text-red-600 dark:text-red-400">
                          {latestDecision.stopLoss}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-500">Demo Size / Risk</div>
                        <div className="font-semibold text-slate-900 dark:text-white">
                          {latestDecision.calculatedLotSize} lots ({latestDecision.riskPctOfEquity}%)
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between font-medium text-slate-900 dark:text-white mb-1.5">
                        <span>Provisional Quality Score</span>
                        <span className="font-mono">{latestDecision.score.total} / 100</span>
                      </div>
                      <div className="space-y-1 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                        <div className="flex justify-between">
                          <span>Context & Trend</span>
                          <span>{latestDecision.score.marketContext}/20</span>
                        </div>
                        <div className="flex justify-between">
                          <span>CAB Candle & Background</span>
                          <span>{latestDecision.score.cabCandleAndBackground}/25</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Volume Confirmation</span>
                          <span>{latestDecision.score.volumeConfirmation}/20</span>
                        </div>
                        <div className="flex justify-between">
                          <span>Trigger & Execution & Risk</span>
                          <span>
                            {latestDecision.score.triggerAndPrice +
                              latestDecision.score.executionConditions +
                              latestDecision.score.riskCompliance}
                            /35
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="font-medium text-slate-900 dark:text-white">Mandatory Gates</div>
                      {latestDecision.gates.map((g) => (
                        <div
                          key={g.gateId}
                          className="flex items-start justify-between gap-2 text-[11px]"
                        >
                          <span className="text-slate-600 dark:text-slate-300">{g.label}</span>
                          <span
                            className={`font-mono font-semibold shrink-0 ${
                              g.passed
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {g.passed ? 'PASS' : 'FAIL'}
                          </span>
                        </div>
                      ))}
                    </div>

                    <p className="text-slate-600 dark:text-slate-300 leading-relaxed border-t border-slate-200 dark:border-slate-800 pt-3">
                      {latestDecision.explanation}
                    </p>

                    <button
                      type="button"
                      onClick={() => handleExecute(latestDecision.id)}
                      disabled={
                        latestDecision.disposition !== 'APPROVED' ||
                        executingId === latestDecision.id
                      }
                      style={
                        latestDecision.disposition === 'APPROVED'
                          ? { backgroundColor: 'var(--accent)', color: 'var(--accent-foreground)' }
                          : undefined
                      }
                      className="w-full py-2 px-3 rounded-md text-xs font-semibold transition-opacity disabled:opacity-40 disabled:bg-slate-200 dark:disabled:bg-slate-800 disabled:text-slate-500"
                    >
                      {executingId === latestDecision.id
                        ? 'Submitting Demo Order...'
                        : latestDecision.disposition === 'APPROVED'
                          ? 'Execute Gated Demo Order'
                          : `Blocked (${latestDecision.disposition})`}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Genuine Incremental Tick Stream (hidden in Full Screen to keep full chart focus) */}
          {!isFullscreen && (
            <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Incremental Tick Stream ({tickStream.length} Recent Genuine Events)
                  </h3>
                  <p className="text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                    Source Timestamp vs Server UTC · Mid = (Bid+Ask)/2 updates active OHLC · Trade Qty updates volume
                  </p>
                </div>
                <div className="text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300">
                  {activeCandle && liveQuote?.mid !== null && liveQuote?.mid !== undefined ? (
                    <span>
                      Quote/Candle Sync:{' '}
                      <strong
                        className={
                          quoteMidDelta !== null &&
                          quoteMidDelta <= (activeInst?.tickSize ?? 0.01) * 2
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-amber-600 dark:text-amber-400'
                        }
                      >
                        Close {formatPriceDecimals(activeInst, activeCandle.close)} vs Mid{' '}
                        {formatPriceDecimals(activeInst, liveQuote.mid)} (Δ{' '}
                        {quoteMidDelta !== null
                          ? formatPriceDecimals(activeInst, quoteMidDelta)
                          : '0'}
                        )
                      </strong>
                    </span>
                  ) : (
                    <span>Quote/Candle Sync: Waiting for live tick</span>
                  )}
                </div>
              </div>

              {tickStream.length === 0 ? (
                <div className="py-6 text-center text-xs font-mono text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-800 rounded-md">
                  No genuine upstream ticks received yet for {activeInst?.requestedLabel}. Zero fabricated rows displayed.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-60 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-md">
                  <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="py-2 px-3 font-medium">Seq</th>
                        <th className="py-2 px-3 font-medium">Event</th>
                        <th className="py-2 px-3 font-medium">Feed Symbol</th>
                        <th className="py-2 px-3 font-medium">Source UTC</th>
                        <th className="py-2 px-3 font-medium">Server Rx UTC</th>
                        <th className="py-2 px-3 font-medium text-right">Bid</th>
                        <th className="py-2 px-3 font-medium text-right">Ask</th>
                        <th className="py-2 px-3 font-medium text-right">Mid</th>
                        <th className="py-2 px-3 font-medium text-right">Trade Qty</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70 text-slate-700 dark:text-slate-300">
                      {tickStream.map((t) => (
                        <tr
                          key={`${t.instrumentId}-${t.seq}`}
                          className="hover:bg-slate-50 dark:hover:bg-slate-800/30"
                        >
                          <td className="py-1.5 px-3 text-slate-500">#{t.seq}</td>
                          <td className="py-1.5 px-3">
                            <span
                              className={
                                t.eventType === 'TRADE'
                                  ? 'text-amber-600 dark:text-amber-400 font-semibold'
                                  : t.eventType === 'EXNESS_BRIDGE'
                                    ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                    : 'text-slate-600 dark:text-slate-300'
                              }
                            >
                              {t.eventType}
                            </span>
                          </td>
                          <td className="py-1.5 px-3">{t.sourceSymbol}</td>
                          <td className="py-1.5 px-3">{formatUtcHmsMs(t.sourceTimestampMs)}</td>
                          <td className="py-1.5 px-3">{formatUtcHmsMs(t.serverTimeMs)}</td>
                          <td className="py-1.5 px-3 text-right text-red-600 dark:text-red-400">
                            {formatPriceDecimals(activeInst, t.bid)}
                          </td>
                          <td className="py-1.5 px-3 text-right text-emerald-600 dark:text-emerald-400">
                            {formatPriceDecimals(activeInst, t.ask)}
                          </td>
                          <td className="py-1.5 px-3 text-right font-semibold text-slate-900 dark:text-white">
                            {formatPriceDecimals(activeInst, t.mid)}
                          </td>
                          <td className="py-1.5 px-3 text-right">
                            {t.tradeQty > 0 ? t.tradeQty : '0 (Quote)'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
