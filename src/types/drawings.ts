export type DrawingToolCategory =
  | 'cursor'
  | 'trend'
  | 'fibonacci'
  | 'patterns'
  | 'forecast'
  | 'measure'
  | 'shapes'
  | 'annotations';

export type DrawingToolType =
  // Cursor
  | 'select'
  // Trend Line Tools (10)
  | 'trend_line'
  | 'trend_ray'
  | 'extended_line'
  | 'horizontal_line'
  | 'vertical_line'
  | 'horizontal_ray'
  | 'parallel_channel'
  | 'trend_channel'
  | 'regression_channel'
  | 'price_level_line'
  // Fibonacci Tools (8)
  | 'fib_retracement'
  | 'fib_extension'
  | 'fib_projection'
  | 'fib_fan'
  | 'fib_channel'
  | 'fib_time_zones'
  | 'fib_arcs'
  | 'fib_wedge'
  // Pattern Tools (5)
  | 'pattern_xabcd'
  | 'pattern_abcd'
  | 'pattern_head_shoulders'
  | 'pattern_elliott_impulse'
  | 'pattern_triangle'
  // Forecasting & Projection Tools (4)
  | 'long_position'
  | 'short_position'
  | 'price_projection'
  | 'forecast_box'
  // Measurement Tools (3)
  | 'measure_price'
  | 'measure_time'
  | 'measure_price_time'
  // Geometric Shapes & Freehand (6)
  | 'shape_rectangle'
  | 'shape_ellipse'
  | 'shape_triangle'
  | 'shape_polyline'
  | 'freehand_brush'
  | 'shape_arrow'
  // Text & Chart Annotations (3)
  | 'text_label'
  | 'callout_note'
  | 'price_tag';

export type LineStyleType = 'solid' | 'dashed' | 'dotted';

export type MagnetMode = 'off' | 'weak' | 'strong';

export interface DrawingPoint {
  time: number; // UNIX seconds (UTC), may extrapolate past rightmost bar
  price: number;
}

export interface ChartDrawing {
  id: string;
  instrumentId: string;
  timeframe: string;
  type: DrawingToolType;
  points: DrawingPoint[];
  color: string;
  lineWidth: number;
  lineStyle: LineStyleType;
  fillOpacity: number;
  extendRight?: boolean;
  showPriceLabels?: boolean;
  fibLevels?: number[];
  text?: string;
  locked: boolean;
  hidden: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DrawingToolDefinition {
  id: DrawingToolType;
  category: DrawingToolCategory;
  label: string;
  shortLabel: string;
  tooltip: string;
  requiredPoints: number | 'polyline' | 'freehand';
  defaultColor: string;
  supportsExtendRight?: boolean;
  supportsPriceLabels?: boolean;
  supportsText?: boolean;
  defaultFibLevels?: number[];
}
