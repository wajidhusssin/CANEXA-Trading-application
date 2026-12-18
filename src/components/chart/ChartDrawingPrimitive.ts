import type {
  IChartApiBase,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';
import type { CanvasRenderingTarget2D } from 'fancy-canvas';
import type { CandleBar } from '../../types/cabnexa';
import type { ChartDrawing, DrawingPoint, LineStyleType, MagnetMode } from '../../types/drawings';

export interface DrawingRenderState {
  drawings: ChartDrawing[];
  draftDrawing: ChartDrawing | null;
  selectedId: string | null;
  hideAll: boolean;
  bars: CandleBar[];
  timeframeSec: number;
  priceDecimals: number;
  theme: 'dark' | 'light';
  magnetSnapPoint: { x: number; y: number; label: string } | null;
}

interface XY {
  x: number;
  y: number;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return `rgba(59, 130, 246, ${alpha})`;
}

function applyStrokeStyle(
  ctx: CanvasRenderingContext2D,
  color: string,
  lineWidth: number,
  lineStyle: LineStyleType
) {
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  if (lineStyle === 'dashed') {
    ctx.setLineDash([6, 4]);
  } else if (lineStyle === 'dotted') {
    ctx.setLineDash([2, 3]);
  } else {
    ctx.setLineDash([]);
  }
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function distToRay(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, t);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function distToLine(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len === 0) return Math.hypot(px - x1, py - y1);
  return Math.abs(dy * px - dx * py + x2 * y1 - y2 * x1) / len;
}

function clipRayToBounds(x1: number, y1: number, x2: number, y2: number, w: number, h: number): [XY, XY] {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 0.001) return [{ x: x1, y: y1 }, { x: x1, y: y1 }];
  const maxSpan = Math.max(w, h) * 3 + 2000;
  const ux = dx / len;
  const uy = dy / len;
  return [{ x: x1, y: y1 }, { x: x1 + ux * maxSpan, y: y1 + uy * maxSpan }];
}

function clipExtendedLineToBounds(x1: number, y1: number, x2: number, y2: number, w: number, h: number): [XY, XY] {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 0.001) return [{ x: x1, y: y1 }, { x: x1, y: y1 }];
  const maxSpan = Math.max(w, h) * 3 + 2000;
  const ux = dx / len;
  const uy = dy / len;
  return [
    { x: x1 - ux * maxSpan, y: y1 - uy * maxSpan },
    { x: x1 + ux * maxSpan, y: y1 + uy * maxSpan },
  ];
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  bgColor: string,
  textColor = '#FFFFFF'
) {
  ctx.save();
  ctx.font = '500 10px "IBM Plex Mono", monospace';
  const metrics = ctx.measureText(text);
  const padX = 5;
  const w = metrics.width + padX * 2;
  const h = 16;
  ctx.fillStyle = bgColor;
  ctx.beginPath();
  ctx.roundRect(x, y - h / 2, w, h, 3);
  ctx.fill();
  ctx.fillStyle = textColor;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(text, x + padX, y + 0.5);
  ctx.restore();
}

