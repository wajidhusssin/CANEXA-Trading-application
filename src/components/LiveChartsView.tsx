import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  AutopilotState,
  BrokerAccount,
  CabAnnotation,
  CabSetupDecision,
  CandleBar,
  CandleReconciliationResult,
  FeedStatus,
  FeedTelemetry,
  InstrumentSpec,
  MarketTick,
  MarketWsServerMessage,
  OandaStatusSummary,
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
import {
  formatChartAxisTickNy,
  formatChartCrosshairNy,
  formatNyBarTime,
  formatNyHms,
  formatNyHmsMs,
  formatUtcBarTime,
  formatUtcHms,
  formatUtcHmsMs,
  getNewYorkZoneInfo,
} from '../utils/timezone';
import type { FeedThresholds, QuoteSnapshot, TradeSnapshot } from '../types/cabnexa';

interface LiveChartsViewProps {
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

interface LiveQuoteSnapshot {
  bid: number | null;
  ask: number | null;
  mid: number | null;
  spreadPoints: number | null;
  sourceSymbol: string;
  sourceName: string;
  hasSourceTimestamp: boolean;
  sourceTimestampMs: number | null;
  serverTimeMs: number;
  eventType: MarketTick['eventType'] | null;
}

interface LatencyMetrics {
  providerEventMs: number | null;
  backendReceiptMs: number | null;
  backendProcessedMs: number | null;
  frontendReceiptMs: number | null;
  displayAppliedMs: number | null;
  providerToBackendMs: number | null;
  backendProcessingMs: number | null;
  wsDeliveryMs: number | null;
  totalDisplayedMs: number | null;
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

function getPriceDecimalsCount(
  instrument: InstrumentSpec | undefined,
  providerType?: 'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY'
): number {
  if (!instrument) return 2;
  const tick = instrument.tickSize;
  let tickDecimals = 2;
  if (Number.isFinite(tick) && tick > 0) {
    if (tick >= 1) tickDecimals = 0;
    else {
      const derived = Math.round(-Math.log10(tick));
      tickDecimals = Math.max(0, Math.min(8, derived));
    }
  }
  // Proxy crypto spot feeds (e.g. BTCUSDT) quote to 2 decimals even if broker CFD spec is 0.1
  if (providerType === 'PUBLIC_PROXY' && instrument.requestedLabel === 'BitcoinUSD') {
    return Math.max(tickDecimals, 2);
  }
  if (providerType === 'PUBLIC_PROXY' && instrument.requestedLabel === 'EUR/USD') {
    return Math.max(tickDecimals, 5);
  }
  return tickDecimals;
}

function getPriceMinMove(decimals: number): number {
  return Number(Math.pow(10, -decimals).toFixed(decimals));
}

function formatPriceDecimals(
  instrument: InstrumentSpec | undefined,
  value: number,
  providerType?: 'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY'
): string {
  return value.toFixed(getPriceDecimalsCount(instrument, providerType));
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
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [upstreamError, setUpstreamError] = useState<UpstreamErrorMetadata | null>(null);

  const [activeCandle, setActiveCandle] = useState<CandleBar | null>(null);
  const [inspectedBar, setInspectedBar] = useState<CandleBar | null>(null);

  const [liveQuote, setLiveQuote] = useState<LiveQuoteSnapshot | null>(null);
  const [lastTradeSnap, setLastTradeSnap] = useState<TradeSnapshot | null>(null);
  const [feedStatus, setFeedStatus] = useState<FeedStatus>('RECONNECTING');
  const [feedStatusReason, setFeedStatusReason] = useState<string | undefined>(
    'Connecting to market stream...'
  );
  const [actualSource, setActualSource] = useState<string>('Resolving upstream stream...');
  const [providerType, setProviderType] = useState<'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY'>('PUBLIC_PROXY');
  const [isProxyData, setIsProxyData] = useState<boolean>(true);
  const [proxyWarningLabel, setProxyWarningLabel] = useState<string | null>('PROXY DATA — NOT BROKER DATA');
  const [oandaStatus, setOandaStatus] = useState<OandaStatusSummary | null>(null);
  const [reconciliation, setReconciliation] = useState<CandleReconciliationResult | null>(null);
  const [reconcilingBusy, setReconcilingBusy] = useState<boolean>(false);
  const [reconnectingOandaBusy, setReconnectingOandaBusy] = useState<boolean>(false);
  const [exnessBridgeConnected, setExnessBridgeConnected] = useState<boolean>(false);
  const [ticksLast60s, setTicksLast60s] = useState<number>(0);
  const [quoteCount60s, setQuoteCount60s] = useState<number>(0);
  const [tradeCount60s, setTradeCount60s] = useState<number>(0);
  const [totalQuoteEvents, setTotalQuoteEvents] = useState<number>(0);
  const [totalTradeEvents, setTotalTradeEvents] = useState<number>(0);
  const [tickStream, setTickStream] = useState<MarketTick[]>([]);
  const [lastTickReceivedAtMs, setLastTickReceivedAtMs] = useState<number | null>(null);
  const [lastQuoteReceiptMs, setLastQuoteReceiptMs] = useState<number | null>(null);
  const [lastSourceTimestampMs, setLastSourceTimestampMs] = useState<number | null>(null);
  const [heartbeatAtMs, setHeartbeatAtMs] = useState<number | null>(null);
  const [thresholds, setThresholds] = useState<FeedThresholds>({
    freshMs: 1000,
    delayedMs: 3000,
    staleMs: 3000,
    disconnectMs: 12000,
  });
  const [editFreshMs, setEditFreshMs] = useState<string>('1000');
  const [editDelayedMs, setEditDelayedMs] = useState<string>('3000');
  const [editDisconnectMs, setEditDisconnectMs] = useState<string>('12000');
  const [savingThresholds, setSavingThresholds] = useState<boolean>(false);
  const [latencyMetrics, setLatencyMetrics] = useState<LatencyMetrics>({
    providerEventMs: null,
    backendReceiptMs: null,
    backendProcessedMs: null,
    frontendReceiptMs: null,
    displayAppliedMs: null,
    providerToBackendMs: null,
    backendProcessingMs: null,
    wsDeliveryMs: null,
    totalDisplayedMs: null,
  });
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [showAnnotations, setShowAnnotations] = useState(true);
  const showAnnotationsRef = useRef<boolean>(showAnnotations);
  showAnnotationsRef.current = showAnnotations;
  const [feedRowsVisible, setFeedRowsVisible] = useState<boolean>(() => {
    const saved = localStorage.getItem('cabnexa_feed_rows_visible_v1');
    return saved !== null ? saved === 'true' : true;
  });

  useEffect(() => {
    localStorage.setItem('cabnexa_feed_rows_visible_v1', String(feedRowsVisible));
  }, [feedRowsVisible]);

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
  const liveBidLineRef = useRef<IPriceLine | null>(null);
  const liveAskLineRef = useRef<IPriceLine | null>(null);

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

  // Authoritative client-side bar buffer, queued tick buffer & sequence guards
  const barsRef = useRef<CandleBar[]>([]);
  const pendingTicksRef = useRef<
    Array<{
      tick: MarketTick;
      ticksLast60s: number;
      quoteCount60s?: number;
      tradeCount60s?: number;
      totalQuoteEvents?: number;
      totalTradeEvents?: number;
      lastQuote?: QuoteSnapshot | null;
      lastTrade?: TradeSnapshot | null;
      heartbeatAtMs?: number | null;
      serverBroadcastAtMs: number;
      frontendRxMs: number;
    }>
  >([]);
  const lastSeqRef = useRef<number>(0);
  const syncingRef = useRef<boolean>(false);
  const fetchRequestIdRef = useRef<number>(0);
  const selectedInstrumentIdRef = useRef<string>(selectedInstrumentId);
  const timeframeRef = useRef<Timeframe>(timeframe);
  const providerTypeRef = useRef<'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY'>(providerType);
  providerTypeRef.current = providerType;

  // Batched non-chart React UI telemetry flush refs (keeps chart rendering 100% synchronous while preventing 150Hz React storms)
  const uiFlushTimerRef = useRef<number | null>(null);
  const uiTickBufferRef = useRef<MarketTick[]>([]);
  const uiPendingRef = useRef<{
    ticksLast60s?: number;
    quoteCount60s?: number;
    tradeCount60s?: number;
    totalQuoteEvents?: number;
    totalTradeEvents?: number;
    lastTickReceivedAtMs?: number | null;
    lastQuoteReceiptMs?: number | null;
    lastSourceTimestampMs?: number | null;
    heartbeatAtMs?: number | null;
    liveQuote?: LiveQuoteSnapshot;
    lastTrade?: TradeSnapshot | null;
    feedStatus?: FeedStatus;
    feedStatusReason?: string | undefined;
    providerType?: 'OANDA_V20' | 'EXNESS_BRIDGE' | 'PUBLIC_PROXY';
    actualSource?: string;
    exnessBridgeConnected?: boolean;
    latencyMetrics?: LatencyMetrics;
    activeCandle?: CandleBar;
  }>({});

  const marketMetaRef = useRef<{
    validated: boolean;
    volumeSource: string;
    freshThresholdMs: number;
    delayedThresholdMs: number;
    disconnectThresholdMs: number;
  }>({
    validated: false,
    volumeSource: '',
    freshThresholdMs: 1000,
    delayedThresholdMs: 3000,
    disconnectThresholdMs: 12000,
  });

  // WebSocket lifecycle & UTC clock-sync refs
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef<number>(0);
  const needsResyncRef = useRef<boolean>(false);
  const lastWsMessageAtRef = useRef<number>(Date.now());
  const lastTickReceivedAtRef = useRef<number | null>(null);
  const lastQuoteReceiptRef = useRef<number | null>(null);
  const lastSourceTimestampRef = useRef<number | null>(null);
  const heartbeatAtRef = useRef<number | null>(null);
  const serverClockOffsetMsRef = useRef<number>(0);
  const gatewayDisconnectedRef = useRef<boolean>(false);
  const oandaStatusRef = useRef<OandaStatusSummary | null>(null);
  oandaStatusRef.current = oandaStatus;

  selectedInstrumentIdRef.current = selectedInstrumentId;
  timeframeRef.current = timeframe;

  const activeInst = instruments.find((i) => i.id === selectedInstrumentId);
  const activeInstRef = useRef<InstrumentSpec | undefined>(activeInst);
  activeInstRef.current = activeInst;
  const activeDecimals = getPriceDecimalsCount(activeInst, providerType);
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

  const exitFullscreen = useCallback(async () => {
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        // Ignore browser exit errors and restore in-app layout
      }
    }
    setIsFullscreen(false);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (isFullscreen) {
      await exitFullscreen();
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
  }, [exitFullscreen, isFullscreen]);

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
        } else if (isFullscreen) {
          void exitFullscreen();
        } else if (activeToolRef.current !== 'select') {
          setActiveTool('select');
        } else if (selectedDrawingIdRef.current) {
          setSelectedDrawingId(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exitFullscreen, finalizeDraft, handleDeleteDrawing, handleRedo, handleUndo, isFullscreen]);

