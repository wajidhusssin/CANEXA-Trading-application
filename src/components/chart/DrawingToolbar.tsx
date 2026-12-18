import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ChevronRight,
  Compass,
  Eye,
  EyeOff,
  GitBranch,
  Lock,
  Magnet,
  MousePointer,
  PanelLeftClose,
  PanelLeftOpen,
  Redo2,
  Ruler,
  Shapes,
  Trash2,
  TrendingUp,
  Type,
  Undo2,
  Unlock,
  XCircle,
} from 'lucide-react';
import type { DrawingToolCategory, DrawingToolType, MagnetMode } from '../../types/drawings';
import { DRAWING_CATEGORIES, DRAWING_TOOLS, TOOL_BY_ID } from './drawingToolsConfig';

interface DrawingToolbarProps {
  activeTool: DrawingToolType;
  onSelectTool: (tool: DrawingToolType) => void;
  magnetMode: MagnetMode;
  onCycleMagnet: () => void;
  hideAll: boolean;
  onToggleHideAll: () => void;
  hasSelection: boolean;
  selectedLocked: boolean;
  onToggleLockSelected: () => void;
  onClearSelection: () => void;
  onDeleteSelected: () => void;
  onClearAll: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  drawingCount: number;
}

const CATEGORY_ICON: Record<DrawingToolCategory, React.ComponentType<{ className?: string }>> = {
  cursor: MousePointer,
  trend: TrendingUp,
  fibonacci: GitBranch,
  patterns: Activity,
  forecast: Compass,
  measure: Ruler,
  shapes: Shapes,
  annotations: Type,
};

