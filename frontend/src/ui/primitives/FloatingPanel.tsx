/**
 * 可拖动 / 可缩放的小悬浮窗（从 reze-studio 的 floating-panel 精简移植）。
 *
 * 用途：参考视频窗口。它必须能拖到视口一角、按视频比例缩放，
 * 而且**不进入场景**（不进 GPU、不出现在导出里）——它只是一块看视频的 HTML 面板。
 *
 * 设计：
 *   - 用一个 `rect`（x/y/w/h）描述位置和大小，拖 header / 拖右下角手柄更新它。
 *   - 位置钳制在窗口内（clampRect），避免拖丢。
 *   - 子元素带 `data-drag-handle` 的才触发拖动；带 `data-no-drag` 的不触发。
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 把 rect 钳制在指定容器范围内，避免悬浮窗移出画布。 */
export function clampRect(r: Rect, minW: number, minH: number, bounds?: Rect): Rect {
  const fallback = {
    x: 0,
    y: 0,
    w: typeof window === "undefined" ? 1280 : window.innerWidth,
    h: typeof window === "undefined" ? 800 : window.innerHeight,
  };
  const area = bounds ?? fallback;
  const w = Math.max(minW, Math.min(r.w, Math.max(minW, area.w)));
  const h = Math.max(minH, Math.min(r.h, Math.max(minH, area.h)));
  const x = Math.max(area.x, Math.min(r.x, area.x + area.w - w));
  const y = Math.max(area.y, Math.min(r.y, area.y + area.h - h));
  return { x, y, w, h };
}

export interface FloatingPanelProps {
  rect: Rect;
  onRectChange: (rect: Rect) => void;
  bounds?: Rect;
  minW?: number;
  minH?: number;
  zIndex?: number;
  className?: string;
  children: ReactNode;
}

export function FloatingPanel({
  rect,
  onRectChange,
  bounds,
  minW = 280,
  minH = 160,
  zIndex = 45,
  className,
  children,
}: FloatingPanelProps) {
  const [drag, setDrag] = useState<
    | { kind: "move"; startX: number; startY: number; base: Rect }
    | { kind: "resize"; startX: number; startY: number; base: Rect }
    | null
  >(null);
  const constrainedRect = clampRect(rect, minW, minH, bounds);
  const rectRef = useRef(constrainedRect);
  rectRef.current = constrainedRect;

  const onPointerDown = useCallback(
    (kind: "move" | "resize") => (e: React.PointerEvent) => {
      const target = e.target as HTMLElement;
      if (kind === "move") {
        if (!target.closest("[data-drag-handle]")) return;
        if (target.closest("[data-no-drag]")) return;
      }
      e.preventDefault();
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      setDrag({ kind, startX: e.clientX, startY: e.clientY, base: rectRef.current });
    },
    [],
  );

  useEffect(() => {
    if (!drag) return;
    const onMove = (e: PointerEvent) => {
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      const base = drag.base;
      const next: Rect =
        drag.kind === "move"
          ? { ...base, x: base.x + dx, y: base.y + dy }
          : { ...base, w: base.w + dx, h: base.h + dy };
      onRectChange(clampRect(next, minW, minH, bounds));
    };
    const onUp = () => setDrag(null);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [bounds, drag, minW, minH, onRectChange]);

  return (
    <div
      className={className}
      style={{
        position: "fixed",
        left: constrainedRect.x,
        top: constrainedRect.y,
        width: constrainedRect.w,
        height: constrainedRect.h,
        zIndex,
      }}
    >
      <div onPointerDown={onPointerDown("move")} className="flex h-full w-full flex-col">
        {children}
      </div>
      <div
        onPointerDown={onPointerDown("resize")}
        data-no-drag
        title="拖动缩放"
        className="absolute bottom-0 right-0 size-3 cursor-nwse-resize"
        style={{
          background:
            "linear-gradient(135deg, transparent 0 50%, rgb(148 163 184 / 0.6) 50% 60%, transparent 60% 70%, rgb(148 163 184 / 0.6) 70% 80%, transparent 80%)",
        }}
      />
    </div>
  );
}
