import type { FrameHistory } from "@takten/debug";
import * as stylex from "@stylexjs/stylex";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";

import { t } from "../../client/api";
import { shared } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import {
  barIndexAtPoint,
  barIndexAtX,
  barRangeX,
  formatMs,
  FRAME_BUDGET_MS,
  FRAME_SEVERE_MS,
} from "./format";

/** Where the table is below it. Beside the table it is as high as that. */
const MIN_HEIGHT = 68;
const MIN_SCALE_MS = 20;

const styles = stylex.create({
  wrap: {
    position: "relative",
    minWidth: 0,
    minHeight: MIN_HEIGHT,
    marginInline: size.inset,
    borderRadius: radius.control,
    backgroundColor: color.field,
    overflow: "hidden",
    cursor: "crosshair",
    userSelect: "none",
  },
  canvas: { position: "absolute", inset: 0, width: "100%", height: "100%" },
  /** Invisible spans so `getComputedStyle` resolves light-dark StyleX tokens for canvas painting. */
  probe: {
    position: "absolute",
    width: 0,
    height: 0,
    overflow: "hidden",
    visibility: "hidden",
    pointerEvents: "none",
  },
  barNormal: { color: color.muted },
  barWarn: { color: color.warning },
  barSevere: { color: color.error },
  barSelected: { color: color.accent },
  barBand: { color: color.accentSoft },
  guide: { color: color.line },
  label: { color: color.muted },
  scale: {
    position: "absolute",
    top: space.xs,
    insetInlineEnd: space.s,
    color: color.muted,
    fontSize: size.small,
    pointerEvents: "none",
  },
});

interface Palette {
  readonly normal: string;
  readonly warn: string;
  readonly severe: string;
  readonly selected: string;
  readonly band: string;
  readonly guide: string;
}

function readPalette(probe: HTMLElement): Palette {
  const view = probe.ownerDocument.defaultView;
  const pick = (name: string) => {
    const el = probe.querySelector<HTMLElement>(`[data-swatch="${name}"]`);
    return (el && view ? view.getComputedStyle(el).color : "") || "#888";
  };
  return {
    normal: pick("normal"),
    warn: pick("warn"),
    severe: pick("severe"),
    selected: pick("selected"),
    band: pick("band"),
    guide: pick("guide"),
  };
}

export interface FrameBarsProps {
  readonly history: FrameHistory;
  readonly selectedIndex: number;
  /** Bumps when new frames arrive so the canvas repaints. */
  readonly version: number;
  onSelect(index: number): void;
  onClear(): void;
  onHoverChange?(hovering: boolean): void;
}