  // Native Fullscreen API + graceful fallback sync
  useEffect(() => {
    const onFsChange = () => {
      const fsElement = document.fullscreenElement;
      if (!fsElement) {
        setIsFullscreen(false);
      } else if (fsElement === fullscreenWrapperRef.current) {
        setIsFullscreen(true);
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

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

      const sortedAnnotations = [...annotations].sort((a, b) => a.cabTime - b.cabTime);

      if (markersPluginRef.current) {
        markersPluginRef.current.setMarkers(
          visible
            ? sortedAnnotations.map((ann) => ({
                time: ann.cabTime as UTCTimestamp,
                position: 'belowBar' as const,
                color: '#D97706',
                shape: 'arrowUp' as const,
                text: `CAB (${ann.status})`,
              }))
            : []
        );
      }

      if (!visible || sortedAnnotations.length === 0) return;

      const latestAnn = sortedAnnotations[sortedAnnotations.length - 1];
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

  const removeLiveQuoteLines = useCallback(() => {
    const candleSeries = candleSeriesRef.current;
    if (candleSeries) {
      if (liveBidLineRef.current) {
        try {
          candleSeries.removePriceLine(liveBidLineRef.current);
        } catch {
          // Ignore disposed series
        }
      }
      if (liveAskLineRef.current) {
        try {
          candleSeries.removePriceLine(liveAskLineRef.current);
        } catch {
          // Ignore disposed series
        }
      }
    }
    liveBidLineRef.current = null;
    liveAskLineRef.current = null;
  }, []);

  // Moves live Bid/Ask reference lines in place without recreating the chart or polluting candle/volume data
  const updateLiveQuoteLines = useCallback((bid: number | null, ask: number | null) => {
    const candleSeries = candleSeriesRef.current;
    if (!candleSeries) return;

    if (typeof bid === 'number' && Number.isFinite(bid) && bid > 0) {
      if (!liveBidLineRef.current) {
        liveBidLineRef.current = candleSeries.createPriceLine({
          price: bid,
          color: 'rgba(220, 38, 38, 0.7)',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: 'Bid',
        });
      } else {
        liveBidLineRef.current.applyOptions({ price: bid });
      }
    }

    if (typeof ask === 'number' && Number.isFinite(ask) && ask > 0) {
      if (!liveAskLineRef.current) {
        liveAskLineRef.current = candleSeries.createPriceLine({
          price: ask,
          color: 'rgba(22, 163, 74, 0.7)',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: 'Ask',
        });
      } else {
        liveAskLineRef.current.applyOptions({ price: ask });
      }
    }
  }, []);

  const flushUiTelemetry = useCallback(() => {
    if (uiFlushTimerRef.current !== null) {
      window.clearTimeout(uiFlushTimerRef.current);
      uiFlushTimerRef.current = null;
    }
    const pending = uiPendingRef.current;
    uiPendingRef.current = {};

    if (pending.lastTickReceivedAtMs !== undefined) setLastTickReceivedAtMs(pending.lastTickReceivedAtMs);
    if (pending.lastQuoteReceiptMs !== undefined) setLastQuoteReceiptMs(pending.lastQuoteReceiptMs);
    if (pending.lastSourceTimestampMs !== undefined) setLastSourceTimestampMs(pending.lastSourceTimestampMs);
    if (pending.heartbeatAtMs !== undefined) setHeartbeatAtMs(pending.heartbeatAtMs);
    if (pending.ticksLast60s !== undefined) setTicksLast60s(pending.ticksLast60s);
    if (pending.quoteCount60s !== undefined) setQuoteCount60s(pending.quoteCount60s);
    if (pending.tradeCount60s !== undefined) setTradeCount60s(pending.tradeCount60s);
    if (pending.totalQuoteEvents !== undefined) setTotalQuoteEvents(pending.totalQuoteEvents);
    if (pending.totalTradeEvents !== undefined) setTotalTradeEvents(pending.totalTradeEvents);
    if (pending.lastTrade !== undefined) setLastTradeSnap(pending.lastTrade);
    if (pending.liveQuote !== undefined) setLiveQuote(pending.liveQuote);
    if (pending.feedStatus !== undefined) setFeedStatus(pending.feedStatus);
    if (pending.feedStatusReason !== undefined) setFeedStatusReason(pending.feedStatusReason);
    if (pending.providerType !== undefined) {
      setProviderType(pending.providerType);
      setIsProxyData(pending.providerType === 'PUBLIC_PROXY');
      setProxyWarningLabel(
        pending.providerType === 'PUBLIC_PROXY' ? 'PROXY DATA — NOT BROKER DATA' : null
      );
    }
    if (pending.actualSource !== undefined) setActualSource(pending.actualSource);
    if (pending.exnessBridgeConnected !== undefined) {
      setExnessBridgeConnected(pending.exnessBridgeConnected);
    }
    if (pending.latencyMetrics !== undefined) setLatencyMetrics(pending.latencyMetrics);
    if (pending.activeCandle !== undefined) setActiveCandle(pending.activeCandle);

    if (uiTickBufferRef.current.length > 0) {
      const batch = uiTickBufferRef.current;
      uiTickBufferRef.current = [];
      setTickStream((prev) => [...batch, ...prev].slice(0, 40));
    }
  }, []);

  const scheduleUiFlush = useCallback(() => {
    if (uiFlushTimerRef.current !== null) return;
    uiFlushTimerRef.current = window.setTimeout(() => {
      flushUiTelemetry();
    }, 80);
  }, [flushUiTelemetry]);

  const syncSeriesData = useCallback(
    (data: MarketDataResponse, fitViewport: boolean) => {
      const candleSeries = candleSeriesRef.current;
      const volumeSeries = volumeSeriesRef.current;
      if (!candleSeries || !volumeSeries) return;

      const precision = getPriceDecimalsCount(data.instrument, data.telemetry?.providerType);
      const minMove = getPriceMinMove(precision);
      candleSeries.applyOptions({
        priceFormat: {
          type: 'price',
          precision,
          minMove,
        },
      });

      const validBars = sanitizeValidChartBars(data.bars);
      barsRef.current = validBars;
      lastSeqRef.current = data.lastSeq ?? 0;

      candleSeries.setData(
        validBars.map((b) => ({
          time: b.time as UTCTimestamp,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        }))
      );

      volumeSeries.setData(
        validBars.map((b) => ({
          time: b.time as UTCTimestamp,
          value: b.volume,
          color: b.isCabCandidate
            ? '#D97706'
            : b.close >= b.open
              ? 'rgba(22, 163, 74, 0.45)'
              : 'rgba(220, 38, 38, 0.45)',
        }))
      );

      applyAnnotationsToSeries(data.annotations, showAnnotationsRef.current);

      removeLiveQuoteLines();
      if (data.telemetry?.lastQuote) {
        updateLiveQuoteLines(data.telemetry.lastQuote.bid, data.telemetry.lastQuote.ask);
      } else if (data.latestTick) {
        updateLiveQuoteLines(data.latestTick.bid, data.latestTick.ask);
      }

      drawingPrimitiveRef.current?.updateState({
        bars: barsRef.current,
        timeframeSec: TIMEFRAME_SECONDS[data.timeframe],
        priceDecimals: precision,
      });

      if (fitViewport) {
        chartApiRef.current?.timeScale().fitContent();
      }
    },
    [applyAnnotationsToSeries, removeLiveQuoteLines, updateLiveQuoteLines]
  );

  // Incremental tick handler — cleanly separates BOOK_TICKER (BBO quote only) vs TRADE/BROKER price events.
  // Updates Lightweight Charts series and live Bid/Ask price lines synchronously on every genuine tick,
  // while batching non-chart React telemetry state updates to stay smooth even at 150+ ticks/sec.
  const handleIncomingTick = useCallback(
    (
      tick: MarketTick,
      windowCount60s: number,
      serverBroadcastAtMs?: number,
      frontendRxMsInput?: number,
      meta?: {
        quoteCount60s?: number;
        tradeCount60s?: number;
        totalQuoteEvents?: number;
        totalTradeEvents?: number;
        lastQuote?: QuoteSnapshot | null;
        lastTrade?: TradeSnapshot | null;
        heartbeatAtMs?: number | null;
      }
    ) => {
      const frontendRxMs = frontendRxMsInput ?? Date.now();
      if (tick.instrumentId !== selectedInstrumentIdRef.current) return;

      if (syncingRef.current) {
        pendingTicksRef.current.push({
          tick,
          ticksLast60s: windowCount60s,
          quoteCount60s: meta?.quoteCount60s,
          tradeCount60s: meta?.tradeCount60s,
          totalQuoteEvents: meta?.totalQuoteEvents,
          totalTradeEvents: meta?.totalTradeEvents,
          lastQuote: meta?.lastQuote,
          lastTrade: meta?.lastTrade,
          heartbeatAtMs: meta?.heartbeatAtMs,
          serverBroadcastAtMs: serverBroadcastAtMs ?? tick.backendProcessedAtMs ?? tick.serverTimeMs,
          frontendRxMs,
        });
        return;
      }

      if (tick.seq <= lastSeqRef.current) return;

      lastSeqRef.current = tick.seq;
      lastTickReceivedAtRef.current = tick.serverTimeMs;

      if (
        tick.eventType === 'BOOK_TICKER' ||
        tick.eventType === 'OANDA_PRICE' ||
        tick.eventType === 'EXNESS_BRIDGE'
      ) {
        lastQuoteReceiptRef.current = tick.serverTimeMs;
        uiPendingRef.current.lastQuoteReceiptMs = tick.serverTimeMs;
      }
      if (meta?.heartbeatAtMs !== undefined) {
        heartbeatAtRef.current = meta.heartbeatAtMs;
        uiPendingRef.current.heartbeatAtMs = meta.heartbeatAtMs;
      }
      if (tick.hasSourceTimestamp && tick.sourceTimestampMs !== null) {
        lastSourceTimestampRef.current = tick.sourceTimestampMs;
        uiPendingRef.current.lastSourceTimestampMs = tick.sourceTimestampMs;
      }

      // Immediately move live Bid/Ask reference lines on the chart for EVERY genuine quote/tick
      const qBid = meta?.lastQuote?.bid ?? tick.bid;
      const qAsk = meta?.lastQuote?.ask ?? tick.ask;
      updateLiveQuoteLines(qBid, qAsk);

      gatewayDisconnectedRef.current = false;
      const syncedNowMs = frontendRxMs + serverClockOffsetMsRef.current;
      const genuineRef = lastSourceTimestampRef.current;
      const ageMs = genuineRef !== null ? Math.max(0, syncedNowMs - genuineRef) : null;

      const nextStatus: FeedStatus =
        ageMs === null
          ? 'DELAYED'
          : ageMs <= marketMetaRef.current.freshThresholdMs
            ? 'FRESH'
            : ageMs <= marketMetaRef.current.delayedThresholdMs
              ? 'DELAYED'
              : 'STALE';

      uiPendingRef.current.lastTickReceivedAtMs = tick.serverTimeMs;
      uiPendingRef.current.ticksLast60s = windowCount60s;
      if (typeof meta?.quoteCount60s === 'number') uiPendingRef.current.quoteCount60s = meta.quoteCount60s;
      if (typeof meta?.tradeCount60s === 'number') uiPendingRef.current.tradeCount60s = meta.tradeCount60s;
      if (typeof meta?.totalQuoteEvents === 'number') {
        uiPendingRef.current.totalQuoteEvents = meta.totalQuoteEvents;
      }
      if (typeof meta?.totalTradeEvents === 'number') {
        uiPendingRef.current.totalTradeEvents = meta.totalTradeEvents;
      }
      if (meta?.lastTrade !== undefined) uiPendingRef.current.lastTrade = meta.lastTrade;
      uiPendingRef.current.feedStatus = nextStatus;
      uiPendingRef.current.feedStatusReason =
        ageMs === null
          ? 'Awaiting timestamped trade/price event (quote-only stream)'
          : nextStatus === 'FRESH'
            ? `Genuine age ${Math.round(ageMs)}ms`
            : `Measured genuine age ${Math.round(ageMs)}ms`;
      uiPendingRef.current.providerType = tick.providerType;
      uiPendingRef.current.actualSource = tick.sourceName;
      uiPendingRef.current.exnessBridgeConnected = tick.eventType === 'EXNESS_BRIDGE';

      // Keep newest ticks at the front of the batched buffer (capped to 40)
      uiTickBufferRef.current.unshift(tick);
      if (uiTickBufferRef.current.length > 40) {
        uiTickBufferRef.current.length = 40;
      }

      if (meta?.lastQuote) {
        uiPendingRef.current.liveQuote = {
          bid: meta.lastQuote.bid,
          ask: meta.lastQuote.ask,
          mid: meta.lastQuote.mid,
          spreadPoints: meta.lastQuote.spreadPoints,
          sourceSymbol: meta.lastQuote.sourceSymbol,
          sourceName: meta.lastQuote.sourceName,
          hasSourceTimestamp: meta.lastQuote.hasSourceTimestamp,
          sourceTimestampMs: meta.lastQuote.sourceTimestampMs,
          serverTimeMs: meta.lastQuote.serverReceiptMs,
          eventType: meta.lastQuote.eventType,
        };
      } else {
        uiPendingRef.current.liveQuote = {
          bid: tick.bid,
          ask: tick.ask,
          mid: tick.mid,
          spreadPoints: tick.spreadPoints,
          sourceSymbol: tick.sourceSymbol,
          sourceName: tick.sourceName,
          hasSourceTimestamp: tick.hasSourceTimestamp,
          sourceTimestampMs: tick.sourceTimestampMs,
          serverTimeMs: tick.serverTimeMs,
          eventType: tick.eventType,
        };
      }

      const displayAppliedMs = Date.now();
      const wsSentMs = serverBroadcastAtMs ?? tick.backendProcessedAtMs ?? tick.serverTimeMs;
      const wsDeliveryMs = Math.max(
        0,
        Math.round(frontendRxMs + serverClockOffsetMsRef.current - wsSentMs)
      );
      const totalDisplayedMs =
        tick.hasSourceTimestamp && tick.sourceTimestampMs !== null
          ? Math.max(
              0,
              Math.round(displayAppliedMs + serverClockOffsetMsRef.current - tick.sourceTimestampMs)
            )
          : null;

      uiPendingRef.current.latencyMetrics = {
        providerEventMs: tick.sourceTimestampMs,
        backendReceiptMs: tick.serverTimeMs,
        backendProcessedMs: tick.backendProcessedAtMs ?? tick.serverTimeMs,
        frontendReceiptMs: frontendRxMs,
        displayAppliedMs,
        providerToBackendMs: tick.providerToBackendDelayMs,
        backendProcessingMs: tick.backendProcessingDelayMs ?? 0,
        wsDeliveryMs,
        totalDisplayedMs,
      };

      // CRITICAL VOLUME & CANDLE SEPARATION:
      // Zero-quantity BOOK_TICKER quote updates MUST NOT modify trade-based candles or exchange volume.
      if (
        tick.eventType === 'BOOK_TICKER' ||
        !tick.hasSourceTimestamp ||
        tick.sourceTimestampMs === null
      ) {
        scheduleUiFlush();
        return;
      }

      if (tick.eventType === 'TRADE') {
        uiPendingRef.current.lastTrade = {
          price: tick.mid,
          qty: tick.tradeQty,
          sourceSymbol: tick.sourceSymbol,
          sourceName: tick.sourceName,
          sourceTimestampMs: tick.sourceTimestampMs,
          serverReceiptMs: tick.serverTimeMs,
          eventType: 'TRADE',
          tradeId: tick.tradeId,
        };
      }

      if (!Number.isFinite(tick.mid) || tick.mid <= 0) {
        scheduleUiFlush();
        return;
      }

      const tfSec = TIMEFRAME_SECONDS[timeframeRef.current];
      const tickSec = Math.floor(tick.sourceTimestampMs / 1000);
      const bucketTime = Math.floor(tickSec / tfSec) * tfSec;

      const bars = barsRef.current;
      const lastBar = bars[bars.length - 1];
      // Match backend aggregateEventIntoBars: PUBLIC_PROXY uses exchange tradeQty; broker/OANDA uses tick volume +1
      const volIncrement =
        tick.providerType === 'PUBLIC_PROXY' ? (tick.tradeQty > 0 ? tick.tradeQty : 0) : 1;

      let updatedBar: CandleBar;

      if (!lastBar || bucketTime > lastBar.time) {
        if (lastBar) {
          lastBar.completionStatus = 'COMPLETED';
          lastBar.elapsedFraction = 1;
        }
        updatedBar = {
          time: bucketTime,
          startTimestampMs: bucketTime * 1000,
          endTimestampMs: (bucketTime + tfSec) * 1000,
          open: tick.mid,
          high: tick.mid,
          low: tick.mid,
          close: tick.mid,
          volume: volIncrement,
          volumeSourceType:
            tick.providerType === 'PUBLIC_PROXY' ? 'EXCHANGE_TRADE_VOLUME' : 'BROKER_TICK_VOLUME',
          volumeAvailable: true,
          exchangeVolume: tick.providerType === 'PUBLIC_PROXY' ? volIncrement : null,
          brokerTickVolume: tick.providerType === 'PUBLIC_PROXY' ? null : volIncrement,
          tradeCount: tick.eventType === 'TRADE' ? 1 : 0,
          tickCount: 1,
          source:
            tick.providerType === 'OANDA_V20'
              ? 'OANDA_V20_MID'
              : tick.providerType === 'EXNESS_BRIDGE'
                ? 'EXNESS_BRIDGE'
                : 'PUBLIC_PROXY_TRADE',
          priceComponent: tick.providerType === 'PUBLIC_PROXY' ? 'TRADE' : 'MID',
          completionStatus: 'FORMING',
          elapsedFraction: Math.max(
            0.05,
            Math.min(1, (syncedNowMs - bucketTime * 1000) / (tfSec * 1000))
          ),
        };
        bars.push(updatedBar);
        if (bars.length > 300) {
          bars.shift();
        }
      } else if (bucketTime === lastBar.time) {
        lastBar.high = Math.max(lastBar.high, tick.mid);
        lastBar.low = Math.min(lastBar.low, tick.mid);
        lastBar.close = tick.mid;
        lastBar.tickCount = (lastBar.tickCount ?? 0) + 1;
        if (tick.eventType === 'TRADE') {
          lastBar.tradeCount = (lastBar.tradeCount ?? 0) + 1;
        }
        lastBar.completionStatus = 'FORMING';
        lastBar.elapsedFraction = Math.max(
          0.05,
          Math.min(1, (syncedNowMs - lastBar.time * 1000) / (tfSec * 1000))
        );
        if (volIncrement > 0) {
          lastBar.volume = Math.round((lastBar.volume + volIncrement) * 1000000) / 1000000;
          if (tick.providerType === 'PUBLIC_PROXY') {
            lastBar.exchangeVolume = lastBar.volume;
          } else {
            lastBar.brokerTickVolume = lastBar.volume;
          }
        }
        updatedBar = lastBar;
      } else {
        scheduleUiFlush();
        return;
      }

      // Immediately update Lightweight Charts candle & volume series synchronously on every tick
      const candleSeries = candleSeriesRef.current;
      const volumeSeries = volumeSeriesRef.current;

      try {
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
      } catch {
        // Ignore transient out-of-range series updates while chart is switching/rebuilding
      }

      drawingPrimitiveRef.current?.updateState({ bars: barsRef.current });
      uiPendingRef.current.activeCandle = { ...updatedBar };
      scheduleUiFlush();
    },
    [scheduleUiFlush, updateLiveQuoteLines]
  );

  const clearDisplayedChartData = useCallback(() => {
    barsRef.current = [];
    setMarketData(null);
    setActiveCandle(null);
    setInspectedBar(null);
    setLiveQuote(null);
    setLastTradeSnap(null);
    setTickStream([]);
    try {
      candleSeriesRef.current?.setData([]);
    } catch {
      // Ignore if disposed
    }
    try {
      volumeSeriesRef.current?.setData([]);
    } catch {
      // Ignore if disposed
    }
    applyAnnotationsToSeries([], false);
    removeLiveQuoteLines();
    drawingPrimitiveRef.current?.updateState({ bars: [] });
  }, [applyAnnotationsToSeries, removeLiveQuoteLines]);

  const fetchMarketData = useCallback(
    async (instId: string, tf: Timeframe, options?: { silent?: boolean; fit?: boolean }) => {
      const requestId = ++fetchRequestIdRef.current;
      syncingRef.current = true;
      pendingTicksRef.current = [];
      if (!options?.silent) {
        setLoading(true);
      }
      setError(null);
      setUpstreamError(null);
      try {
        const res = await fetch(
          `/api/market-data?instrumentId=${encodeURIComponent(instId)}&timeframe=${encodeURIComponent(tf)}`
        );
        let rawPayload: unknown = null;
        try {
          rawPayload = await res.json();
        } catch {
          rawPayload = null;
        }
        if (!res.ok) {
          const parsedErr = extractUpstreamErrorFromPayload(rawPayload, res.status);
          if (requestId === fetchRequestIdRef.current) {
            const failed = applyChartFetchFailure({
              previous: barsRef.current.length > 0 ? { validated: true, bars: barsRef.current } : null,
              message: parsedErr.message,
              upstreamError: parsedErr.upstreamError,
            });
            clearDisplayedChartData();
            setError(failed.error);
            setUpstreamError(failed.upstreamError);
            setFeedStatus('DISCONNECTED');
            setFeedStatusReason(
              parsedErr.upstreamError?.message ?? parsedErr.message
            );
            setLoading(false);
            syncingRef.current = false;
            pendingTicksRef.current = [];
          }
          return;
        }

        if (
          !rawPayload ||
          typeof rawPayload !== 'object' ||
          !Array.isArray((rawPayload as Partial<MarketDataResponse>).bars)
        ) {
          if (requestId === fetchRequestIdRef.current) {
            const failed = applyChartFetchFailure({
              previous: barsRef.current.length > 0 ? { validated: true, bars: barsRef.current } : null,
              message: 'Received an unexpected or non-JSON market data response.',
              upstreamError: null,
            });
            clearDisplayedChartData();
            setError(failed.error);
            setUpstreamError(failed.upstreamError);
            setFeedStatus('DISCONNECTED');
            setFeedStatusReason(failed.error ?? 'Unexpected market data response');
            setLoading(false);
            syncingRef.current = false;
            pendingTicksRef.current = [];
          }
          return;
        }

        const data = rawPayload as MarketDataResponse;

        if (
          requestId !== fetchRequestIdRef.current ||
          instId !== selectedInstrumentIdRef.current ||
          tf !== timeframeRef.current
        ) {
          return;
        }

        if (typeof data.serverTimeMs === 'number') {
          serverClockOffsetMsRef.current = data.serverTimeMs - Date.now();
        }

        const freshMs = data.telemetry?.freshThresholdMs ?? 1000;
        const delayedMs = data.telemetry?.delayedThresholdMs ?? 3000;
        const disconnectMs = data.telemetry?.disconnectThresholdMs ?? 12000;
        marketMetaRef.current = {
          validated: data.validated,
          volumeSource: data.volumeSource,
          freshThresholdMs: freshMs,
          delayedThresholdMs: delayedMs,
          disconnectThresholdMs: disconnectMs,
        };
        setThresholds({ freshMs, delayedMs, staleMs: delayedMs, disconnectMs });
        setEditFreshMs(String(freshMs));
        setEditDelayedMs(String(delayedMs));
        setEditDisconnectMs(String(disconnectMs));
        const nextSuccess = applyChartFetchSuccess(data);
        setMarketData(nextSuccess.marketData);
        setError(nextSuccess.error);
        setUpstreamError(nextSuccess.upstreamError);

        const lastBar = data.bars[data.bars.length - 1] ?? null;
        setActiveCandle(lastBar ? { ...lastBar } : null);

        if (data.telemetry?.lastQuote) {
          const lq = data.telemetry.lastQuote;
          setLiveQuote({
            bid: lq.bid,
            ask: lq.ask,
            mid: lq.mid,
            spreadPoints: lq.spreadPoints,
            sourceSymbol: lq.sourceSymbol,
            sourceName: lq.sourceName,
            hasSourceTimestamp: lq.hasSourceTimestamp,
            sourceTimestampMs: lq.sourceTimestampMs,
            serverTimeMs: lq.serverReceiptMs,
            eventType: lq.eventType,
          });
        } else if (data.latestTick) {
          setLiveQuote({
            bid: data.latestTick.bid,
            ask: data.latestTick.ask,
            mid: data.latestTick.mid,
            spreadPoints: data.latestTick.spreadPoints,
            sourceSymbol: data.latestTick.sourceSymbol,
            sourceName: data.latestTick.sourceName,
            hasSourceTimestamp: data.latestTick.hasSourceTimestamp,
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
            hasSourceTimestamp: false,
            sourceTimestampMs: null,
            serverTimeMs: data.serverTimeMs,
            eventType: null,
          });
        }

        if (data.telemetry) {
          setProviderType(data.telemetry.providerType);
          setIsProxyData(data.telemetry.isProxyData);
          setProxyWarningLabel(data.telemetry.proxyWarningLabel);
          setActualSource(data.telemetry.actualSource);
          setOandaStatus(data.telemetry.oandaStatus);
          setReconciliation(data.telemetry.reconciliation);
          setExnessBridgeConnected(data.telemetry.exnessBridgeConnected);
          setTicksLast60s(data.telemetry.ticksLast60s);
          setQuoteCount60s(data.telemetry.quoteCount60s);
          setTradeCount60s(data.telemetry.tradeCount60s);
          setTotalQuoteEvents(data.telemetry.totalQuoteEvents);
          setTotalTradeEvents(data.telemetry.totalTradeEvents);
          setLastTradeSnap(data.telemetry.lastTrade);
          setTickStream(data.telemetry.recentTicks ?? []);
          setFeedStatus(data.telemetry.feedStatus);
          lastTickReceivedAtRef.current = data.telemetry.lastTickReceivedAtMs;
          lastQuoteReceiptRef.current = data.telemetry.lastQuoteReceiptMs;
          lastSourceTimestampRef.current = data.telemetry.lastSourceTimestampMs;
          heartbeatAtRef.current = data.telemetry.heartbeatAtMs;
          setLastTickReceivedAtMs(data.telemetry.lastTickReceivedAtMs);
          setLastQuoteReceiptMs(data.telemetry.lastQuoteReceiptMs);
          setLastSourceTimestampMs(data.telemetry.lastSourceTimestampMs);
          setHeartbeatAtMs(data.telemetry.heartbeatAtMs);
          setLatencyMetrics((prev) => ({
            ...prev,
            providerEventMs: data.telemetry.lastSourceTimestampMs,
            backendReceiptMs: data.telemetry.lastTickReceivedAtMs,
            backendProcessedMs: data.telemetry.lastProcessedAtMs,
            providerToBackendMs: data.telemetry.lastProviderToBackendDelayMs,
            backendProcessingMs: data.telemetry.lastBackendProcessingDelayMs,
          }));
          gatewayDisconnectedRef.current =
            data.telemetry.feedStatus === 'DISCONNECTED' && !data.telemetry.upstreamConnected;
          if (data.telemetry.feedStatus !== 'FRESH') {
            setFeedStatusReason(
              data.telemetry.lastGenuineSourceEventAgeMs !== null
                ? `Measured age ${data.telemetry.lastGenuineSourceEventAgeMs}ms`
                : 'Awaiting genuine source trade/price update'
            );
          } else {
            setFeedStatusReason(
              data.telemetry.lastGenuineSourceEventAgeMs !== null
                ? `Age ${data.telemetry.lastGenuineSourceEventAgeMs}ms`
                : undefined
            );
          }
        }

        if (data.validated && candleSeriesRef.current) {
          syncSeriesData(data, options?.fit ?? true);
        }
        syncingRef.current = false;

        // Replay any WS ticks that arrived while historical bars were syncing
        const queued = pendingTicksRef.current;
        pendingTicksRef.current = [];
        for (const q of queued) {
          handleIncomingTick(q.tick, q.ticksLast60s, q.serverBroadcastAtMs, q.frontendRxMs, {
            quoteCount60s: q.quoteCount60s,
            tradeCount60s: q.tradeCount60s,
            totalQuoteEvents: q.totalQuoteEvents,
            totalTradeEvents: q.totalTradeEvents,
            lastQuote: q.lastQuote,
            lastTrade: q.lastTrade,
            heartbeatAtMs: q.heartbeatAtMs,
          });
        }
      } catch (e) {
        if (requestId === fetchRequestIdRef.current) {
          syncingRef.current = false;
          pendingTicksRef.current = [];
          const msg = e instanceof Error ? e.message : 'Unable to fetch market data.';
          const failed = applyChartFetchFailure({
            previous: barsRef.current.length > 0 ? { validated: true, bars: barsRef.current } : null,
            message: msg,
            upstreamError: null,
          });
          clearDisplayedChartData();
          setError(failed.error);
          setUpstreamError(failed.upstreamError);
          setFeedStatus('DISCONNECTED');
          setFeedStatusReason(msg);
        }
      } finally {
        if (!options?.silent && requestId === fetchRequestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [clearDisplayedChartData, handleIncomingTick, syncSeriesData]
  );

  // Initial & instrument/timeframe change fetch
  useEffect(() => {
    setInspectedBar(null);
    lastSeqRef.current = 0;
    fetchMarketData(selectedInstrumentId, timeframe, { silent: false, fit: true });
  }, [selectedInstrumentId, timeframe, fetchMarketData]);

  // Create chart instance + attach DrawingPrimitive + attach Pointer Interaction Layer
  const isChartReady = Boolean(marketData?.validated && marketData.bars.length > 0);
  useEffect(() => {
    if (!isChartReady || !chartContainerRef.current) {
      return;
    }

    const container = chartContainerRef.current;
    const isDark = theme === 'dark';

    let chart: IChartApi | null = null;
    try {
      chart = createChart(container, {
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
        localization: {
          timeFormatter: (time: number) => formatChartCrosshairNy(Number(time)),
        },
        rightPriceScale: {
          borderColor: isDark ? '#1E293B' : '#CBD5E1',
        },
        timeScale: {
          borderColor: isDark ? '#1E293B' : '#CBD5E1',
          timeVisible: true,
          secondsVisible: timeframeRef.current === 'M1',
          rightOffset: 12,
          tickMarkFormatter: (time: number) =>
            formatChartAxisTickNy(Number(time), timeframeRef.current === 'M1'),
        },
      });

      const initialPrecision = getPriceDecimalsCount(activeInstRef.current, providerTypeRef.current);
      const candleSeries = chart.addSeries(CandlestickSeries, {
        upColor: '#16A34A',
        downColor: '#DC2626',
        borderVisible: false,
        wickUpColor: '#16A34A',
        wickDownColor: '#DC2626',
        lastValueVisible: true,
        priceLineVisible: true,
        priceFormat: {
          type: 'price',
          precision: initialPrecision,
          minMove: getPriceMinMove(initialPrecision),
        },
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
    } catch (chartInitErr) {
      if (chart) {
        try {
          chart.remove();
        } catch {
          // ignore
        }
      }
      chartApiRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      markersPluginRef.current = null;
      drawingPrimitiveRef.current = null;
      setError(
        chartInitErr instanceof Error
          ? `Chart renderer failed to initialize: ${chartInitErr.message}`
          : 'Chart renderer failed to initialize.'
      );
      return;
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
          price: Number((p.price + dp).toFixed(getPriceDecimalsCount(activeInstRef.current, providerTypeRef.current))),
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
        if (chartApiRef.current && width > 0 && height > 0) {
          chartApiRef.current.applyOptions({
            width: Math.floor(width),
            height: Math.floor(height),
          });
        }
      }
    });
    resizeObserver.observe(container);

    const rafResizeId = window.requestAnimationFrame(() => {
      if (chartApiRef.current && container.clientWidth > 0 && container.clientHeight > 0) {
        chartApiRef.current.applyOptions({
          width: Math.floor(container.clientWidth),
          height: Math.floor(container.clientHeight),
        });
      }
    });

    return () => {
      window.cancelAnimationFrame(rafResizeId);
      resizeObserver.disconnect();
      container.removeEventListener('mousedown', handleMouseDown, true);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      container.removeEventListener('dblclick', handleDoubleClick, true);
      container.removeEventListener('mouseleave', handleMouseLeave);
      priceLinesRef.current = [];
      liveBidLineRef.current = null;
      liveAskLineRef.current = null;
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
      chart?.remove();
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
        tickMarkFormatter: (time: number) =>
          formatChartAxisTickNy(Number(time), timeframe === 'M1'),
      },
    });
  }, [theme, timeframe]);

  // Toggle or refresh CAB annotations cleanly without touching candle data
  useEffect(() => {
    if (!marketData?.validated) return;
    applyAnnotationsToSeries(marketData.annotations, showAnnotations);
  }, [marketData, showAnnotations, applyAnnotationsToSeries]);

  // Managed WebSocket connection lifecycle with UTC clock sync, exponential backoff, & 1s/3s/12s watchdog
  useEffect(() => {
    let unmounted = false;

    const sendSubscription = (ws: WebSocket, instId: string) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'subscribe', instrumentId: instId }));
        ws.send(JSON.stringify({ type: 'ping', clientSentAtMs: Date.now() }));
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
        const rxMs = Date.now();
        lastWsMessageAtRef.current = rxMs;
        try {
          const msg = JSON.parse(String(event.data)) as MarketWsServerMessage;
          if (msg.type === 'pong') {
            if (typeof msg.clientSentAtMs === 'number') {
              const midpointClient = (msg.clientSentAtMs + rxMs) / 2;
              serverClockOffsetMsRef.current = msg.serverTimeMs - midpointClient;
            }
          } else if (msg.type === 'tick') {
            handleIncomingTick(msg.tick, msg.ticksLast60s, msg.serverBroadcastAtMs, rxMs, {
              quoteCount60s: msg.quoteCount60s,
              tradeCount60s: msg.tradeCount60s,
              totalQuoteEvents: msg.totalQuoteEvents,
              totalTradeEvents: msg.totalTradeEvents,
              lastQuote: msg.lastQuote,
              lastTrade: msg.lastTrade,
              heartbeatAtMs: msg.heartbeatAtMs,
            });
          } else if (msg.type === 'candle:finalized') {
            if (
              msg.instrumentId === selectedInstrumentIdRef.current &&
              msg.timeframe === timeframeRef.current
            ) {
              const bars = barsRef.current;
              const match = bars.find((b) => b.time === msg.bar.time);
              if (match) {
                match.completionStatus = 'COMPLETED';
                match.elapsedFraction = 1;
              }
              setActiveCandle((prev) =>
                prev && prev.time === msg.bar.time
                  ? { ...prev, ...msg.bar, completionStatus: 'COMPLETED', elapsedFraction: 1 }
                  : prev
              );
            }
          } else if (msg.type === 'subscribed') {
            serverClockOffsetMsRef.current = msg.serverTimeMs - rxMs;
            gatewayDisconnectedRef.current = msg.status === 'DISCONNECTED';
            lastTickReceivedAtRef.current = msg.lastTickReceivedAtMs;
            lastQuoteReceiptRef.current = msg.lastQuoteReceiptMs;
            lastSourceTimestampRef.current = msg.lastSourceTimestampMs;
            heartbeatAtRef.current = msg.heartbeatAtMs;
            setLastTickReceivedAtMs(msg.lastTickReceivedAtMs);
            setLastQuoteReceiptMs(msg.lastQuoteReceiptMs);
            setLastSourceTimestampMs(msg.lastSourceTimestampMs);
            setHeartbeatAtMs(msg.heartbeatAtMs);
            setTicksLast60s(msg.ticksLast60s);
            setQuoteCount60s(msg.quoteCount60s);
            setTradeCount60s(msg.tradeCount60s);
            setTotalQuoteEvents(msg.totalQuoteEvents);
            setTotalTradeEvents(msg.totalTradeEvents);
            setLastTradeSnap(msg.lastTrade);
            if (msg.lastQuote) {
              setLiveQuote({
                bid: msg.lastQuote.bid,
                ask: msg.lastQuote.ask,
                mid: msg.lastQuote.mid,
                spreadPoints: msg.lastQuote.spreadPoints,
                sourceSymbol: msg.lastQuote.sourceSymbol,
                sourceName: msg.lastQuote.sourceName,
                hasSourceTimestamp: msg.lastQuote.hasSourceTimestamp,
                sourceTimestampMs: msg.lastQuote.sourceTimestampMs,
                serverTimeMs: msg.lastQuote.serverReceiptMs,
                eventType: msg.lastQuote.eventType,
              });
            }
            if (msg.thresholds) {
              marketMetaRef.current.freshThresholdMs = msg.thresholds.freshMs;
              marketMetaRef.current.delayedThresholdMs = msg.thresholds.delayedMs;
              marketMetaRef.current.disconnectThresholdMs = msg.thresholds.disconnectMs;
              setThresholds(msg.thresholds);
            }
            setActualSource(msg.actualSource);
            setProviderType(msg.providerType);
            setIsProxyData(msg.isProxyData);
            setProxyWarningLabel(msg.proxyWarningLabel);
            setOandaStatus(msg.oandaStatus);
            setExnessBridgeConnected(msg.exnessBridgeConnected);
            setFeedStatus(msg.status);
            setFeedStatusReason(
              msg.reason
                ? msg.reason
                : msg.status === 'FRESH'
                  ? undefined
                  : msg.lastSourceTimestampMs
                    ? `Genuine age ${Math.max(0, Math.round(msg.serverTimeMs - msg.lastSourceTimestampMs))}ms`
                    : 'Awaiting genuine source trade/price update'
            );
          } else if (msg.type === 'feed:status') {
            if (msg.oandaStatus) {
              setOandaStatus(msg.oandaStatus);
            }
            if (msg.thresholds) {
              marketMetaRef.current.freshThresholdMs = msg.thresholds.freshMs;
              marketMetaRef.current.delayedThresholdMs = msg.thresholds.delayedMs;
              marketMetaRef.current.disconnectThresholdMs = msg.thresholds.disconnectMs;
              setThresholds(msg.thresholds);
            }
            if (!msg.instrumentId || msg.instrumentId === selectedInstrumentIdRef.current) {
              gatewayDisconnectedRef.current = msg.status === 'DISCONNECTED';
              setFeedStatus(msg.status);
              setFeedStatusReason(msg.reason);
              if (typeof msg.ticksLast60s === 'number') {
                setTicksLast60s(msg.ticksLast60s);
              }
              if (typeof msg.quoteCount60s === 'number') {
                setQuoteCount60s(msg.quoteCount60s);
              }
              if (typeof msg.tradeCount60s === 'number') {
                setTradeCount60s(msg.tradeCount60s);
              }
              if (msg.lastTickReceivedAtMs !== undefined) {
                lastTickReceivedAtRef.current = msg.lastTickReceivedAtMs;
                setLastTickReceivedAtMs(msg.lastTickReceivedAtMs);
              }
              if (msg.lastQuoteReceiptMs !== undefined) {
                lastQuoteReceiptRef.current = msg.lastQuoteReceiptMs;
                setLastQuoteReceiptMs(msg.lastQuoteReceiptMs);
              }
              if (msg.lastSourceTimestampMs !== undefined) {
                lastSourceTimestampRef.current = msg.lastSourceTimestampMs;
                setLastSourceTimestampMs(msg.lastSourceTimestampMs);
              }
              if (msg.heartbeatAtMs !== undefined) {
                heartbeatAtRef.current = msg.heartbeatAtMs;
                setHeartbeatAtMs(msg.heartbeatAtMs);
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

    let pingCounter = 0;
    const watchdog = window.setInterval(() => {
      if (unmounted) return;
      const tClientNow = Date.now();
      const tSyncedNow = tClientNow + serverClockOffsetMsRef.current;
      setNowMs(tSyncedNow);

      pingCounter += 1;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && pingCounter % 10 === 0) {
        try {
          ws.send(JSON.stringify({ type: 'ping', clientSentAtMs: tClientNow }));
        } catch {
          // Close handler will reconnect
        }
      }

      if (ws && ws.readyState === WebSocket.OPEN) {
        // Detect silently stalled browser-to-backend WS and force reconnect with backoff
        if (
          tClientNow - lastWsMessageAtRef.current >
          Math.max(10000, marketMetaRef.current.disconnectThresholdMs)
        ) {
          setFeedStatus('RECONNECTING');
          setFeedStatusReason('WebSocket silent timeout; forcing reconnect');
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        const oStat = oandaStatusRef.current;
        if (gatewayDisconnectedRef.current || !marketMetaRef.current.validated) {
          setFeedStatus('DISCONNECTED');
          return;
        }
        if (providerTypeRef.current === 'OANDA_V20' && oStat) {
          if (oStat.connectionState === 'RECONNECTING' || oStat.connectionState === 'AUTHENTICATING') {
            setFeedStatus('RECONNECTING');
            setFeedStatusReason(oStat.errorMessage || 'Reconnecting OANDA v20 stream...');
            return;
          }
          if (!oStat.authenticated || !oStat.streamConnected) {
            setFeedStatus('DISCONNECTED');
            setFeedStatusReason(oStat.errorMessage || `OANDA ${oStat.connectionState}`);
            return;
          }
        }

        const hbTs = heartbeatAtRef.current;
        if (hbTs !== null && tSyncedNow - hbTs > marketMetaRef.current.disconnectThresholdMs) {
          setFeedStatus('DISCONNECTED');
          setFeedStatusReason(
            `Heartbeat silent for ${Math.round((tSyncedNow - hbTs) / 1000)}s (> ${Math.round(marketMetaRef.current.disconnectThresholdMs / 1000)}s)`
          );
          return;
        }

        const genuineTs = lastSourceTimestampRef.current;
        const quoteTs = lastQuoteReceiptRef.current;
        if (genuineTs === null && quoteTs === null) {
          setFeedStatus('DELAYED');
          setFeedStatusReason('Awaiting first market event');
          return;
        }

        const genuineAgeMs = genuineTs !== null ? Math.max(0, tSyncedNow - genuineTs) : null;
        const quoteAgeMs = quoteTs !== null ? Math.max(0, tSyncedNow - quoteTs) : null;

        if (
          providerTypeRef.current !== 'OANDA_V20' &&
          quoteAgeMs !== null &&
          quoteAgeMs > marketMetaRef.current.disconnectThresholdMs &&
          (genuineAgeMs === null || genuineAgeMs > marketMetaRef.current.disconnectThresholdMs)
        ) {
          setFeedStatus('DISCONNECTED');
          setFeedStatusReason(
            `No market update for ${Math.round(quoteAgeMs / 1000)}s (> ${Math.round(marketMetaRef.current.disconnectThresholdMs / 1000)}s timeout)`
          );
        } else if (genuineAgeMs === null) {
          setFeedStatus('DELAYED');
          setFeedStatusReason('Quote-only updates received; awaiting timestamped trade event');
        } else if (genuineAgeMs > marketMetaRef.current.delayedThresholdMs) {
          setFeedStatus('STALE');
          setFeedStatusReason(
            `Genuine event age ${(genuineAgeMs / 1000).toFixed(1)}s (> ${marketMetaRef.current.delayedThresholdMs / 1000}s threshold)`
          );
        } else if (genuineAgeMs > marketMetaRef.current.freshThresholdMs) {
          setFeedStatus('DELAYED');
          setFeedStatusReason(
            `Genuine event age ${Math.round(genuineAgeMs)}ms (> ${marketMetaRef.current.freshThresholdMs}ms fresh threshold)`
          );
        } else {
          setFeedStatus('FRESH');
          setFeedStatusReason(`Genuine age ${Math.round(genuineAgeMs)}ms`);
        }
      } else if (!reconnectTimerRef.current) {
        setFeedStatus('DISCONNECTED');
      }
    }, 500);

    return () => {
      unmounted = true;
      window.clearInterval(watchdog);
      if (uiFlushTimerRef.current !== null) {
        window.clearTimeout(uiFlushTimerRef.current);
        uiFlushTimerRef.current = null;
      }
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

  // Resubscribe cleanly and reset prior instrument lines/buffers whenever user switches instrument
  useEffect(() => {
    uiPendingRef.current = {};
    uiTickBufferRef.current = [];
    if (uiFlushTimerRef.current !== null) {
      window.clearTimeout(uiFlushTimerRef.current);
      uiFlushTimerRef.current = null;
    }
    removeLiveQuoteLines();
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'subscribe', instrumentId: selectedInstrumentId }));
    }
  }, [removeLiveQuoteLines, selectedInstrumentId]);

  const handleReconnectOanda = async () => {
    setReconnectingOandaBusy(true);
    try {
      const res = await fetch('/api/market-data/oanda/reconnect', { method: 'POST' });
      const json = (await res.json()) as { oandaStatus?: OandaStatusSummary };
      if (json.oandaStatus) {
        setOandaStatus(json.oandaStatus);
      }
      await fetchMarketData(selectedInstrumentId, timeframe, { silent: true, fit: false });
    } finally {
      setReconnectingOandaBusy(false);
    }
  };

  const handleReconcileCandle = async () => {
    setReconcilingBusy(true);
    try {
      const res = await fetch('/api/market-data/reconcile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instrumentId: selectedInstrumentId, timeframe }),
      });
      const json = (await res.json()) as { reconciliation?: CandleReconciliationResult; error?: string };
      if (res.ok && json.reconciliation) {
        setReconciliation(json.reconciliation);
      } else if (json.error) {
        setError(json.error);
      }
    } finally {
      setReconcilingBusy(false);
    }
  };

  const handleSaveThresholds = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingThresholds(true);
    setError(null);
    try {
      const res = await fetch('/api/market-data/thresholds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          freshMs: Number(editFreshMs),
          delayedMs: Number(editDelayedMs),
          disconnectMs: Number(editDisconnectMs),
        }),
      });
      const json = (await res.json()) as { thresholds?: FeedThresholds; error?: string };
      if (!res.ok || !json.thresholds) {
        setError(json.error || 'Failed to update freshness thresholds.');
      } else {
        setThresholds(json.thresholds);
        marketMetaRef.current.freshThresholdMs = json.thresholds.freshMs;
        marketMetaRef.current.delayedThresholdMs = json.thresholds.delayedMs;
        marketMetaRef.current.disconnectThresholdMs = json.thresholds.disconnectMs;
      }
    } finally {
      setSavingThresholds(false);
    }
  };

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
    feedStatus === 'FRESH'
      ? 'text-emerald-600 dark:text-emerald-400'
      : feedStatus === 'DELAYED' || feedStatus === 'RECONNECTING'
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-red-600 dark:text-red-400';