function formatDurationSeconds(sec: number): string {
  const abs = Math.abs(Math.round(sec));
  const days = Math.floor(abs / 86400);
  const hrs = Math.floor((abs % 86400) / 3600);
  const mins = Math.floor((abs % 3600) / 60);
  if (days > 0) return `${days}d ${hrs}h`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

export class ChartDrawingPrimitive implements ISeriesPrimitive<Time> {
  private _chart: IChartApiBase<Time> | null = null;
  private _series: ISeriesApi<SeriesType, Time> | null = null;
  private _requestUpdate: (() => void) | null = null;
  private _state: DrawingRenderState;
  private _paneViews: ChartDrawingPaneView[];

  constructor(initialState: DrawingRenderState) {
    this._state = initialState;
    this._paneViews = [new ChartDrawingPaneView(this)];
  }

  public attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this._chart = param.chart;
    this._series = param.series;
    this._requestUpdate = param.requestUpdate;
    this._requestUpdate();
  }

  public detached(): void {
    this._chart = null;
    this._series = null;
    this._requestUpdate = null;
  }

  public updateState(next: Partial<DrawingRenderState>): void {
    this._state = { ...this._state, ...next };
    this._requestUpdate?.();
  }

  public getState(): DrawingRenderState {
    return this._state;
  }

  public paneViews(): readonly IPrimitivePaneView[] {
    return this._paneViews;
  }

  /**
   * Maps a (time, price) point to canvas CSS-pixel coordinates, extrapolating smoothly
   * into future right whitespace or pre-history space via logical bar spacing.
   */
  public pointToXY(pt: DrawingPoint): XY | null {
    if (!this._chart || !this._series) return null;
    const y = this._series.priceToCoordinate(pt.price);
    if (y === null) return null;

    const ts = this._chart.timeScale();
    const bars = this._state.bars;
    const tfSec = Math.max(1, this._state.timeframeSec);

    if (bars.length > 0) {
      let logical: number;
      const firstTime = bars[0].time;
      const lastTime = bars[bars.length - 1].time;

      if (pt.time <= firstTime) {
        logical = (pt.time - firstTime) / tfSec;
      } else if (pt.time >= lastTime) {
        logical = (bars.length - 1) + (pt.time - lastTime) / tfSec;
      } else {
        // Binary search surrounding bar indices
        let lo = 0;
        let hi = bars.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (bars[mid].time === pt.time) {
            lo = mid;
            break;
          }
          if (bars[mid].time < pt.time) lo = mid + 1;
          else hi = mid - 1;
        }
        const idx = Math.min(bars.length - 1, Math.max(0, lo));
        if (bars[idx].time === pt.time) {
          logical = idx;
        } else {
          const prevIdx = Math.max(0, idx - 1);
          const span = Math.max(1, bars[idx].time - bars[prevIdx].time);
          logical = prevIdx + (pt.time - bars[prevIdx].time) / span;
        }
      }

      const x = ts.logicalToCoordinate(logical as Logical);
      if (x !== null) {
        return { x, y };
      }

      // Linear fallback if logical is far off-screen
      const xFirst = ts.logicalToCoordinate(0 as Logical);
      const xLast = ts.logicalToCoordinate((bars.length - 1) as Logical);
      if (xFirst !== null && xLast !== null && bars.length > 1) {
        const pxPerBar = (xLast - xFirst) / (bars.length - 1);
        return { x: xFirst + logical * pxPerBar, y };
      }
    }

    const directX = ts.timeToCoordinate(pt.time as Time);
    if (directX !== null) return { x: directX, y };
    return null;
  }

  /**
   * Maps a canvas CSS-pixel (x, y) position to (time, price), optionally applying OHLC magnet snap.
   */
  public xyToPoint(
    x: number,
    y: number,
    magnetMode: MagnetMode = 'off'
  ): { point: DrawingPoint; snappedXY: { x: number; y: number; label: string } | null } | null {
    if (!this._chart || !this._series) return null;
    const rawPrice = this._series.coordinateToPrice(y);
    if (rawPrice === null) return null;

    const ts = this._chart.timeScale();
    const bars = this._state.bars;
    const tfSec = Math.max(1, this._state.timeframeSec);
    const logical = ts.coordinateToLogical(x);
    if (logical === null) return null;

    let timeSec: number;
    let nearestBar: CandleBar | null = null;
    if (bars.length > 0) {
      const idx = Math.round(Number(logical));
      if (idx <= 0) {
        timeSec = bars[0].time + idx * tfSec;
        nearestBar = bars[0];
      } else if (idx >= bars.length - 1) {
        const lastIdx = bars.length - 1;
        timeSec = bars[lastIdx].time + (idx - lastIdx) * tfSec;
        nearestBar = bars[lastIdx];
      } else {
        timeSec = bars[idx].time;
        nearestBar = bars[idx];
      }
    } else {
      const t = ts.coordinateToTime(x);
      if (t === null) return null;
      timeSec = Number(t);
    }

    let finalPrice = Number(rawPrice);
    let snappedXY: { x: number; y: number; label: string } | null = null;

    if (magnetMode !== 'off' && nearestBar) {
      const candidates: Array<{ label: string; price: number }> = [
        { label: 'H', price: nearestBar.high },
        { label: 'L', price: nearestBar.low },
        { label: 'O', price: nearestBar.open },
        { label: 'C', price: nearestBar.close },
      ];
      let best = candidates[0];
      let bestDist = Infinity;
      for (const c of candidates) {
        const cy = this._series.priceToCoordinate(c.price);
        if (cy === null) continue;
        const d = Math.abs(cy - y);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      const thresholdPx = magnetMode === 'strong' ? Infinity : 28;
      if (bestDist <= thresholdPx) {
        finalPrice = best.price;
        timeSec = nearestBar.time;
        const sx = ts.logicalToCoordinate(
          bars.indexOf(nearestBar) as Logical
        );
        const sy = this._series.priceToCoordinate(best.price);
        if (sx !== null && sy !== null) {
          snappedXY = { x: sx, y: sy, label: best.label };
        }
      }
    }

    return {
      point: {
        time: Math.round(timeSec),
        price: Number(finalPrice.toFixed(this._state.priceDecimals)),
      },
      snappedXY,
    };
  }

  public hitTestDrawings(x: number, y: number): { drawing: ChartDrawing; handleIndex: number | null } | null {
    if (this._state.hideAll) return null;
    const drawings = [...this._state.drawings].reverse();

    for (const d of drawings) {
      if (d.hidden) continue;
      const pts = d.points.map((p) => this.pointToXY(p)).filter((v): v is XY => v !== null);
      if (pts.length === 0) continue;

      // 1. Check anchor handles first (unless freehand)
      if (d.type !== 'freehand_brush') {
        for (let i = 0; i < pts.length; i++) {
          if (Math.hypot(x - pts[i].x, y - pts[i].y) <= 9) {
            return { drawing: d, handleIndex: i };
          }
        }
      }

      // 2. Check object body geometry
      const tol = 8;
      const p0 = pts[0];
      const p1 = pts[1];
      const p2 = pts[2];

      switch (d.type) {
        case 'horizontal_line':
        case 'price_level_line':
        case 'price_tag':
          if (Math.abs(y - p0.y) <= tol) return { drawing: d, handleIndex: null };
          break;
        case 'horizontal_ray':
          if (x >= p0.x - tol && Math.abs(y - p0.y) <= tol) return { drawing: d, handleIndex: null };
          break;
        case 'vertical_line':
          if (Math.abs(x - p0.x) <= tol) return { drawing: d, handleIndex: null };
          break;
        case 'text_label':
          if (Math.hypot(x - p0.x, y - p0.y) <= 40) return { drawing: d, handleIndex: null };
          break;
        case 'trend_line':
        case 'shape_arrow':
        case 'price_projection':
        case 'callout_note':
          if (p1 && distToSegment(x, y, p0.x, p0.y, p1.x, p1.y) <= tol) {
            return { drawing: d, handleIndex: null };
          }
          break;
        case 'trend_ray':
          if (p1 && distToRay(x, y, p0.x, p0.y, p1.x, p1.y) <= tol) {
            return { drawing: d, handleIndex: null };
          }
          break;
        case 'extended_line':
          if (p1 && distToLine(x, y, p0.x, p0.y, p1.x, p1.y) <= tol) {
            return { drawing: d, handleIndex: null };
          }
          break;
        case 'parallel_channel':
        case 'trend_channel':
        case 'fib_channel':
          if (p1) {
            if (distToSegment(x, y, p0.x, p0.y, p1.x, p1.y) <= tol) {
              return { drawing: d, handleIndex: null };
            }
            if (p2) {
              const offsetY = p2.y - (p0.y + ((p1.y - p0.y) * (p2.x - p0.x)) / Math.max(1e-6, p1.x - p0.x || 1e-6));
              if (distToSegment(x, y, p0.x, p0.y + offsetY, p1.x, p1.y + offsetY) <= tol) {
                return { drawing: d, handleIndex: null };
              }
            }
          }
          break;
        case 'shape_rectangle':
        case 'forecast_box':
        case 'measure_price':
        case 'measure_time':
        case 'measure_price_time':
        case 'fib_retracement':
        case 'regression_channel':
          if (p1) {
            const minX = Math.min(p0.x, p1.x) - tol;
            const maxX = Math.max(p0.x, p1.x) + tol;
            const minY = Math.min(p0.y, p1.y) - tol;
            const maxY = Math.max(p0.y, p1.y) + tol;
            if (x >= minX && x <= maxX && y >= minY && y <= maxY) {
              return { drawing: d, handleIndex: null };
            }
          }
          break;
        case 'long_position':
        case 'short_position':
          if (p1 && p2) {
            const minX = Math.min(p0.x, p1.x, p2.x) - 10;
            const maxX = Math.max(p0.x, p1.x, p2.x, p0.x + 80) + 10;
            const minY = Math.min(p0.y, p1.y, p2.y) - tol;
            const maxY = Math.max(p0.y, p1.y, p2.y) + tol;
            if (x >= minX && x <= maxX && y >= minY && y <= maxY) {
              return { drawing: d, handleIndex: null };
            }
          }
          break;
        case 'shape_ellipse':
          if (p1) {
            const cx = (p0.x + p1.x) / 2;
            const cy = (p0.y + p1.y) / 2;
            const rx = Math.max(8, Math.abs(p1.x - p0.x) / 2);
            const ry = Math.max(8, Math.abs(p1.y - p0.y) / 2);
            const norm = ((x - cx) * (x - cx)) / (rx * rx) + ((y - cy) * (y - cy)) / (ry * ry);
            if (norm <= 1.2) return { drawing: d, handleIndex: null };
          }
          break;
        default:
          for (let i = 0; i < pts.length - 1; i++) {
            if (distToSegment(x, y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) <= tol) {
              return { drawing: d, handleIndex: null };
            }
          }
          break;
      }
    }

    return null;
  }
}