/** Renders up to 600 frame bars on a single canvas with pointer and keyboard selection. */
export function FrameBars({
  history,
  selectedIndex,
  version,
  onSelect,
  onClear,
  onHoverChange,
}: FrameBarsProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const probeRef = useRef<HTMLDivElement>(null);
  /** Snapshot of the frame range currently painted on the canvas so clicks match what is shown. */
  const paintedRef = useRef({ firstId: 0, length: 0, maxMs: MIN_SCALE_MS });
  /** Locks the visible right edge while the pointer aims at a bar so bars do not slide away. */
  const frozenEndRef = useRef<number | null>(null);
  const [{ width, height }, setSize] = useState({ width: 0, height: 0 });
  const [hoverId, setHoverId] = useState(-1);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const maxMs = Math.max(MIN_SCALE_MS, Math.ceil(history.maxCpu() * 1.15));

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const probe = probeRef.current;
    if (!canvas || !probe || width <= 0 || height <= 0) return;
    const view = canvas.ownerDocument.defaultView;
    const dpr = view?.devicePixelRatio ?? 1;
    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const palette = readPalette(probe);
    const { length: liveLength, capacity, total: liveTotal } = history;
    const liveFirstId = liveTotal - liveLength;
    const endTotal =
      frozenEndRef.current !== null ? Math.min(liveTotal, frozenEndRef.current) : liveTotal;
    const firstId = Math.max(liveFirstId, endTotal - capacity);
    const length = Math.max(0, endTotal - firstId);
    paintedRef.current = { firstId, length, maxMs };

    // 16.7 ms 60 Hz budget guide line.
    const budgetY = Math.round(height - (FRAME_BUDGET_MS / maxMs) * height) + 0.5;
    if (budgetY > 1 && budgetY < height - 1) {
      ctx.save();
      ctx.strokeStyle = palette.guide;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(0, budgetY);
      ctx.lineTo(width, budgetY);
      ctx.stroke();
      ctx.restore();
    }

    if (length === 0) return;

    const selectedId =
      selectedIndex >= 0 && selectedIndex < liveLength ? history.idAt(selectedIndex) : -1;
    const selectedPainted =
      selectedId >= firstId && selectedId < endTotal ? selectedId - firstId : -1;

    // Highlight column for selected frame so even short frames stand out.
    if (selectedPainted >= 0) {
      const { x, w } = barRangeX(selectedPainted, width, length, capacity);
      ctx.fillStyle = palette.band;
      ctx.fillRect(Math.floor(x) - 1, 0, Math.max(4, Math.ceil(w) + 2), height);
    }

    // Hover hairline.
    const hoverPainted = hoverId >= firstId && hoverId < endTotal ? hoverId - firstId : -1;
    if (hoverPainted >= 0 && hoverPainted !== selectedPainted) {
      const { x, w } = barRangeX(hoverPainted, width, length, capacity);
      ctx.fillStyle = palette.guide;
      ctx.fillRect(Math.floor(x), 0, Math.max(2, Math.ceil(w)), height);
    }

    const gap = width / capacity >= 3 ? 1 : 0;
    for (let i = 0; i < length; i++) {
      const liveIdx = history.indexOfId(firstId + i);
      if (liveIdx < 0) continue;
      const cpu = history.cpuAt(liveIdx);
      const { x, w } = barRangeX(i, width, length, capacity);
      const barH = Math.max(2, Math.min(height - 2, (cpu / maxMs) * (height - 2)));
      const y = height - barH;
      const isSelected = i === selectedPainted;
      ctx.globalAlpha = !isSelected && history.isStaleAt(liveIdx) ? 0.35 : 1;
      ctx.fillStyle = isSelected
        ? palette.selected
        : cpu > FRAME_SEVERE_MS
          ? palette.severe
          : cpu > FRAME_BUDGET_MS
            ? palette.warn
            : palette.normal;
      ctx.fillRect(x, y, Math.max(1, w - gap), barH);
    }
    ctx.globalAlpha = 1;
  }, [history, selectedIndex, hoverId, width, height, maxMs, version]);

  useLayoutEffect(() => {
    draw();
  }, [draw]);

  // Repaint if light/dark theme flips on the root element while paused.
  useEffect(() => {
    const root = wrapRef.current?.ownerDocument.documentElement;
    if (!root) return;
    const observer = new MutationObserver(() => draw());
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["style", "class", "data-scheme"],
    });
    return () => observer.disconnect();
  }, [draw]);

  /** Maps a pointer coordinate against the bars actually painted on the canvas. */
  const indexFromEvent = (event: PointerEvent<HTMLDivElement>, snapSpike: boolean): number => {
    const { firstId, length, maxMs: paintedMax } = paintedRef.current;
    if (length === 0) return -1;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const cpuOfPainted = (paintedIdx: number) => {
      const liveIdx = history.indexOfId(firstId + paintedIdx);
      return liveIdx >= 0 ? history.cpuAt(liveIdx) : 0;
    };
    const paintedIdx = snapSpike
      ? barIndexAtPoint(
          x,
          y,
          rect.width,
          rect.height,
          length,
          history.capacity,
          cpuOfPainted,
          paintedMax,
        )
      : barIndexAtX(x, rect.width, length, history.capacity);
    if (paintedIdx < 0) return -1;
    const liveIdx = history.indexOfId(firstId + paintedIdx);
    return liveIdx >= 0 ? liveIdx : Math.max(0, Math.min(history.length - 1, paintedIdx));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || history.length === 0) return;
    event.currentTarget.focus();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
    const index = indexFromEvent(event, true);
    if (index >= 0) {
      frozenEndRef.current = null;
      onSelect(index);
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const index = indexFromEvent(event, !dragging);
    setHoverId(index >= 0 ? history.idAt(index) : -1);
    if (dragging && index >= 0) onSelect(index);
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const { length } = history;
    if (length === 0) return;
    const current = selectedIndex >= 0 ? selectedIndex : length - 1;
    const delta = event.shiftKey ? 10 : 1;
    let target: number | null = null;
    if (event.key === "ArrowLeft") target = Math.max(0, current - delta);
    else if (event.key === "ArrowRight") target = Math.min(length - 1, current + delta);
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = length - 1;
    else if (event.key === "Enter" || event.key === " ") target = current;
    else if (event.key === "Escape") {
      event.preventDefault();
      onClear();
      return;
    }
    if (target === null) return;
    event.preventDefault();
    onSelect(target);
  };

  const active =
    selectedIndex >= 0 && selectedIndex < history.length ? history.frameAt(selectedIndex) : null;
  const valueText = active
    ? t.performance.frameValue(active.step, formatMs(active.cpuMs), formatMs(active.intervalMs))
    : undefined;

  return (
    <div
      ref={wrapRef}
      role="slider"
      tabIndex={0}
      aria-label={t.performance.frames}
      aria-valuemin={0}
      aria-valuemax={Math.max(0, history.length - 1)}
      aria-valuenow={Math.max(0, selectedIndex)}
      aria-valuetext={valueText}
      data-frames-chart
      data-selected-step={active?.step ?? ""}
      onPointerEnter={() => {
        const { firstId, length } = paintedRef.current;
        if (length > 0) frozenEndRef.current = firstId + length;
        onHoverChange?.(true);
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerLeave={() => {
        frozenEndRef.current = null;
        setHoverId(-1);
        setDragging(false);
        onHoverChange?.(false);
      }}
      onKeyDown={onKeyDown}
      {...stylex.props(styles.wrap, shared.focus)}
    >
      <canvas ref={canvasRef} {...stylex.props(styles.canvas)} />
      <span {...stylex.props(styles.scale, shared.number)}>{maxMs} ms</span>
      <div ref={probeRef} aria-hidden {...stylex.props(styles.probe)}>
        <span data-swatch="normal" {...stylex.props(styles.barNormal)} />
        <span data-swatch="warn" {...stylex.props(styles.barWarn)} />
        <span data-swatch="severe" {...stylex.props(styles.barSevere)} />
        <span data-swatch="selected" {...stylex.props(styles.barSelected)} />
        <span data-swatch="band" {...stylex.props(styles.barBand)} />
        <span data-swatch="guide" {...stylex.props(styles.guide)} />
      </div>
    </div>
  );
}