export const DrawingToolbar: React.FC<DrawingToolbarProps> = ({
  activeTool,
  onSelectTool,
  magnetMode,
  onCycleMagnet,
  hideAll,
  onToggleHideAll,
  hasSelection,
  selectedLocked,
  onToggleLockSelected,
  onClearSelection,
  onDeleteSelected,
  onClearAll,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  collapsed,
  onToggleCollapse,
  drawingCount,
}) => {
  const [openCategory, setOpenCategory] = useState<DrawingToolCategory | null>(null);
  const [lastToolPerCategory, setLastToolPerCategory] = useState<
    Record<DrawingToolCategory, DrawingToolType>
  >({
    cursor: 'select',
    trend: 'trend_line',
    fibonacci: 'fib_retracement',
    patterns: 'pattern_xabcd',
    forecast: 'long_position',
    measure: 'measure_price_time',
    shapes: 'shape_rectangle',
    annotations: 'text_label',
  });

  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const activeToolMeta = TOOL_BY_ID[activeTool];

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setOpenCategory(null);
      }
    };
    window.addEventListener('mousedown', handleOutside);
    return () => window.removeEventListener('mousedown', handleOutside);
  }, []);

  const handleCategoryClick = (catId: DrawingToolCategory) => {
    if (catId === 'cursor') {
      onSelectTool('select');
      setOpenCategory(null);
      return;
    }
    const lastTool = lastToolPerCategory[catId];
    onSelectTool(lastTool);
    setOpenCategory((prev) => (prev === catId ? null : catId));
  };

  const handlePickTool = (catId: DrawingToolCategory, toolId: DrawingToolType) => {
    setLastToolPerCategory((prev) => ({ ...prev, [catId]: toolId }));
    onSelectTool(toolId);
    setOpenCategory(null);
  };

  if (collapsed) {
    return (
      <div className="flex flex-col items-center py-2 px-1 bg-slate-50 dark:bg-[#0B111C] border-r border-slate-200 dark:border-slate-800 shrink-0">
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Expand Drawing Toolbar"
          aria-label="Expand Drawing Toolbar"
          className="p-1.5 rounded text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition-colors"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
      </div>
    );
  }

  return (
    <div
      ref={toolbarRef}
      className="relative w-11 bg-slate-50 dark:bg-[#0B111C] border-r border-slate-200 dark:border-slate-800 flex flex-col items-center justify-between py-2 select-none shrink-0 z-20"
    >
      {/* Top Collapse & Categories */}
      <div className="flex flex-col items-center gap-1 w-full px-1">
        <button
          type="button"
          onClick={onToggleCollapse}
          title="Collapse Drawing Toolbar"
          aria-label="Collapse Drawing Toolbar"
          className="w-8 h-7 flex items-center justify-center rounded text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition-colors mb-1"
        >
          <PanelLeftClose className="w-3.5 h-3.5" />
        </button>

        {DRAWING_CATEGORIES.map((cat) => {
          const Icon = CATEGORY_ICON[cat.id];
          const isActiveCategory = activeToolMeta?.category === cat.id;
          const isFlyoutOpen = openCategory === cat.id;
          const toolsInCat = DRAWING_TOOLS.filter((t) => t.category === cat.id);
          const currentCatTool = TOOL_BY_ID[lastToolPerCategory[cat.id]];

          return (
            <div key={cat.id} className="relative w-full flex justify-center">
              <button
                type="button"
                onClick={() => handleCategoryClick(cat.id)}
                title={
                  cat.id === 'cursor'
                    ? cat.tooltip
                    : `${cat.label}: ${currentCatTool?.label ?? ''} (Click to activate / expand tools)`
                }
                aria-label={cat.label}
                style={
                  isActiveCategory
                    ? { backgroundColor: 'var(--accent-subtle)', color: 'var(--accent)' }
                    : undefined
                }
                className={`relative w-8 h-8 flex items-center justify-center rounded transition-colors ${
                  isActiveCategory
                    ? 'font-semibold'
                    : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/80 dark:hover:bg-slate-800/80 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4" />
                {toolsInCat.length > 1 && (
                  <ChevronRight className="w-2.5 h-2.5 absolute right-0.5 bottom-0.5 opacity-60" />
                )}
              </button>

              {isFlyoutOpen && toolsInCat.length > 1 && (
                <div
                  role="menu"
                  aria-label={`${cat.label} drawing tools`}
                  className="absolute left-10 top-0 min-w-56 max-h-80 overflow-y-auto p-1.5 rounded-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700 shadow-lg z-40 space-y-0.5"
                >
                  <div className="px-2 py-1 text-[11px] font-medium text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-slate-800 mb-1">
                    {cat.label} Tools ({toolsInCat.length})
                  </div>
                  {toolsInCat.map((tool) => {
                    const isToolActive = activeTool === tool.id;
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        onClick={() => handlePickTool(cat.id, tool.id)}
                        title={tool.tooltip}
                        style={
                          isToolActive
                            ? { backgroundColor: 'var(--accent-subtle)', color: 'var(--accent)' }
                            : undefined
                        }
                        className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-xs text-left transition-colors whitespace-nowrap ${
                          isToolActive
                            ? 'font-semibold'
                            : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                        }`}
                      >
                        <span className="truncate">{tool.label}</span>
                        <span className="text-[10px] font-mono text-slate-400 shrink-0">
                          {typeof tool.requiredPoints === 'number'
                            ? `${tool.requiredPoints}pt`
                            : tool.requiredPoints === 'freehand'
                              ? 'Drag'
                              : 'Multi'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Bottom Chart Tool Controls */}
      <div className="flex flex-col items-center gap-1 w-full px-1 pt-2 border-t border-slate-200 dark:border-slate-800">
        <button
          type="button"
          onClick={onCycleMagnet}
          title={`OHLC Magnet Snap: ${magnetMode.toUpperCase()} (Click to cycle Off / Weak / Strong)`}
          aria-label={`Magnet mode ${magnetMode}`}
          className={`w-8 h-8 flex flex-col items-center justify-center rounded transition-colors ${
            magnetMode !== 'off'
              ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          <Magnet className="w-3.5 h-3.5" />
          <span className="text-[8px] font-mono leading-none mt-0.5">
            {magnetMode === 'off' ? 'OFF' : magnetMode === 'weak' ? 'WK' : 'STR'}
          </span>
        </button>

        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo}
          title="Undo Drawing Action (Ctrl+Z)"
          aria-label="Undo"
          className="w-8 h-7 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 disabled:opacity-30 transition-colors"
        >
          <Undo2 className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onRedo}
          disabled={!canRedo}
          title="Redo Drawing Action (Ctrl+Y)"
          aria-label="Redo"
          className="w-8 h-7 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 disabled:opacity-30 transition-colors"
        >
          <Redo2 className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onToggleLockSelected}
          disabled={!hasSelection}
          title={selectedLocked ? 'Unlock Selected Object' : 'Lock Selected Object'}
          aria-label={selectedLocked ? 'Unlock Selected Object' : 'Lock Selected Object'}
          className={`w-8 h-7 flex items-center justify-center rounded transition-colors disabled:opacity-30 ${
            selectedLocked
              ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          {selectedLocked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
        </button>

        <button
          type="button"
          onClick={onToggleHideAll}
          title={hideAll ? 'Show All Drawings' : 'Hide All Drawings'}
          aria-label={hideAll ? 'Show All Drawings' : 'Hide All Drawings'}
          className={`w-8 h-7 flex items-center justify-center rounded transition-colors ${
            hideAll
              ? 'bg-slate-200 dark:bg-slate-800 text-amber-600 dark:text-amber-400'
              : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'
          }`}
        >
          {hideAll ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
        </button>

        {hasSelection && (
          <button
            type="button"
            onClick={onClearSelection}
            title="Clear Selection"
            aria-label="Clear Selection"
            className="w-8 h-7 flex items-center justify-center rounded text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 transition-colors"
          >
            <XCircle className="w-3.5 h-3.5" />
          </button>
        )}

        <button
          type="button"
          onClick={hasSelection ? onDeleteSelected : onClearAll}
          disabled={!hasSelection && drawingCount === 0}
          title={hasSelection ? 'Delete Selected Object (Del)' : `Remove All Drawings (${drawingCount})`}
          aria-label={hasSelection ? 'Delete Selected Object' : 'Remove All Drawings'}
          className="w-8 h-7 flex items-center justify-center rounded text-red-600 dark:text-red-400 hover:bg-red-500/10 disabled:opacity-30 transition-colors"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
