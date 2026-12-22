import type { BaseUIEvent } from "@base-ui/react/types";
import { Slider as Base } from "@base-ui/react/slider";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import { useEffect, useRef, type PointerEvent as ReactPointerEvent, type Ref } from "react";

import { color, size } from "./tokens.stylex";

const styles = stylex.create({
  control: {
    display: "flex",
    alignItems: "center",
    width: "100%",
    height: size.control,
    touchAction: "none",
    userSelect: "none",
  },
  surface: { height: "100%" },
  track: { width: "100%", height: 4, borderRadius: 2, backgroundColor: color.pressed },
  filled: { borderRadius: 2, backgroundColor: color.accent },
  thumb: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: color.accent,
    outlineWidth: 2,
    outlineStyle: { default: "none", ":focus-within": "solid" },
    outlineColor: color.accent,
    outlineOffset: 2,
  },
  run: { backgroundColor: color.run, outlineColor: color.run },
  disabled: { opacity: 0.4 },
});

export function Slider({
  label,
  valueText,
  value,
  min,
  max,
  step = 1,
  surface,
  tone,
  disabled = false,
  style,
  inputRef,
  onKeyDown,
  onChange,
  onDragStart,
  onDragEnd,
}: {
  readonly label: string;
  readonly valueText?: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  /** Extend the pointer surface across the full height of a custom track. */
  readonly surface?: boolean;
  readonly tone?: "run";
  readonly disabled?: boolean;
  readonly style?: StyleXStyles;
  /** What has the focus. */
  readonly inputRef?: Ref<HTMLInputElement>;
  onKeyDown?(event: BaseUIEvent<React.KeyboardEvent<HTMLInputElement>>): void;
  onChange(value: number): void;
  onDragStart?(): void;
  onDragEnd?(): void;
}) {
  const dragSessionRef = useRef<{ settle: () => void; detach: () => void } | null>(null);
  const onDragEndRef = useRef(onDragEnd);
  onDragEndRef.current = onDragEnd;

  useEffect(() => () => dragSessionRef.current?.detach(), []);

  useEffect(() => {
    if (disabled) dragSessionRef.current?.settle();
  }, [disabled]);

  const handleControlPointerDownCapture = (event: ReactPointerEvent<HTMLElement>) => {
    if (disabled || event.defaultPrevented || event.button !== 0 || (!onDragStart && !onDragEnd)) {
      return;
    }
    dragSessionRef.current?.settle();
    const pointerId = event.pointerId;
    const doc = event.currentTarget.ownerDocument;
    const win = doc.defaultView;
    let settled = false;
    const detach = () => {
      doc.removeEventListener("pointerup", onPointerDone, true);
      doc.removeEventListener("pointercancel", onPointerDone, true);
      win?.removeEventListener("blur", settle);
      if (dragSessionRef.current?.detach === detach) {
        dragSessionRef.current = null;
      }
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      detach();
      onDragEndRef.current?.();
    };
    const onPointerDone = (doneEvent: PointerEvent) => {
      if (doneEvent.pointerId === pointerId) settle();
    };
    dragSessionRef.current = { settle, detach };
    doc.addEventListener("pointerup", onPointerDone, true);
    doc.addEventListener("pointercancel", onPointerDone, true);
    win?.addEventListener("blur", settle);
    onDragStart?.();
  };

  return (
    <Base.Root
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      thumbAlignment="edge"
      data-window-no-drag=""
      onValueChange={(next) => onChange(next as number)}
      {...stylex.props(disabled && styles.disabled, style)}
    >
      <Base.Control
        onPointerDownCapture={handleControlPointerDownCapture}
        {...stylex.props(styles.control, surface && styles.surface)}
      >
        <Base.Track {...stylex.props(styles.track)}>
          <Base.Indicator {...stylex.props(styles.filled, tone && styles[tone])} />
          <Base.Thumb
            inputRef={inputRef}
            onKeyDown={onKeyDown}
            aria-label={label}
            aria-valuetext={valueText}
            {...stylex.props(styles.thumb, tone && styles[tone])}
          />
        </Base.Track>
      </Base.Control>
    </Base.Root>
  );
}
