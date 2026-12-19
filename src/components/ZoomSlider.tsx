'use client';

import { Panel, useReactFlow, useViewport } from '@xyflow/react';

/** 可視化（マインドマップ・関係図）の拡大の範囲。字が小さいときにスライダーで大きくできるよう、上限を広げる */
export const VIZ_MIN_ZOOM = 0.3;
export const VIZ_MAX_ZOOM = 3;

/**
 * React Flow の拡大率をスライダーで変える（店主 2026-12-20「フォントが小さいので、スライダーでズームできるように」）。
 * <ReactFlow> の子として置く。画面の真ん中を中心に拡大・縮小する。
 */
export function ZoomSlider() {
  const { zoom } = useViewport();
  const { zoomTo, fitView } = useReactFlow();

  return (
    <Panel position="top-right">
      <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white/90 px-3 py-1.5 text-xs text-slate-600 shadow-sm backdrop-blur dark:border-slate-700 dark:bg-slate-800/90 dark:text-slate-300">
        <span aria-hidden className="text-[11px]">A</span>
        <input
          type="range"
          min={VIZ_MIN_ZOOM}
          max={VIZ_MAX_ZOOM}
          step={0.05}
          value={zoom}
          onChange={(e) => zoomTo(Number(e.target.value))}
          aria-label="拡大率"
          className="h-1.5 w-28 cursor-pointer accent-slate-600 sm:w-40 dark:accent-slate-300"
        />
        <span aria-hidden className="text-base leading-none">A</span>
        <span className="w-10 text-right tabular-nums">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          onClick={() => fitView({ padding: 0.15, duration: 200 })}
          className="rounded px-1.5 py-0.5 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-100"
          title="全体が見える大きさに戻す"
        >
          全体
        </button>
      </div>
    </Panel>
  );
}
