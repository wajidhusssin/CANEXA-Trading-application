import React, { useState } from 'react';
import { Check, Eye, EyeOff, Layers, Lock, Trash2, Unlock, X } from 'lucide-react';
import type { ChartDrawing, DrawingToolType, LineStyleType } from '../../types/drawings';
import { TOOL_BY_ID } from './drawingToolsConfig';

interface DrawingStyleBarProps {
  activeTool: DrawingToolType;
  selectedDrawing: ChartDrawing | null;
  drawings: ChartDrawing[];
  defaultColor: string;
  defaultLineWidth: number;
  defaultLineStyle: LineStyleType;
  onChangeDefaultStyle: (patch: {
    color?: string;
    lineWidth?: number;
    lineStyle?: LineStyleType;
  }) => void;
  onUpdateDrawing: (id: string, patch: Partial<ChartDrawing>) => void;
  onSelectDrawing: (id: string | null) => void;
  onDeleteDrawing: (id: string) => void;
  onFinishDraftPolyline?: () => void;
  draftPointCount: number;
  onCancelDraft: () => void;
}

const SWATCHES = ['#3B82F6', '#10B981', '#F59E0B', '#DC2626', '#8B5CF6', '#EC4899', '#94A3B8'];

export const DrawingStyleBar: React.FC<DrawingStyleBarProps> = ({
  activeTool,
  selectedDrawing,
  drawings,
  defaultColor,
  defaultLineWidth,
  defaultLineStyle,
  onChangeDefaultStyle,
  onUpdateDrawing,
  onSelectDrawing,
  onDeleteDrawing,
  onFinishDraftPolyline,
  draftPointCount,
  onCancelDraft,
}) => {
  const [showObjectList, setShowObjectList] = useState(false);

  const activeColor = selectedDrawing?.color ?? defaultColor;
  const activeWidth = selectedDrawing?.lineWidth ?? defaultLineWidth;
  const activeLineStyle = selectedDrawing?.lineStyle ?? defaultLineStyle;
  const toolDef = TOOL_BY_ID[selectedDrawing?.type ?? activeTool];

  const handleColor = (color: string) => {
    if (selectedDrawing) {
      if (!selectedDrawing.locked) onUpdateDrawing(selectedDrawing.id, { color });
    } else {
      onChangeDefaultStyle({ color });
    }
  };

  const handleWidth = (lineWidth: number) => {
    if (selectedDrawing) {
      if (!selectedDrawing.locked) onUpdateDrawing(selectedDrawing.id, { lineWidth });
    } else {
      onChangeDefaultStyle({ lineWidth });
    }
  };

  const handleLineStyle = (lineStyle: LineStyleType) => {
    if (selectedDrawing) {
      if (!selectedDrawing.locked) onUpdateDrawing(selectedDrawing.id, { lineStyle });
    } else {
      onChangeDefaultStyle({ lineStyle });
    }
  };

  return (
    <div className="relative px-3 py-1.5 bg-slate-50 dark:bg-[#0B111C] border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
      {/* Left: Active Tool or Selected Drawing Context */}
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="font-mono font-medium text-slate-700 dark:text-slate-200 whitespace-nowrap">
          {selectedDrawing
            ? `Selected: ${toolDef?.label ?? selectedDrawing.type}`
            : activeTool === 'select'
              ? 'Cursor: Click canvas drawing to edit'
              : `Armed: ${toolDef?.label ?? activeTool}`}
        </span>

        {draftPointCount > 0 && (
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-amber-600 dark:text-amber-400">
              ({draftPointCount} pt{draftPointCount > 1 ? 's' : ''} placed)
            </span>
            {activeTool === 'shape_polyline' && draftPointCount >= 2 && onFinishDraftPolyline && (
              <button
                type="button"
                onClick={onFinishDraftPolyline}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-600 text-white font-medium hover:bg-emerald-700 whitespace-nowrap"
              >
                <Check className="w-3 h-3" />
                <span>Finish Path</span>
              </button>
            )}
            <button
              type="button"
              onClick={onCancelDraft}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              <X className="w-3 h-3" />
              <span>Cancel</span>
            </button>
          </div>
        )}

        {(selectedDrawing || activeTool !== 'select') && (
          <>
            <span className="text-slate-300 dark:text-slate-700" aria-hidden="true">
              |
            </span>

            {/* Color Swatches */}
            <div className="flex items-center gap-1" role="group" aria-label="Drawing Color">
              {SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  onClick={() => handleColor(hex)}
                  aria-label={`Color ${hex}`}
                  title={`Color ${hex}`}
                  style={{ backgroundColor: hex }}
                  className={`w-4 h-4 rounded-sm transition-transform ${
                    activeColor.toLowerCase() === hex.toLowerCase()
                      ? 'ring-2 ring-offset-1 ring-slate-900 dark:ring-white dark:ring-offset-slate-900 scale-110'
                      : 'opacity-75 hover:opacity-100'
                  }`}
                />
              ))}
              <input
                type="color"
                aria-label="Custom Drawing Color"
                value={activeColor}
                onChange={(e) => handleColor(e.target.value)}
                className="w-5 h-5 p-0 border-0 bg-transparent cursor-pointer"
              />
            </div>

            {/* Line Thickness */}
            <div className="flex items-center gap-0.5 rounded border border-slate-200 dark:border-slate-700 p-0.5">
              {[1, 2, 3, 4].map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => handleWidth(w)}
                  className={`px-1.5 py-0.5 rounded text-[11px] font-mono transition-colors ${
                    activeWidth === w
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  {w}px
                </button>
              ))}
            </div>

            {/* Line Style */}
            <div className="flex items-center gap-0.5 rounded border border-slate-200 dark:border-slate-700 p-0.5">
              {(['solid', 'dashed', 'dotted'] as LineStyleType[]).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => handleLineStyle(st)}
                  className={`px-1.5 py-0.5 rounded text-[11px] capitalize transition-colors ${
                    activeLineStyle === st
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </>
        )}

        {/* Selected Object Specific Actions */}
        {selectedDrawing && (
          <>
            {toolDef?.supportsExtendRight && (
              <button
                type="button"
                onClick={() =>
                  !selectedDrawing.locked &&
                  onUpdateDrawing(selectedDrawing.id, {
                    extendRight: !selectedDrawing.extendRight,
                  })
                }
                className={`px-2 py-0.5 rounded border text-[11px] font-medium whitespace-nowrap ${
                  selectedDrawing.extendRight
                    ? 'border-blue-500/40 bg-blue-500/10 text-blue-600 dark:text-blue-400'
                    : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                }`}
              >
                Extend Right
              </button>
            )}

            {toolDef?.supportsText && (
              <input
                type="text"
                aria-label="Annotation Text"
                placeholder="Edit label..."
                value={selectedDrawing.text ?? ''}
                disabled={selectedDrawing.locked}
                onChange={(e) =>
                  onUpdateDrawing(selectedDrawing.id, { text: e.target.value })
                }
                className="px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs text-slate-900 dark:text-white w-36 focus:outline-none"
              />
            )}

            <button
              type="button"
              onClick={() =>
                onUpdateDrawing(selectedDrawing.id, { locked: !selectedDrawing.locked })
              }
              title={selectedDrawing.locked ? 'Unlock Object' : 'Lock Object'}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 whitespace-nowrap"
            >
              {selectedDrawing.locked ? (
                <>
                  <Lock className="w-3 h-3 text-amber-500" />
                  <span>Locked</span>
                </>
              ) : (
                <>
                  <Unlock className="w-3 h-3" />
                  <span>Lock</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => onDeleteDrawing(selectedDrawing.id)}
              title="Delete Selected Drawing"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-red-300 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-500/10 whitespace-nowrap"
            >
              <Trash2 className="w-3 h-3" />
              <span>Delete</span>
            </button>
          </>
        )}
      </div>

      {/* Right: Object Tree / Manager */}
      <div className="relative">
        <button
          type="button"
          onClick={() => setShowObjectList((v) => !v)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 font-mono text-[11px] whitespace-nowrap"
        >
          <Layers className="w-3.5 h-3.5" />
          <span>Objects ({drawings.length})</span>
        </button>

        {showObjectList && (
          <div className="absolute right-0 top-8 w-72 max-h-72 overflow-y-auto p-2 rounded-md bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700 shadow-lg z-40 space-y-1">
            <div className="flex items-center justify-between pb-1.5 border-b border-slate-100 dark:border-slate-800 text-[11px] font-medium text-slate-500 dark:text-slate-400">
              <span>Chart Drawing Objects</span>
              <button
                type="button"
                onClick={() => setShowObjectList(false)}
                className="text-slate-400 hover:text-slate-700 dark:hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            {drawings.length === 0 ? (
              <div className="py-4 text-center text-[11px] text-slate-500">
                No drawings on this chart yet.
              </div>
            ) : (
              drawings.map((d) => {
                const label = TOOL_BY_ID[d.type]?.label ?? d.type;
                const isSel = selectedDrawing?.id === d.id;
                return (
                  <div
                    key={d.id}
                    className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded text-[11px] ${
                      isSel
                        ? 'bg-blue-500/10 text-blue-700 dark:text-blue-300'
                        : 'hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectDrawing(d.id);
                        setShowObjectList(false);
                      }}
                      className="flex items-center gap-2 min-w-0 flex-1 text-left"
                    >
                      <span
                        className="w-2.5 h-2.5 rounded-sm shrink-0"
                        style={{ backgroundColor: d.color }}
                      />
                      <span className="truncate font-medium">
                        {d.text ? `${label}: ${d.text}` : label}
                      </span>
                    </button>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => onUpdateDrawing(d.id, { hidden: !d.hidden })}
                        title={d.hidden ? 'Show Object' : 'Hide Object'}
                        className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700"
                      >
                        {d.hidden ? (
                          <EyeOff className="w-3 h-3 text-slate-400" />
                        ) : (
                          <Eye className="w-3 h-3" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => onUpdateDrawing(d.id, { locked: !d.locked })}
                        title={d.locked ? 'Unlock' : 'Lock'}
                        className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700"
                      >
                        {d.locked ? (
                          <Lock className="w-3 h-3 text-amber-500" />
                        ) : (
                          <Unlock className="w-3 h-3" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteDrawing(d.id)}
                        title="Delete"
                        className="p-1 rounded text-red-500 hover:bg-red-500/10"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
};