  const measuredDataAgeMs =
    lastSourceTimestampMs !== null ? Math.max(0, Math.round(nowMs - lastSourceTimestampMs)) : null;

  const heartbeatAgeMs =
    heartbeatAtMs !== null ? Math.max(0, Math.round(nowMs - heartbeatAtMs)) : null;

  const nyZone = getNewYorkZoneInfo(nowMs);
  const bridgeActive = Boolean(exnessBridgeConnected && account.exnessBridgeConnected);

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
          ? 'fixed inset-0 z-50 flex flex-col gap-2.5 p-3 bg-slate-50 dark:bg-[#0B0F17] overflow-hidden'
          : 'space-y-4'
      }
    >
      {/* Emergency Stop Lock Banner inside Full Screen so safety lock state stays unmistakable */}
      {isFullscreen && autopilot.emergencyStopLocked && (
        <div className="px-4 py-2 rounded-md bg-red-600 text-white text-xs font-medium flex items-center justify-between gap-4 shrink-0">
          <span>
            EMERGENCY STOP LOCK ACTIVE — All new demo entries are blocked. Existing position protection remains monitored.
          </span>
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
            onClick={() => setFeedRowsVisible((v) => !v)}
            title={feedRowsVisible ? 'Hide market feed status rows' : 'Show market feed status rows'}
            aria-label={feedRowsVisible ? 'Hide Feed Rows' : 'Show Feed Rows'}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-medium transition-colors whitespace-nowrap ${
              feedRowsVisible
                ? 'border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800/80 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700'
                : 'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400'
            }`}
          >
            {feedRowsVisible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            <span>{feedRowsVisible ? 'Hide Feed Rows' : 'Show Feed Rows'}</span>
          </button>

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

          {isFullscreen && (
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
          )}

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
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-xs font-semibold transition-colors whitespace-nowrap ${
              isFullscreen
                ? 'border-transparent'
                : 'border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-slate-800/80 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700'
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

      {/* 9 Fixed, Clearly Separated Rows for Market Status & Telemetry Header */}
      {feedRowsVisible && (
        <div className="p-3.5 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-2 text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300 shrink-0 [overflow-wrap:anywhere]">
        {/* Row 1 — Instrument */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-2 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 1 · Instrument</span>
            <span className="font-semibold text-slate-900 dark:text-white truncate">
              {activeInst?.requestedLabel} ({activeInst?.brokerSymbol}) | {timeframe}
            </span>
          </div>
          <span className="text-[11px] text-slate-500 font-sans shrink-0">
            {activeInst?.assetClass ?? 'Forex'}
          </span>
        </div>

        {/* Row 2 — Data source */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-2 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 2 · Source</span>
            {isProxyData ? (
              <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-amber-800 dark:text-amber-300 font-semibold text-[11px]">
                {proxyWarningLabel ?? 'PROXY DATA — NOT BROKER DATA'}
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-800 dark:text-emerald-300 font-semibold text-[11px]">
                {actualSource}
              </span>
            )}
          </div>
          <span className="text-[11px] text-slate-500 font-sans truncate">
            Provider: {providerType}
          </span>
        </div>

        {/* Row 3 — Prices */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-3 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 3 · Prices</span>
            {liveQuote?.bid !== null && liveQuote?.ask !== null && liveQuote ? (
              <div className="flex flex-wrap items-center gap-3 truncate">
                <span>
                  Bid:{' '}
                  <strong className="text-red-600 dark:text-red-400 font-bold">
                    {formatPriceDecimals(activeInst, liveQuote.bid, providerType)}
                  </strong>
                </span>
                <span aria-hidden="true">|</span>
                <span>
                  Ask:{' '}
                  <strong className="text-emerald-600 dark:text-emerald-400 font-bold">
                    {formatPriceDecimals(activeInst, liveQuote.ask, providerType)}
                  </strong>
                </span>
                <span aria-hidden="true">|</span>
                <span>
                  Mid:{' '}
                  <strong className="text-slate-900 dark:text-slate-100 font-bold">
                    {liveQuote.mid !== null ? formatPriceDecimals(activeInst, liveQuote.mid, providerType) : '--'}
                  </strong>
                </span>
                <span aria-hidden="true">|</span>
                <span>Spread: {liveQuote.spreadPoints ?? 0} pts</span>
              </div>
            ) : (
              <span className="text-amber-600 dark:text-amber-400">
                Bid | Ask awaiting first live quote
              </span>
            )}
          </div>
        </div>

        {/* Row 4 — Time */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-3 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 4 · Time</span>
            <span>
              New York ({nyZone.abbr} {nyZone.offsetLabel}):{' '}
              <strong className="text-slate-900 dark:text-white">{formatNyHms(nowMs)}</strong>
            </span>
            <span aria-hidden="true">|</span>
            <span>
              UTC: <strong className="text-slate-900 dark:text-white">{formatUtcHms(nowMs)}</strong>
            </span>
          </div>
        </div>

        {/* Row 5 — Broker and environment */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-3 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 5 · Broker</span>
            <span
              className={`font-semibold ${
                bridgeActive
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-red-600 dark:text-red-400'
              }`}
            >
              {bridgeActive ? 'Exness Bridge: CONNECTED' : 'Exness Bridge: DISCONNECTED'}
            </span>
            <span aria-hidden="true">|</span>
            <span>
              Environment: <strong className="text-slate-900 dark:text-white">{account.environment}</strong>
            </span>
          </div>
        </div>

        {/* Row 6 — Feed health */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-3 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 6 · Health</span>
            <span className={`font-bold ${statusColorClass}`}>
              {isProxyData ? 'PROXY FEED' : 'FEED'}: {formatFeedStatusLabel(feedStatus)}
            </span>
            <span aria-hidden="true">|</span>
            <span>
              Genuine event age:{' '}
              <strong className="text-slate-900 dark:text-white">
                {measuredDataAgeMs !== null
                  ? `${(measuredDataAgeMs / 1000).toFixed(1)}s`
                  : marketData?.telemetry?.lastGenuineSourceEventAgeMs != null
                    ? `${(marketData.telemetry.lastGenuineSourceEventAgeMs / 1000).toFixed(1)}s`
                    : `${account.dataFreshnessSec}.0s`}
              </strong>
            </span>
            <span aria-hidden="true">|</span>
            <span>
              Threshold:{' '}
              <strong className="text-slate-900 dark:text-white">
                {(thresholds.freshMs / 1000).toFixed(1)}s
              </strong>
            </span>
          </div>
        </div>

        {/* Row 7 — Active candle */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-3 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 7 · Candle</span>
            {activeCandle ? (
              <span className="truncate">
                Active {timeframe}: {formatNyBarTime(activeCandle.time)} | {formatUtcBarTime(activeCandle.time)} |{' '}
                <strong
                  className={
                    activeCandle.completionStatus === 'COMPLETED' || !isActiveCandleBucketCurrent
                      ? 'text-slate-700 dark:text-slate-300'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }
                >
                  {activeCandle.completionStatus === 'COMPLETED' || !isActiveCandleBucketCurrent
                    ? 'COMPLETED'
                    : `FORMING (${Math.round((activeCandle.elapsedFraction ?? 1) * 100)}%)`}
                </strong>
              </span>
            ) : (
              <span>Awaiting active candle...</span>
            )}
          </div>
        </div>

        {/* Row 8 — Candle data */}
        <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
          <div className="flex items-center gap-3 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 8 · OHLC</span>
            {activeCandle ? (
              <div className="flex flex-wrap items-center gap-3 truncate">
                <span>Open: {formatPriceDecimals(activeInst, activeCandle.open, providerType)}</span>
                <span aria-hidden="true">|</span>
                <span>High: {formatPriceDecimals(activeInst, activeCandle.high, providerType)}</span>
                <span aria-hidden="true">|</span>
                <span>Low: {formatPriceDecimals(activeInst, activeCandle.low, providerType)}</span>
                <span aria-hidden="true">|</span>
                <span>
                  Close: <strong className="text-slate-900 dark:text-white">{formatPriceDecimals(activeInst, activeCandle.close, providerType)}</strong>
                </span>
              </div>
            ) : (
              <span>--</span>
            )}
          </div>
        </div>

        {/* Row 9 — Volume */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-3 truncate">
            <span className="text-xs text-slate-500 font-sans uppercase font-medium">Row 9 · Volume</span>
            <span>
              Volume:{' '}
              <strong className="text-slate-900 dark:text-white">
                {marketData?.telemetry?.volumeAvailable
                  ? `${activeCandle?.volume ?? 0} (${marketData?.volumeSource ?? activeInst?.volumeBasis})`
                  : 'UNAVAILABLE'}
              </strong>
            </span>
            <span aria-hidden="true">|</span>
            <span>
              Relative Volume:{' '}
              <strong className="text-amber-600 dark:text-amber-400">
                {activeCandle?.relativeVolume !== undefined ? `${activeCandle.relativeVolume}x` : '1.0x'}
              </strong>
            </span>
          </div>
          <div className="text-[11px] text-slate-500 font-sans shrink-0 hidden sm:block">
            60s Quotes: {quoteCount60s} | Trades: {tradeCount60s}
          </div>
        </div>
      </div>
      )}

      {error && marketData && marketData.bars.length > 0 && (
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
                        Active {timeframe}: {formatNyBarTime(activeCandle.time)} ({formatUtcBarTime(activeCandle.time)})
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                          activeCandle.completionStatus === 'COMPLETED' || !isActiveCandleBucketCurrent
                            ? 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                            : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {activeCandle.completionStatus === 'COMPLETED' || !isActiveCandleBucketCurrent
                          ? 'COMPLETED'
                          : `FORMING (${Math.round((activeCandle.elapsedFraction ?? 1) * 100)}%)`}
                      </span>
                      <span>O {formatPriceDecimals(activeInst, activeCandle.open, providerType)}</span>
                      <span>H {formatPriceDecimals(activeInst, activeCandle.high, providerType)}</span>
                      <span>L {formatPriceDecimals(activeInst, activeCandle.low, providerType)}</span>
                      <span>
                        C{' '}
                        <strong className="text-slate-900 dark:text-white">
                          {formatPriceDecimals(activeInst, activeCandle.close, providerType)}
                        </strong>
                      </span>
                      <span>
                        Vol {activeCandle.volumeAvailable === false ? 'N/A' : activeCandle.volume}
                      </span>
                      {activeCandle.relativeVolume !== undefined && (
                        <span className="text-amber-600 dark:text-amber-400">
                          RelVol {activeCandle.relativeVolume}x
                        </span>
                      )}
                    </div>
                  ) : (
                    <span className="text-slate-500">Awaiting active candle...</span>
                  )}

                  <div className="flex items-center gap-2 text-[11px]">
                    <span
                      title={feedStatusReason}
                      className={`px-1.5 py-0.5 rounded font-semibold ${
                        feedStatus === 'FRESH'
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30'
                          : feedStatus === 'DISCONNECTED'
                            ? 'bg-red-500/15 text-red-600 dark:text-red-400 border border-red-500/30'
                            : feedStatus === 'STALE'
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30'
                              : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {formatFeedStatusLabel(feedStatus)}
                    </span>
                    {marketData && marketData.dataGaps > 0 && (
                      <span className="text-amber-600 dark:text-amber-400 font-semibold">
                        {marketData.dataGaps} Missing Intervals
                      </span>
                    )}
                    <span
                      className={`font-semibold ${
                        isActiveCandleBucketCurrent
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400'
                      }`}
                    >
                      {isActiveCandleBucketCurrent
                        ? `UTC Bucket Aligned (${formatNyHms(expectedBucketSec * 1000).slice(0, 5)} NY / ${formatUtcHms(expectedBucketSec * 1000).slice(0, 5)} UTC)`
                        : `Awaiting ${formatNyHms(expectedBucketSec * 1000).slice(0, 5)} NY (${formatUtcHms(expectedBucketSec * 1000).slice(0, 5)} UTC)`}
                    </span>
                  </div>
                </div>

                {inspectedBar && (
                  <div className="pt-1 border-t border-slate-100 dark:border-slate-800/70 flex flex-wrap items-center gap-3 text-[11px] text-amber-700 dark:text-amber-300">
                    <span className="font-semibold">
                      Inspecting Bar: {formatNyBarTime(inspectedBar.time)} ({formatUtcBarTime(inspectedBar.time)})
                    </span>
                    <span>O {formatPriceDecimals(activeInst, inspectedBar.open, providerType)}</span>
                    <span>H {formatPriceDecimals(activeInst, inspectedBar.high, providerType)}</span>
                    <span>L {formatPriceDecimals(activeInst, inspectedBar.low, providerType)}</span>
                    <span>C {formatPriceDecimals(activeInst, inspectedBar.close, providerType)}</span>
                    <span>Vol {inspectedBar.volume}</span>
                    {inspectedBar.relativeVolume !== undefined && (
                      <span>RelVol {inspectedBar.relativeVolume}x</span>
                    )}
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
                  isFullscreen ? 'flex-1 min-h-0' : 'h-[540px]'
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
                  className={`relative flex-1 min-w-0 h-full min-h-0 overflow-hidden ${
                    activeTool !== 'select' && isChartReady ? 'cursor-crosshair' : 'cursor-default'
                  }`}
                >
                  {loading && !marketData && (
                    <div className="absolute inset-0 flex items-center justify-center text-xs font-mono text-slate-500">
                      Loading OHLCV & Volume Series...
                    </div>
                  )}
                  {(() => {
                    const unavailableView = deriveFeedUnavailableView({
                      loading,
                      validated: marketData ? marketData.validated : null,
                      barCount: marketData?.bars.length ?? 0,
                      error,
                      upstreamError:
                        upstreamError ?? marketData?.telemetry?.lastUpstreamError ?? null,
                      instrumentLabel: activeInst?.requestedLabel ?? selectedInstrumentId,
                    });
                    if (!unavailableView.visible) return null;
                    const isRestricted = unavailableView.severity === 'restricted';
                    return (
                      <div
                        data-testid="chart-feed-unavailable"
                        className="absolute inset-0 overflow-y-auto flex items-center justify-center p-6 bg-slate-50/90 dark:bg-[#0B101B]/95"
                      >
                        <div className="my-auto max-w-lg w-full rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-[#111827] p-6 text-center space-y-4 shadow-sm">
                          <div
                            className={`mx-auto w-11 h-11 rounded-full flex items-center justify-center ${
                              isRestricted
                                ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                                : 'bg-red-500/15 text-red-600 dark:text-red-400'
                            }`}
                          >
                            {isRestricted ? (
                              <ShieldAlert className="w-5 h-5" />
                            ) : (
                              <AlertTriangle className="w-5 h-5" />
                            )}
                          </div>
                          <div className="space-y-1.5">
                            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                              {unavailableView.title}
                            </h3>
                            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                              {unavailableView.summary}
                            </p>
                          </div>
                          <div className="rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 px-3.5 py-2.5 text-left text-[11px] font-mono text-slate-600 dark:text-slate-300 space-y-1">
                            {unavailableView.providerLabel && (
                              <div>Provider: {unavailableView.providerLabel}</div>
                            )}
                            {unavailableView.symbol && (
                              <div>Symbol: {unavailableView.symbol}</div>
                            )}
                            {unavailableView.httpStatus !== null && (
                              <div>HTTP Status: {unavailableView.httpStatus}</div>
                            )}
                            {unavailableView.circuitOpen && unavailableView.retryAtIso && (
                              <div>Cooldown Active Until: {unavailableView.retryAtIso}</div>
                            )}
                            <div className="pt-1 text-slate-700 dark:text-slate-200 font-sans">
                              {unavailableView.remediation}
                            </div>
                          </div>
                          <div className="flex items-center justify-center gap-2 pt-1">
                            <button
                              type="button"
                              disabled={loading}
                              onClick={() =>
                                fetchMarketData(selectedInstrumentId, timeframe, {
                                  silent: false,
                                  fit: true,
                                })
                              }
                              className="px-3.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-1.5"
                            >
                              <RotateCcw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                              {loading ? 'Retrying...' : 'Retry Feed'}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                  <div
                    ref={chartContainerRef}
                    className={`absolute inset-0 ${isChartReady ? 'block' : 'hidden'}`}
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

          {/* Latency Pipeline, OANDA Connection & Genuine Incremental Tick Stream (hidden in Full Screen) */}
          {!isFullscreen && (
            <div className="p-4 rounded-lg bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                    Feed Latency Telemetry & Incremental Price Stream ({tickStream.length} Events)
                  </h3>
                  <p className="text-xs font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                    Chart Reference ({providerType === 'OANDA_V20' ? 'OANDA v20 Midpoint · <=4 updates/s' : 'Public Exchange Proxy'}) vs Exness Demo Execution (Isolated)
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                  <button
                    type="button"
                    onClick={handleReconnectOanda}
                    disabled={reconnectingOandaBusy}
                    className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    {reconnectingOandaBusy ? 'Checking OANDA...' : 'Verify / Reconnect OANDA'}
                  </button>
                  <button
                    type="button"
                    onClick={handleReconcileCandle}
                    disabled={reconcilingBusy || providerType !== 'OANDA_V20'}
                    className="px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                  >
                    {reconcilingBusy ? 'Reconciling...' : `Reconcile ${timeframe} w/ OANDA`}
                  </button>
                </div>
              </div>

              {/* Measured Multi-Hop Latency Strip & Threshold Controls */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 p-2.5 rounded-md bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-[11px] font-mono tabular-nums">
                <div>
                  <div className="text-slate-500">Source → Server</div>
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    {latencyMetrics.providerToBackendMs !== null
                      ? `${latencyMetrics.providerToBackendMs} ms`
                      : 'N/A (No Src TS)'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Server Processing</div>
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    {latencyMetrics.backendProcessingMs !== null
                      ? `${latencyMetrics.backendProcessingMs} ms`
                      : '--'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Server → Browser</div>
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    {latencyMetrics.wsDeliveryMs !== null
                      ? `${latencyMetrics.wsDeliveryMs} ms`
                      : '--'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Total Displayed</div>
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    {latencyMetrics.totalDisplayedMs !== null
                      ? `${latencyMetrics.totalDisplayedMs} ms`
                      : '--'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Genuine Event Age</div>
                  <div className={`font-semibold ${statusColorClass}`}>
                    {measuredDataAgeMs !== null ? `${measuredDataAgeMs} ms (${feedStatus})` : `Awaiting (${feedStatus})`}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Heartbeat Age</div>
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    {heartbeatAgeMs !== null
                      ? `${heartbeatAgeMs} ms (${formatNyHms(heartbeatAtMs)} NY)`
                      : oandaStatus?.configured
                        ? 'Pending'
                        : 'WS Ping'}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Quote / Candle Δ</div>
                  <div
                    className={`font-semibold ${
                      quoteMidDelta !== null &&
                      quoteMidDelta <= (activeInst?.tickSize ?? 0.01) * 5
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {quoteMidDelta !== null
                      ? `Δ ${formatPriceDecimals(activeInst, quoteMidDelta)}`
                      : 'Waiting'}
                  </div>
                </div>
              </div>

              {/* Configurable Feed Freshness Thresholds */}
              <form
                onSubmit={handleSaveThresholds}
                className="px-3 py-2 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-slate-700 dark:text-slate-300">
                    Feed Freshness Thresholds (60s Events: {ticksLast60s}):
                  </span>
                  <label className="inline-flex items-center gap-1">
                    <span className="text-slate-500">Fresh &le;</span>
                    <input
                      type="number"
                      min="200"
                      step="100"
                      value={editFreshMs}
                      onChange={(e) => setEditFreshMs(e.target.value)}
                      className="w-20 px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                    />
                    <span className="text-slate-500">ms</span>
                  </label>
                  <label className="inline-flex items-center gap-1">
                    <span className="text-slate-500">Stale &gt;</span>
                    <input
                      type="number"
                      min="500"
                      step="100"
                      value={editDelayedMs}
                      onChange={(e) => setEditDelayedMs(e.target.value)}
                      className="w-20 px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                    />
                    <span className="text-slate-500">ms</span>
                  </label>
                  <label className="inline-flex items-center gap-1">
                    <span className="text-slate-500">Disconnect &gt;</span>
                    <input
                      type="number"
                      min="2000"
                      step="500"
                      value={editDisconnectMs}
                      onChange={(e) => setEditDisconnectMs(e.target.value)}
                      className="w-20 px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                    />
                    <span className="text-slate-500">ms</span>
                  </label>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-slate-500">
                    Active: {thresholds.freshMs}/{thresholds.delayedMs}/{thresholds.disconnectMs}ms
                  </span>
                  <button
                    type="submit"
                    disabled={savingThresholds}
                    className="px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    {savingThresholds ? 'Saving...' : 'Apply'}
                  </button>
                </div>
              </form>

              {oandaStatus && !oandaStatus.streamConnected && (
                <div className="px-3 py-2 rounded border border-amber-300/70 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/20 text-xs font-mono text-amber-800 dark:text-amber-300">
                  OANDA Status ({oandaStatus.connectionState}):{' '}
                  {oandaStatus.errorMessage ||
                    'Configure backend Secrets OANDA_API_TOKEN, OANDA_ACCOUNT_ID, and OANDA_ENVIRONMENT to enable official OANDA v20 streaming.'}
                </div>
              )}

              {reconciliation && (
                <div className="px-3 py-2 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/40 text-xs font-mono text-slate-700 dark:text-slate-300">
                  M1 Reconciliation ({reconciliation.source} @ {formatNyBarTime(reconciliation.candleTimeSec)} / {formatUtcBarTime(reconciliation.candleTimeSec)}):{' '}
                  <strong
                    className={
                      reconciliation.matched
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }
                  >
                    {reconciliation.matched ? 'MATCHED' : 'VARIANCE'}
                  </strong>{' '}
                  — {reconciliation.note}
                </div>
              )}

              {tickStream.length === 0 ? (
                <div className="py-6 text-center text-xs font-mono text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-800 rounded-md">
                  No genuine upstream price updates received yet for {activeInst?.requestedLabel}. Zero fabricated rows displayed.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-60 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-md">
                  <table className="w-full text-left border-collapse text-xs font-mono tabular-nums">
                    <thead className="sticky top-0 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="py-2 px-3 font-medium">Seq</th>
                        <th className="py-2 px-3 font-medium">Event</th>
                        <th className="py-2 px-3 font-medium">Feed Symbol</th>
                        <th className="py-2 px-3 font-medium">Source NY / UTC</th>
                        <th className="py-2 px-3 font-medium">Server Rx NY / UTC</th>
                        <th className="py-2 px-3 font-medium text-right">Src→Srv</th>
                        <th className="py-2 px-3 font-medium text-right">Bid</th>
                        <th className="py-2 px-3 font-medium text-right">Ask</th>
                        <th className="py-2 px-3 font-medium text-right">Mid / Px</th>
                        <th className="py-2 px-3 font-medium text-right">Tick/Qty</th>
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
                                t.eventType === 'OANDA_PRICE'
                                  ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                  : t.eventType === 'TRADE'
                                    ? 'text-amber-600 dark:text-amber-400 font-semibold'
                                    : t.eventType === 'EXNESS_BRIDGE'
                                      ? 'text-blue-600 dark:text-blue-400 font-semibold'
                                      : 'text-slate-600 dark:text-slate-300'
                              }
                            >
                              {t.eventType}
                            </span>
                          </td>
                          <td className="py-1.5 px-3">{t.sourceSymbol}</td>
                          <td className="py-1.5 px-3">
                            {t.hasSourceTimestamp && t.sourceTimestampMs !== null
                              ? `${formatNyHmsMs(t.sourceTimestampMs)} ET (${formatUtcHmsMs(t.sourceTimestampMs)}Z)`
                              : 'No Src TS'}
                          </td>
                          <td className="py-1.5 px-3">
                            {formatNyHmsMs(t.serverTimeMs)} ET ({formatUtcHmsMs(t.serverTimeMs)}Z)
                          </td>
                          <td className="py-1.5 px-3 text-right">
                            {t.providerToBackendDelayMs !== null ? `${t.providerToBackendDelayMs}ms` : '--'}
                          </td>
                          <td className="py-1.5 px-3 text-right text-red-600 dark:text-red-400">
                            {formatPriceDecimals(activeInst, t.bid, t.providerType)}
                          </td>
                          <td className="py-1.5 px-3 text-right text-emerald-600 dark:text-emerald-400">
                            {formatPriceDecimals(activeInst, t.ask, t.providerType)}
                          </td>
                          <td className="py-1.5 px-3 text-right font-semibold text-slate-900 dark:text-white">
                            {formatPriceDecimals(activeInst, t.mid, t.providerType)}
                          </td>
                          <td className="py-1.5 px-3 text-right">
                            {t.eventType === 'OANDA_PRICE'
                              ? '1 (Broker Tick)'
                              : t.eventType === 'BOOK_TICKER'
                                ? '0 (Quote Only)'
                                : `${t.tradeQty} (Trade)`}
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