class ChartDrawingPaneView implements IPrimitivePaneView {
  private _source: ChartDrawingPrimitive;

  constructor(source: ChartDrawingPrimitive) {
    this._source = source;
  }

  public zOrder(): PrimitivePaneViewZOrder {
    return 'top';
  }

  public renderer(): IPrimitivePaneRenderer | null {
    return new ChartDrawingPaneRenderer(this._source);
  }
}

class ChartDrawingPaneRenderer implements IPrimitivePaneRenderer {
  private _source: ChartDrawingPrimitive;

  constructor(source: ChartDrawingPrimitive) {
    this._source = source;
  }

  public draw(target: CanvasRenderingTarget2D): void {
    const state = this._source.getState();
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const w = mediaSize.width;
      const h = mediaSize.height;

      if (!state.hideAll) {
        for (const drawing of state.drawings) {
          if (drawing.hidden) continue;
          const isSelected = drawing.id === state.selectedId;
          this.renderDrawing(ctx, drawing, w, h, isSelected, false, state);
        }
      }

      if (state.draftDrawing) {
        this.renderDrawing(ctx, state.draftDrawing, w, h, true, true, state);
      }

      // Render Magnet snap ring if active
      if (state.magnetSnapPoint) {
        const { x, y, label } = state.magnetSnapPoint;
        ctx.save();
        ctx.strokeStyle = '#F59E0B';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(x, y, 6, 0, Math.PI * 2);
        ctx.stroke();
        drawBadge(ctx, `SNAP ${label}`, x + 10, y - 10, '#D97706');
        ctx.restore();
      }
    });
  }

  private renderDrawing(
    ctx: CanvasRenderingContext2D,
    d: ChartDrawing,
    w: number,
    h: number,
    isSelected: boolean,
    isDraft: boolean,
    state: DrawingRenderState
  ): void {
    const pts = d.points
      .map((p) => this._source.pointToXY(p))
      .filter((v): v is XY => v !== null);
    if (pts.length === 0) return;

    const dec = state.priceDecimals;
    const isDark = state.theme === 'dark';
    const labelTextBg = isDark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(255, 255, 255, 0.92)';
    const labelTextColor = isDark ? '#E2E8F0' : '#0F172A';

    ctx.save();
    applyStrokeStyle(ctx, d.color, d.lineWidth, d.lineStyle);

    const p0 = pts[0];
    const p1 = pts[1];
    const p2 = pts[2];

    switch (d.type) {
      case 'trend_line': {
        if (!p1) break;
        const [a, b] = d.extendRight ? clipRayToBounds(p0.x, p0.y, p1.x, p1.y, w, h) : [p0, p1];
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        if (d.showPriceLabels) {
          drawBadge(ctx, d.points[1].price.toFixed(dec), p1.x + 8, p1.y, d.color);
        }
        break;
      }

      case 'trend_ray': {
        if (!p1) break;
        const [a, b] = clipRayToBounds(p0.x, p0.y, p1.x, p1.y, w, h);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        break;
      }

      case 'extended_line': {
        if (!p1) break;
        const [a, b] = clipExtendedLineToBounds(p0.x, p0.y, p1.x, p1.y, w, h);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        break;
      }

      case 'horizontal_line':
      case 'price_level_line': {
        ctx.beginPath();
        ctx.moveTo(0, p0.y);
        ctx.lineTo(w, p0.y);
        ctx.stroke();
        const priceStr = d.points[0].price.toFixed(dec);
        const text = d.type === 'price_level_line' && d.text ? `${d.text} · ${priceStr}` : priceStr;
        if (d.showPriceLabels !== false) {
          drawBadge(ctx, text, Math.max(8, w - 95), p0.y, d.color);
        }
        break;
      }

      case 'horizontal_ray': {
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(w, p0.y);
        ctx.stroke();
        if (d.showPriceLabels !== false) {
          drawBadge(ctx, d.points[0].price.toFixed(dec), Math.max(p0.x + 8, w - 85), p0.y, d.color);
        }
        break;
      }

      case 'vertical_line': {
        ctx.beginPath();
        ctx.moveTo(p0.x, 0);
        ctx.lineTo(p0.x, h);
        ctx.stroke();
        const utcLabel = new Date(d.points[0].time * 1000).toISOString().slice(11, 16) + ' UTC';
        drawBadge(ctx, utcLabel, p0.x + 6, Math.max(18, h - 18), d.color);
        break;
      }

      case 'parallel_channel':
      case 'trend_channel': {
        if (!p1) break;
        const isExt = d.type === 'trend_channel' || Boolean(d.extendRight);
        const [a1, b1] = isExt ? clipRayToBounds(p0.x, p0.y, p1.x, p1.y, w, h) : [p0, p1];
        ctx.beginPath();
        ctx.moveTo(a1.x, a1.y);
        ctx.lineTo(b1.x, b1.y);
        ctx.stroke();

        if (p2) {
          const slope = (p1.y - p0.y) / (Math.abs(p1.x - p0.x) < 0.001 ? 0.001 : p1.x - p0.x);
          const lineYAtP2 = p0.y + slope * (p2.x - p0.x);
          const dyOff = p2.y - lineYAtP2;
          const [a2, b2] = isExt
            ? clipRayToBounds(p0.x, p0.y + dyOff, p1.x, p1.y + dyOff, w, h)
            : [{ x: p0.x, y: p0.y + dyOff }, { x: p1.x, y: p1.y + dyOff }];

          ctx.beginPath();
          ctx.moveTo(a2.x, a2.y);
          ctx.lineTo(b2.x, b2.y);
          ctx.stroke();

          // Channel shading
          ctx.fillStyle = hexToRgba(d.color, Math.max(0.06, d.fillOpacity));
          ctx.beginPath();
          ctx.moveTo(a1.x, a1.y);
          ctx.lineTo(b1.x, b1.y);
          ctx.lineTo(b2.x, b2.y);
          ctx.lineTo(a2.x, a2.y);
          ctx.closePath();
          ctx.fill();

          // 50% Midline
          ctx.save();
          ctx.setLineDash([4, 4]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(a1.x, (a1.y + a2.y) / 2);
          ctx.lineTo(b1.x, (b1.y + b2.y) / 2);
          ctx.stroke();
          ctx.restore();
        }
        break;
      }

      case 'regression_channel': {
        if (!p1) break;
        const minT = Math.min(d.points[0].time, d.points[1].time);
        const maxT = Math.max(d.points[0].time, d.points[1].time);
        const enclosed = state.bars.filter((b) => b.time >= minT && b.time <= maxT);
        if (enclosed.length >= 2) {
          const n = enclosed.length;
          let sumX = 0;
          let sumY = 0;
          for (let i = 0; i < n; i++) {
            sumX += i;
            sumY += enclosed[i].close;
          }
          const meanX = sumX / n;
          const meanY = sumY / n;
          let num = 0;
          let den = 0;
          for (let i = 0; i < n; i++) {
            const dx = i - meanX;
            num += dx * (enclosed[i].close - meanY);
            den += dx * dx;
          }
          const slope = den !== 0 ? num / den : 0;
          const intercept = meanY - slope * meanX;
          let sqErr = 0;
          for (let i = 0; i < n; i++) {
            const pred = intercept + slope * i;
            const err = enclosed[i].close - pred;
            sqErr += err * err;
          }
          const stdDev = Math.sqrt(sqErr / n);
          const startPrice = intercept;
          const endPrice = intercept + slope * (n - 1);
          const leftPt = this._source.pointToXY({ time: enclosed[0].time, price: startPrice });
          const rightPt = this._source.pointToXY({ time: enclosed[n - 1].time, price: endPrice });
          const leftUpper = this._source.pointToXY({
            time: enclosed[0].time,
            price: startPrice + 2 * stdDev,
          });
          const rightUpper = this._source.pointToXY({
            time: enclosed[n - 1].time,
            price: endPrice + 2 * stdDev,
          });
          const leftLower = this._source.pointToXY({
            time: enclosed[0].time,
            price: startPrice - 2 * stdDev,
          });
          const rightLower = this._source.pointToXY({
            time: enclosed[n - 1].time,
            price: endPrice - 2 * stdDev,
          });

          if (leftPt && rightPt && leftUpper && rightUpper && leftLower && rightLower) {
            ctx.fillStyle = hexToRgba(d.color, Math.max(0.08, d.fillOpacity));
            ctx.beginPath();
            ctx.moveTo(leftUpper.x, leftUpper.y);
            ctx.lineTo(rightUpper.x, rightUpper.y);
            ctx.lineTo(rightLower.x, rightLower.y);
            ctx.lineTo(leftLower.x, leftLower.y);
            ctx.closePath();
            ctx.fill();

            ctx.beginPath();
            ctx.moveTo(leftUpper.x, leftUpper.y);
            ctx.lineTo(rightUpper.x, rightUpper.y);
            ctx.moveTo(leftLower.x, leftLower.y);
            ctx.lineTo(rightLower.x, rightLower.y);
            ctx.stroke();

            ctx.save();
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.moveTo(leftPt.x, leftPt.y);
            ctx.lineTo(rightPt.x, rightPt.y);
            ctx.stroke();
            ctx.restore();

            drawBadge(ctx, `Reg ±2σ (${n} bars)`, leftUpper.x + 6, leftUpper.y - 10, d.color);
          }
        } else {
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
        break;
      }

      case 'fib_retracement': {
        if (!p1) break;
        const levels = d.fibLevels ?? [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1.0];
        const minX = Math.min(p0.x, p1.x);
        const maxX = d.extendRight ? w : Math.max(p0.x, p1.x);
        const priceSpan = d.points[0].price - d.points[1].price;
        const ySpan = p0.y - p1.y;

        // Guide diagonal
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
        ctx.restore();

        for (let i = 0; i < levels.length; i++) {
          const lvl = levels[i];
          const ly = p1.y + ySpan * lvl;
          const lPrice = d.points[1].price + priceSpan * lvl;
          if (i < levels.length - 1) {
            const nextY = p1.y + ySpan * levels[i + 1];
            ctx.fillStyle = hexToRgba(d.color, i % 2 === 0 ? 0.06 : 0.03);
            ctx.fillRect(minX, Math.min(ly, nextY), maxX - minX, Math.abs(nextY - ly));
          }
          ctx.beginPath();
          ctx.moveTo(minX, ly);
          ctx.lineTo(maxX, ly);
          ctx.stroke();
          drawBadge(
            ctx,
            `${lvl.toFixed(3)} (${lPrice.toFixed(dec)})`,
            minX + 4,
            ly,
            labelTextBg,
            d.color
          );
        }
        break;
      }

      case 'fib_extension':
      case 'fib_projection': {
        if (!p1) break;
        const anchorC = p2 ?? p1;
        const ptCPrice = d.points[2]?.price ?? d.points[1].price;
        const levels =
          d.fibLevels ??
          (d.type === 'fib_extension'
            ? [0, 0.618, 1.0, 1.272, 1.414, 1.618, 2.0]
            : [0.618, 1.0, 1.272, 1.414, 1.618, 2.0]);

        // Legs A->B and B->C
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        if (p2) ctx.lineTo(p2.x, p2.y);
        ctx.stroke();
        ctx.restore();

        const movePrice = d.points[1].price - d.points[0].price;
        const moveY = p1.y - p0.y;
        const startX = anchorC.x;
        const endX = d.extendRight ? w : Math.max(startX + 140, w * 0.78);

        for (const lvl of levels) {
          const ly = anchorC.y + moveY * lvl;
          const lPrice = ptCPrice + movePrice * lvl;
          ctx.beginPath();
          ctx.moveTo(startX, ly);
          ctx.lineTo(endX, ly);
          ctx.stroke();
          drawBadge(
            ctx,
            `${lvl.toFixed(3)} (${lPrice.toFixed(dec)})`,
            startX + 4,
            ly,
            labelTextBg,
            d.color
          );
        }
        break;
      }

      case 'fib_fan': {
        if (!p1) break;
        const levels = d.fibLevels ?? [0.382, 0.5, 0.618];
        // Base box diagonal
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
        ctx.restore();

        for (const lvl of levels) {
          const targetY = p0.y + (p1.y - p0.y) * lvl;
          const [a, b] = clipRayToBounds(p0.x, p0.y, p1.x, targetY, w, h);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
          drawBadge(ctx, `${lvl}`, p1.x + 6, targetY, labelTextBg, d.color);
        }
        break;
      }

      case 'fib_channel': {
        if (!p1) break;
        const levels = d.fibLevels ?? [0, 0.382, 0.5, 0.618, 1.0, 1.618];
        const [a0, b0] = d.extendRight ? clipRayToBounds(p0.x, p0.y, p1.x, p1.y, w, h) : [p0, p1];
        if (!p2) {
          ctx.beginPath();
          ctx.moveTo(a0.x, a0.y);
          ctx.lineTo(b0.x, b0.y);
          ctx.stroke();
          break;
        }
        const slope = (p1.y - p0.y) / (Math.abs(p1.x - p0.x) < 0.001 ? 0.001 : p1.x - p0.x);
        const dyUnit = p2.y - (p0.y + slope * (p2.x - p0.x));
        for (const lvl of levels) {
          const off = dyUnit * lvl;
          const [aL, bL] = d.extendRight
            ? clipRayToBounds(p0.x, p0.y + off, p1.x, p1.y + off, w, h)
            : [{ x: p0.x, y: p0.y + off }, { x: p1.x, y: p1.y + off }];
          ctx.beginPath();
          ctx.moveTo(aL.x, aL.y);
          ctx.lineTo(bL.x, bL.y);
          ctx.stroke();
          drawBadge(ctx, `${lvl}`, p0.x + 4, p0.y + off, labelTextBg, d.color);
        }
        break;
      }

      case 'fib_time_zones': {
        if (!p1) break;
        const fibSeq = d.fibLevels ?? [0, 1, 2, 3, 5, 8, 13, 21];
        const dt = p1.x - p0.x;
        for (const mult of fibSeq) {
          const zx = p0.x + dt * mult;
          if (zx < 0 || zx > w) continue;
          ctx.beginPath();
          ctx.moveTo(zx, 0);
          ctx.lineTo(zx, h);
          ctx.stroke();
          drawBadge(ctx, `${mult}`, zx + 3, 18, d.color);
        }
        break;
      }

      case 'fib_arcs': {
        if (!p1) break;
        const ratios = d.fibLevels ?? [0.382, 0.5, 0.618];
        const radius = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
        ctx.restore();

        for (const r of ratios) {
          const rr = Math.max(4, radius * r);
          ctx.beginPath();
          ctx.arc(p1.x, p1.y, rr, 0, Math.PI * 2);
          ctx.stroke();
          drawBadge(ctx, `${r}`, p1.x + rr, p1.y, labelTextBg, d.color);
        }
        break;
      }

      case 'fib_wedge': {
        if (!p1) break;
        const [a1, b1] = clipRayToBounds(p0.x, p0.y, p1.x, p1.y, w, h);
        ctx.beginPath();
        ctx.moveTo(a1.x, a1.y);
        ctx.lineTo(b1.x, b1.y);
        ctx.stroke();
        if (p2) {
          const [a2, b2] = clipRayToBounds(p0.x, p0.y, p2.x, p2.y, w, h);
          ctx.beginPath();
          ctx.moveTo(a2.x, a2.y);
          ctx.lineTo(b2.x, b2.y);
          ctx.stroke();

          const ang1 = Math.atan2(p1.y - p0.y, p1.x - p0.x);
          const ang2 = Math.atan2(p2.y - p0.y, p2.x - p0.x);
          const rMax = Math.max(Math.hypot(p1.x - p0.x, p1.y - p0.y), Math.hypot(p2.x - p0.x, p2.y - p0.y));
          for (const ratio of [0.382, 0.5, 0.618]) {
            const ang = ang1 + (ang2 - ang1) * ratio;
            const ex = p0.x + Math.cos(ang) * rMax * 1.4;
            const ey = p0.y + Math.sin(ang) * rMax * 1.4;
            ctx.save();
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(p0.x, p0.y);
            ctx.lineTo(ex, ey);
            ctx.stroke();
            ctx.restore();
          }
        }
        break;
      }

      case 'pattern_xabcd':
      case 'pattern_abcd':
      case 'pattern_head_shoulders':
      case 'pattern_elliott_impulse':
      case 'pattern_triangle': {
        ctx.beginPath();
        pts.forEach((pt, idx) => {
          if (idx === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        });
        if (d.type === 'pattern_triangle' && pts.length >= 3) {
          ctx.closePath();
          ctx.fillStyle = hexToRgba(d.color, Math.max(0.08, d.fillOpacity));
          ctx.fill();
        }
        ctx.stroke();

        // Shade triangles for XABCD
        if (d.type === 'pattern_xabcd' && pts.length >= 3) {
          ctx.fillStyle = hexToRgba(d.color, 0.12);
          ctx.beginPath();
          ctx.moveTo(pts[0].x, pts[0].y);
          ctx.lineTo(pts[1].x, pts[1].y);
          ctx.lineTo(pts[2].x, pts[2].y);
          ctx.closePath();
          ctx.fill();
          if (pts.length >= 5) {
            ctx.beginPath();
            ctx.moveTo(pts[2].x, pts[2].y);
            ctx.lineTo(pts[3].x, pts[3].y);
            ctx.lineTo(pts[4].x, pts[4].y);
            ctx.closePath();
            ctx.fill();
          }
        }

        const labelsMap: Record<string, string[]> = {
          pattern_xabcd: ['X', 'A', 'B', 'C', 'D'],
          pattern_abcd: ['A', 'B', 'C', 'D'],
          pattern_head_shoulders: ['LS', 'NL1', 'HEAD', 'NL2', 'RS'],
          pattern_elliott_impulse: ['0', '1', '2', '3', '4', '5'],
          pattern_triangle: ['T1', 'T2', 'T3', 'T4'],
        };
        const labels = labelsMap[d.type] ?? [];
        pts.forEach((pt, i) => {
          drawBadge(ctx, labels[i] ?? `P${i + 1}`, pt.x + 6, pt.y - 12, d.color);
        });
        break;
      }

      case 'long_position':
      case 'short_position': {
        if (!p1) break;
        const tpPt = p2 ?? p1;
        const slPt = p1;
        const rightX = Math.max(p0.x + 120, slPt.x, tpPt.x);
        const leftX = Math.min(p0.x, slPt.x, tpPt.x);

        // Loss zone (Entry -> SL)
        ctx.fillStyle = 'rgba(220, 38, 38, 0.16)';
        ctx.fillRect(leftX, Math.min(p0.y, slPt.y), rightX - leftX, Math.abs(slPt.y - p0.y));
        ctx.strokeStyle = '#DC2626';
        ctx.strokeRect(leftX, Math.min(p0.y, slPt.y), rightX - leftX, Math.abs(slPt.y - p0.y));

        // Profit zone (Entry -> TP)
        if (p2) {
          ctx.fillStyle = 'rgba(22, 163, 74, 0.16)';
          ctx.fillRect(leftX, Math.min(p0.y, tpPt.y), rightX - leftX, Math.abs(tpPt.y - p0.y));
          ctx.strokeStyle = '#16A34A';
          ctx.strokeRect(leftX, Math.min(p0.y, tpPt.y), rightX - leftX, Math.abs(tpPt.y - p0.y));
        }

        // Entry midline
        ctx.strokeStyle = '#94A3B8';
        ctx.beginPath();
        ctx.moveTo(leftX, p0.y);
        ctx.lineTo(rightX, p0.y);
        ctx.stroke();

        const entryPrice = d.points[0].price;
        const slPrice = d.points[1].price;
        const tpPrice = d.points[2]?.price ?? entryPrice;
        const risk = Math.abs(entryPrice - slPrice);
        const reward = Math.abs(tpPrice - entryPrice);
        const rr = risk > 0 ? (reward / risk).toFixed(2) : '0.00';

        drawBadge(
          ctx,
          `${d.type === 'long_position' ? 'LONG' : 'SHORT'} R:R ${rr}x · Entry ${entryPrice.toFixed(dec)}`,
          leftX + 6,
          p0.y,
          '#0F172A'
        );
        drawBadge(ctx, `SL ${slPrice.toFixed(dec)}`, leftX + 6, slPt.y, '#DC2626');
        if (p2) {
          drawBadge(ctx, `TP ${tpPrice.toFixed(dec)}`, leftX + 6, tpPt.y, '#16A34A');
        }
        break;
      }

      case 'price_projection': {
        if (!p1) break;
        this.drawArrow(ctx, p0.x, p0.y, p1.x, p1.y, d.color, d.lineWidth);
        const diff = d.points[1].price - d.points[0].price;
        const pct = d.points[0].price !== 0 ? (diff / d.points[0].price) * 100 : 0;
        drawBadge(
          ctx,
          `Proj ${diff >= 0 ? '+' : ''}${diff.toFixed(dec)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`,
          p1.x + 8,
          p1.y,
          d.color
        );
        break;
      }

      case 'forecast_box':
      case 'shape_rectangle': {
        if (!p1) break;
        const rx = Math.min(p0.x, p1.x);
        const ry = Math.min(p0.y, p1.y);
        const rw = Math.abs(p1.x - p0.x);
        const rh = Math.abs(p1.y - p0.y);
        ctx.fillStyle = hexToRgba(d.color, Math.max(0.12, d.fillOpacity));
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
        if (d.type === 'forecast_box') {
          const diff = d.points[1].price - d.points[0].price;
          const dur = formatDurationSeconds(d.points[1].time - d.points[0].time);
          drawBadge(
            ctx,
            `Forecast ${diff >= 0 ? '+' : ''}${diff.toFixed(dec)} · ${dur}`,
            rx + 6,
            ry - 10,
            d.color
          );
        }
        break;
      }

      case 'measure_price':
      case 'measure_time':
      case 'measure_price_time': {
        if (!p1) break;
        const rx = Math.min(p0.x, p1.x);
        const ry = Math.min(p0.y, p1.y);
        const rw = Math.abs(p1.x - p0.x);
        const rh = Math.abs(p1.y - p0.y);
        ctx.fillStyle = hexToRgba(d.color, 0.14);
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);

        const diff = d.points[1].price - d.points[0].price;
        const pct = d.points[0].price !== 0 ? (diff / d.points[0].price) * 100 : 0;
        const dt = Math.abs(d.points[1].time - d.points[0].time);
        const barCount = Math.round(dt / Math.max(1, state.timeframeSec));
        const dur = formatDurationSeconds(dt);

        const summary =
          d.type === 'measure_price'
            ? `${diff >= 0 ? '+' : ''}${diff.toFixed(dec)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`
            : d.type === 'measure_time'
              ? `${barCount} bars · ${dur}`
              : `${diff >= 0 ? '+' : ''}${diff.toFixed(dec)} (${pct.toFixed(2)}%) · ${barCount} bars (${dur})`;

        drawBadge(ctx, summary, rx + 4, ry + rh + 12, d.color);
        break;
      }

      case 'shape_ellipse': {
        if (!p1) break;
        const cx = (p0.x + p1.x) / 2;
        const cy = (p0.y + p1.y) / 2;
        const rx = Math.max(4, Math.abs(p1.x - p0.x) / 2);
        const ry = Math.max(4, Math.abs(p1.y - p0.y) / 2);
        ctx.fillStyle = hexToRgba(d.color, Math.max(0.12, d.fillOpacity));
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        break;
      }

      case 'shape_triangle': {
        if (pts.length < 2) break;
        ctx.fillStyle = hexToRgba(d.color, Math.max(0.12, d.fillOpacity));
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        if (pts.length >= 3) ctx.closePath();
        ctx.fill();
        ctx.stroke();
        break;
      }

      case 'shape_polyline':
      case 'freehand_brush': {
        if (pts.length < 2) break;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
        break;
      }

      case 'shape_arrow': {
        if (!p1) break;
        this.drawArrow(ctx, p0.x, p0.y, p1.x, p1.y, d.color, d.lineWidth);
        break;
      }

      case 'text_label': {
        const txt = d.text || 'Chart Note';
        drawBadge(ctx, txt, p0.x, p0.y, labelTextBg, d.color === '#E2E8F0' ? labelTextColor : d.color);
        break;
      }

      case 'callout_note': {
        const boxPt = p1 ?? p0;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(boxPt.x, boxPt.y);
        ctx.stroke();
        const txt = d.text || 'CAB / VSA Note';
        drawBadge(ctx, txt, boxPt.x, boxPt.y, d.color);
        break;
      }

      case 'price_tag': {
        const txt = d.text
          ? `${d.text} @ ${d.points[0].price.toFixed(dec)}`
          : `@ ${d.points[0].price.toFixed(dec)}`;
        ctx.beginPath();
        ctx.arc(p0.x, p0.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = d.color;
        ctx.fill();
        drawBadge(ctx, txt, p0.x + 8, p0.y, d.color);
        break;
      }
    }

    // Draw editable anchor handles when selected or in-draft
    if ((isSelected || isDraft) && d.type !== 'freehand_brush') {
      ctx.setLineDash([]);
      for (const pt of pts) {
        ctx.fillStyle = isDark ? '#0F1521' : '#FFFFFF';
        ctx.strokeStyle = d.locked ? '#F59E0B' : '#3B82F6';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  private drawArrow(
    ctx: CanvasRenderingContext2D,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    color: string,
    lineWidth: number
  ) {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const headLen = Math.max(9, lineWidth * 4);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  }
}
