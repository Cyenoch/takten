import * as stylex from "@stylexjs/stylex";
import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

import { color, motion, size } from "./tokens.stylex";

const styles = stylex.create({
  splitter: {
    position: "absolute",
    zIndex: 2,
    touchAction: "none",
    borderRadius: 2,
    outline: "none",
    backgroundColor: {
      default: "transparent",
      ":hover": color.accent,
      ":focus-visible": color.accent,
      ":active": color.accent,
    },
    transitionProperty: "background-color",
    transitionDuration: motion.normal,
  },
  // Exactly the gap between the panels.
  left: {
    top: 0,
    bottom: 0,
    right: `calc(-1 * ${size.gap})`,
    width: size.gap,
    cursor: "col-resize",
  },
  right: {
    top: 0,
    bottom: 0,
    left: `calc(-1 * ${size.gap})`,
    width: size.gap,
    cursor: "col-resize",
  },
  bottom: {
    left: 0,
    right: 0,
    top: `calc(-1 * ${size.gap})`,
    height: size.gap,
    cursor: "row-resize",
  },
});

/** The edge of a panel with which its size is changed. `side` is where the panel is. */
export function Splitter({
  side,
  label,
  value,
  min,
  max,
  step = 16,
  defaultValue,
  perPixel,
  onDrag,
  onChange,
}: {
  readonly side: "left" | "right" | "bottom";
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /** For the arrow keys. */
  readonly step?: number;
  /** Documented default size restored on double-click. */
  readonly defaultValue?: number;
  /** For sizes that are not in pixels, given the splitter. Asked when a drag starts. */
  perPixel?(splitter: HTMLElement): number;
  /** While it is dragged; null once that is over. */
  onDrag(value: number | null): void;
  onChange(value: number): void;
}) {
  const cancel = useRef<(() => void) | null>(null);
  const movedRef = useRef(false);
  const flat = side === "bottom";
  const clamp = (next: number) => Math.max(min, Math.min(Math.max(min, max), next));
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    movedRef.current = false;
    const { pointerId, currentTarget: splitter } = event;
    const start = flat ? event.clientY : event.clientX;
    const scale = (perPixel?.(splitter) ?? 1) * (side === "left" ? 1 : -1);
    let now = value;
    const finish = (commit: boolean) => {
      cancel.current = null;
      splitter.onpointermove = splitter.onlostpointercapture = null;
      if (splitter.hasPointerCapture?.(pointerId)) splitter.releasePointerCapture?.(pointerId);
      if (commit && now !== value) onChange(now);
      onDrag(null);
    };
    try {
      splitter.setPointerCapture?.(pointerId);
    } catch {}
    splitter.onpointermove = (move) => {
      if (Math.abs((flat ? move.clientY : move.clientX) - start) >= 3) {
        movedRef.current = true;
      }
      now = clamp(value + scale * ((flat ? move.clientY : move.clientX) - start));
      onDrag(now);
    };
    splitter.onlostpointercapture = () => finish(true);
    cancel.current = () => finish(false);
  };
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && cancel.current) {
      event.stopPropagation();
      cancel.current();
      return;
    }
    const towards = { left: "ArrowRight", right: "ArrowLeft", bottom: "ArrowUp" }[side];
    const back = { left: "ArrowLeft", right: "ArrowRight", bottom: "ArrowDown" }[side];
    if (event.key !== towards && event.key !== back) return;
    event.preventDefault();
    const next = clamp(value + (event.key === towards ? step : -step));
    if (next !== value) onChange(next);
  };
  const doubleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (movedRef.current) {
      movedRef.current = false;
      return;
    }
    if (defaultValue === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    cancel.current?.();
    const next = clamp(defaultValue);
    if (next !== value) onChange(next);
  };
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={flat ? "horizontal" : "vertical"}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      onPointerDown={down}
      onDoubleClick={doubleClick}
      onMouseDown={(event) => {
        // The panel grows below the pointer, where the browser would find something of its own to drag.
        event.preventDefault();
        event.currentTarget.focus();
      }}
      onKeyDown={keyDown}
      {...stylex.props(styles.splitter, styles[side])}
    />
  );
}
