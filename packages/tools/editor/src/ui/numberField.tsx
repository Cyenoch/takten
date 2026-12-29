import * as stylex from "@stylexjs/stylex";
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type MouseEventHandler,
  type PointerEvent,
} from "react";
import { flushSync } from "react-dom";

import { evaluateExpression } from "./expression";
import { FieldLabel } from "./field";
import { numberArrowSign } from "./formValidation";
import { useHeldKey } from "./held";
import { DraftRevision, TextInput, useDraft } from "./input";
import { shared } from "./shared";
import { color, size, space } from "./tokens.stylex";

const styles = stylex.create({
  labelWrap: { display: "grid", minWidth: 0 },
  axis: { position: "relative", display: "flex", minWidth: 0 },
  axisName: {
    position: "absolute",
    insetInlineStart: 0,
    zIndex: 1,
    display: "grid",
    placeItems: "center",
    width: 18,
    height: "100%",
    color: { default: color.muted, ":hover": color.ink },
    cursor: "ew-resize",
    touchAction: "none",
    userSelect: "none",
  },
  still: { cursor: "default" },
  axisInput: { paddingInlineStart: 18, paddingInlineEnd: space.xs },
  /** Taken from the other axis while all digits are typed into. */
  wide: (width: number) => ({ minWidth: width }),
  unitBox: { position: "relative", display: "flex", alignItems: "center", minWidth: 0 },
  unitInput: (unitChars: number) => ({
    paddingInlineEnd: Math.max(22, unitChars * 7 + 12),
  }),
  unitSuffix: {
    position: "absolute",
    insetInlineEnd: space.m,
    color: color.muted,
    fontSize: size.small,
    lineHeight: 1,
    whiteSpace: "nowrap",
    pointerEvents: "none",
    userSelect: "none",
  },
});

/** A change that goes through many values and is one step in the history. */
export interface Drag<T> {
  update(value: T): void;
  commit(): void;
  /** Takes everything back. */
  bail(): void;
}

/** An immediate change to a local control. Cancelling restores the value at pointer-down. */
export function dragValue<T>(value: T, update: (next: T) => void): Drag<T> {
  return { update, commit() {}, bail: () => update(value) };
}

interface WantedLock {
  readonly token: number;
  readonly element: HTMLElement;
  acquired: boolean;
  readonly onLost: () => void;
}

/**
 * Single-owner per-document pointer-lock coordinator.
 * Keeps `pointerlockchange` / `pointerlockerror` armed across `void` and Promise requests
 * so late grants after gesture end exit cleanly and stale completions never disturb newer locks.
 */
class PointerLockCoordinator {
  private tokenSeq = 0;
  private wanted: WantedLock | null = null;
  private inFlightVoid: { readonly token: number; readonly element: HTMLElement } | null = null;
  private readonly pendingPromises = new Set<number>();
  private listening: AbortController | null = null;

  constructor(private readonly doc: Document) {}

  private ensureListeners() {
    if (this.listening) return;
    const ctrl = new AbortController();
    this.listening = ctrl;
    this.doc.addEventListener("pointerlockchange", this.onLockChange, { signal: ctrl.signal });
    this.doc.addEventListener("pointerlockerror", this.onLockError, { signal: ctrl.signal });
  }

  private cleanupIfIdle() {
    if (
      this.wanted === null &&
      this.inFlightVoid === null &&
      this.pendingPromises.size === 0 &&
      this.listening
    ) {
      this.listening.abort();
      this.listening = null;
    }
  }

  private safeExit() {
    try {
      if (this.doc.pointerLockElement) {
        this.doc.exitPointerLock?.();
      }
    } catch {
      // Ignore environments where pointer lock exit is unavailable.
    }
  }

  private onLockChange = () => {
    const settledVoid = this.inFlightVoid;
    this.inFlightVoid = null;
    const currentLock = this.doc.pointerLockElement;
    const wanted = this.wanted;
    if (
      settledVoid !== null &&
      currentLock === settledVoid.element &&
      (wanted === null || wanted.element !== settledVoid.element)
    ) {
      this.safeExit();
      this.cleanupIfIdle();
      return;
    }
    if (!wanted) {
      if (currentLock) this.safeExit();
      this.cleanupIfIdle();
      return;
    }
    if (currentLock === wanted.element) {
      wanted.acquired = true;
      return;
    }
    if (wanted.acquired) {
      this.wanted = null;
      this.cleanupIfIdle();
      wanted.onLost();
      return;
    }
    this.cleanupIfIdle();
  };

  private onLockError = () => {
    this.inFlightVoid = null;
    this.cleanupIfIdle();
  };

  acquire(element: HTMLElement, onLost: () => void): number | null {
    if (typeof element.requestPointerLock !== "function") return null;
    // Serialize event-based (`void`) requests per Document: fall back to pointer capture while one is in flight.
    if (this.inFlightVoid !== null) {
      this.wanted = null;
      return null;
    }
    const token = ++this.tokenSeq;
    const alreadyLocked = this.doc.pointerLockElement === element;
    this.wanted = {
      token,
      element,
      acquired: alreadyLocked,
      onLost,
    };
    this.ensureListeners();

    try {
      const result = element.requestPointerLock() as unknown;
      if (result && typeof (result as Promise<unknown>).then === "function") {
        if (this.doc.pointerLockElement === element && this.wanted?.token === token) {
          this.wanted.acquired = true;
        }
        this.pendingPromises.add(token);
        (result as Promise<unknown>).then(
          () => {
            this.pendingPromises.delete(token);
            if (this.wanted?.token === token) {
              if (this.doc.pointerLockElement === element) {
                this.wanted.acquired = true;
              }
              return;
            }
            if (this.wanted === null && this.doc.pointerLockElement === element) {
              this.safeExit();
            }
            this.cleanupIfIdle();
          },
          () => {
            this.pendingPromises.delete(token);
            this.cleanupIfIdle();
          },
        );
      } else if (this.doc.pointerLockElement === element && this.wanted?.token === token) {
        this.wanted.acquired = true;
      } else {
        this.inFlightVoid = { token, element };
      }
      return token;
    } catch {
      if (this.wanted?.token === token) {
        this.wanted = null;
      }
      this.cleanupIfIdle();
      return null;
    }
  }

  release(token: number | null) {
    if (token === null) return;
    if (this.wanted?.token !== token) return;
    const element = this.wanted.element;
    this.wanted = null;
    if (this.doc.pointerLockElement === element) {
      this.safeExit();
    }
    this.cleanupIfIdle();
  }
}

const lockCoordinators = new WeakMap<Document, PointerLockCoordinator>();

function coordinatorFor(doc: Document): PointerLockCoordinator {
  let coordinator = lockCoordinators.get(doc);
  if (!coordinator) {
    coordinator = new PointerLockCoordinator(doc);
    lockCoordinators.set(doc, coordinator);
  }
  return coordinator;
}

type ScrubGesture =
  | { readonly kind: "idle" }
  | {
      readonly kind: "pressed";
      readonly gestureId: number;
      readonly pointerId: number;
      readonly target: HTMLElement;
      readonly from: number;
      lastX: number;
      travel: number;
      readonly listening: AbortController;
    }
  | {
      readonly kind: "scrubbing";
      readonly gestureId: number;
      readonly pointerId: number;
      readonly target: HTMLElement;
      readonly from: number;
      lastX: number;
      value: number;
      readonly drag: Drag<number>;
      readonly listening: AbortController;
      lockToken: number | null;
    };

/** Pixels the pointer has to move before a press on a label becomes a drag. */
const DRAG_START = 3;

/** Four decimals are enough to read, and the degrees of an angle need only two. */
const mostDigits = (scale: number) => (scale === 1 ? 4 : 2);
/** While it is typed into: all that is kept of a number, and degrees to a ten-thousandth. */
const allDigits = (scale: number) => (scale === 1 ? 6 : 4);

const shownNumber = (value: number | undefined, scale: number, digits = mostDigits(scale)) =>
  value === undefined ? "" : String(Number((value * scale).toFixed(digits)));

interface Room {
  readonly width: number;
  readonly padding: number;
  readonly font: string;
}

let measuring: CanvasRenderingContext2D | null = null;

/** Digits as wide as a 0, like the numbers of the editor. */
function textWidth(text: string, font: string): number {
  measuring ??= document.createElement("canvas").getContext("2d");
  if (!measuring) throw new Error("[editor] no 2D canvas to measure text with");
  measuring.font = font;
  return measuring.measureText(text.replaceAll(/\d/g, "0")).width;
}

/** The canvas does not know tabular digits, which are a little wider than its 0. */
const SPARE = 2;

/** As many decimals as fit, at least one. Only for showing: the value stays as it is. */
function fittedNumber(value: number, scale: number, room: Room): string {
  for (let digits = mostDigits(scale); digits > 1; digits--) {
    const text = shownNumber(value, scale, digits);
    if (textWidth(text, room.font) + SPARE <= room.width) return text;
  }
  return shownNumber(value, scale, 1);
}

/** The width for text inside an element, whenever it changes. */
function useRoom() {
  const [room, setRoom] = useState<Room | null>(null);
  const ref = useCallback((element: HTMLElement) => {
    const observer = new ResizeObserver(([entry]) => {
      const style = getComputedStyle(element);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      // Native inputs can report clientWidth without their padding. Measure the content box directly.
      const width = entry!.contentRect.width;
      const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      setRoom((was) =>
        was?.width === width && was.padding === padding && was.font === font
          ? was
          : { width, padding, font },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { room, ref };
}

/** The width of an input with this text, or null without a room. */
const typedWidth = (room: Room | null, text: string) =>
  room && Math.ceil(textWidth(text, room.font) + SPARE + room.padding);

export interface NumberProps {
  /** A provisional document gesture needs an explicit pointer-up to commit. */
  readonly cancelOnCaptureLoss?: boolean;
  readonly label: string;
  /** Undefined shows the placeholder, e.g. for several values at once. */
  readonly value: number | undefined;
  readonly min: number;
  readonly max: number;
  /** For one pixel and one press of an arrow key. With Shift it is ten times as much, with Alt a tenth. */
  readonly step: number;
  readonly integer?: boolean;
  /** What people see is the value times this, e.g. degrees for radians. */
  readonly scale?: number;
  /** Stands with the label, so that it never takes the place of a digit. It may be typed too. */
  readonly unit?: string;
  readonly placeholder?: string | undefined;
  readonly readOnly?: boolean;
  readonly defaultValue?: number | undefined;
  onChange(value: number): void;
  onDrag(): Drag<number>;
  onReset?: (() => void) | undefined;
}

/** Its name can be dragged to change it. The input takes calculations, and the arrow keys. */
function useNumber({
  cancelOnCaptureLoss = false,
  label,
  value,
  min,
  max,
  step,
  integer = false,
  scale = 1,
  unit = "",
  placeholder,
  readOnly = false,
  defaultValue,
  onChange,
  onDrag,
  onReset,
}: NumberProps) {
  const gestureRef = useRef<ScrubGesture>({ kind: "idle" });
  const nextGestureIdRef = useRef(0);
  const clamp = (next: number) => Math.min(max, Math.max(min, next));
  // Dragging in steps of 0.1 must not give 0.30000000000000004.
  const tidy = (next: number) => {
    const inside = clamp(next);
    return integer ? Math.round(inside) : Number(inside.toFixed(scale === 1 ? 6 : 9));
  };
  const currentShown = value !== undefined && Number.isFinite(value) ? value * scale : undefined;
  const numberIn = (text: string): number | null => {
    const cleaned = unit === "" ? text : text.replaceAll(unit, "");
    const raw = evaluateExpression(cleaned, currentShown);
    return raw === null ? null : raw / scale;
  };

  const commit = (text: string) => {
    const next = numberIn(text);
    if (next === null) return;
    const tidied = tidy(next);
    if (tidied !== value) onChange(tidied);
  };
  /** While it has the focus it shows all digits. */
  const [isFocused, setFocused] = useState(false);
  const digits = isFocused ? allDigits(scale) : mostDigits(scale);
  const { text, discard, input } = useDraft(shownNumber(value, scale, digits), commit);
  const held = useHeldKey(onDrag);
  const { room, ref } = useRoom();
  const isShort = !isFocused && text === null && room !== null && value !== undefined;
  const typed = typedWidth(isFocused ? room : null, input.value);

  const settle = useCallback((shouldCommit: boolean) => {
    const gesture = gestureRef.current;
    if (gesture.kind === "idle") return;
    gestureRef.current = { kind: "idle" };
    gesture.listening.abort();
    try {
      if (gesture.target.hasPointerCapture?.(gesture.pointerId)) {
        gesture.target.releasePointerCapture?.(gesture.pointerId);
      }
    } catch {
      // Ignore capture release failures on synthetic or detached targets.
    }
    if (gesture.kind === "scrubbing") {
      coordinatorFor(gesture.target.ownerDocument).release(gesture.lockToken);
      if (shouldCommit) gesture.drag.commit();
      else gesture.drag.bail();
    }
  }, []);

  // Pointer-down captures the starting value before the drag threshold is reached.
  const revision = useContext(DraftRevision);
  useLayoutEffect(() => () => settle(false), [revision, settle]);

  const down = (event: PointerEvent<HTMLElement>) => {
    if (readOnly || event.button !== 0 || event.detail >= 2 || gestureRef.current.kind !== "idle") {
      return;
    }
    const { pointerId, clientX, currentTarget: target } = event;
    const gestureId = ++nextGestureIdRef.current;
    const listening = new AbortController();
    const doc = target.ownerDocument;

    const onEscape = (key: globalThis.KeyboardEvent) => {
      if (key.key !== "Escape") return;
      const active = gestureRef.current;
      if (active.kind === "idle" || active.gestureId !== gestureId) return;
      key.preventDefault();
      key.stopPropagation();
      settle(false);
    };
    const onLostCapture = () => {
      const active = gestureRef.current;
      if (active.kind === "idle" || active.gestureId !== gestureId) return;
      settle(!cancelOnCaptureLoss);
    };
    const onWindowBlur = () => {
      const active = gestureRef.current;
      if (active.kind === "idle" || active.gestureId !== gestureId) return;
      settle(!cancelOnCaptureLoss);
    };

    // The label has no focus, so Escape and blur are observed on document and window.
    doc.addEventListener("keydown", onEscape, { capture: true, signal: listening.signal });
    target.addEventListener("lostpointercapture", onLostCapture, { signal: listening.signal });
    doc.defaultView?.addEventListener("blur", onWindowBlur, { signal: listening.signal });

    try {
      target.setPointerCapture?.(pointerId);
    } catch {
      // Ignore pointer capture failures on synthetic or unsupported targets.
    }
    gestureRef.current = {
      kind: "pressed",
      gestureId,
      pointerId,
      target,
      from: clamp(value ?? 0),
      lastX: clientX,
      travel: 0,
      listening,
    };
  };

  const move = (event: PointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (gesture.kind === "idle" || gesture.pointerId !== event.pointerId) return;
    const locked =
      gesture.kind === "scrubbing" &&
      gesture.target.ownerDocument.pointerLockElement === gesture.target;
    const dx = locked
      ? Number.isFinite(event.movementX)
        ? event.movementX
        : 0
      : Number.isFinite(event.clientX)
        ? event.clientX - gesture.lastX
        : 0;
    if (Number.isFinite(event.clientX)) gesture.lastX = event.clientX;
    if (dx === 0) return;

    const speed = event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
    if (gesture.kind === "pressed") {
      gesture.travel += dx;
      if (Math.abs(gesture.travel) < DRAG_START) return;
      const drag = onDrag();
      const nextValue = clamp(gesture.from + gesture.travel * step * speed);
      const scrubbing: ScrubGesture = {
        kind: "scrubbing",
        gestureId: gesture.gestureId,
        pointerId: gesture.pointerId,
        target: gesture.target,
        from: gesture.from,
        lastX: gesture.lastX,
        value: nextValue,
        drag,
        listening: gesture.listening,
        lockToken: null,
      };
      gestureRef.current = scrubbing;
      if (!cancelOnCaptureLoss) {
        scrubbing.lockToken = coordinatorFor(gesture.target.ownerDocument).acquire(
          gesture.target,
          () => settle(true),
        );
      }
      drag.update(tidy(nextValue));
      return;
    }

    gesture.value = clamp(gesture.value + dx * step * speed);
    gesture.drag.update(tidy(gesture.value));
  };

  const up = (shouldCommit: boolean) => (event: PointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (gesture.kind !== "idle" && gesture.pointerId === event.pointerId) settle(shouldCommit);
  };

  const reset = (event: MouseEvent<HTMLElement>) => {
    if (readOnly) return;
    event.preventDefault();
    settle(false);
    discard();
    if (onReset) {
      onReset();
      return;
    }
    if (defaultValue !== undefined && Number.isFinite(defaultValue)) {
      const next = tidy(defaultValue);
      if (next !== value) onChange(next);
    }
  };

  return {
    /** What all digits need while it has the focus. */
    typed,
    /** For the element with the name. */
    name: readOnly
      ? {}
      : {
          onPointerDown: down,
          onPointerMove: move,
          onPointerUp: up(true),
          onPointerCancel: up(false),
          onDoubleClick: reset,
        },
    input: {
      ...input,
      ref,
      value: isShort ? fittedNumber(value, scale, room) : input.value,
      label,
      invalid: text !== null && text.trim() !== "" && numberIn(text) === null,
      readOnly,
      placeholder,
      onFocus: (event: FocusEvent<HTMLInputElement>) => {
        flushSync(() => setFocused(true));
        event.currentTarget.select();
      },
      onBlur: () => {
        setFocused(false);
        held.end("commit");
        input.onBlur();
      },
      onKeyUp: held.release,
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "Escape" && held.end("bail")) return event.stopPropagation();
        input.onKeyDown(event);
        const sign = numberArrowSign(event, readOnly);
        if (sign === null) return;
        event.preventDefault();
        const speed = event.shiftKey ? 10 : event.altKey ? 0.1 : 1;
        const from = text === null ? value : (numberIn(text) ?? undefined);
        discard();
        if (from === undefined || !Number.isFinite(from)) return;
        held.press(event.key, value, from, (last) => tidy(last + sign * speed * step));
      },
    },
  };
}

/** The label and the input of a number, for a `FieldRow`. */
export function NumberField({
  hint,
  changed,
  unitPlacement = "label",
  ...props
}: NumberProps & {
  readonly hint?: string | undefined;
  readonly changed?: boolean | undefined;
  /** Render the unit after the label (`"label"`, default) or as a muted right-aligned suffix inside the input (`"input"`). */
  readonly unitPlacement?: "label" | "input" | undefined;
}) {
  const { name, input } = useNumber(props);
  const inlineUnit = unitPlacement === "input" && props.unit !== undefined && props.unit !== "";
  return (
    <>
      <span {...name} {...stylex.props(styles.labelWrap)}>
        <FieldLabel
          hint={hint}
          unit={inlineUnit ? undefined : props.unit}
          changed={changed}
          draggable={!props.readOnly}
        >
          {props.label}
        </FieldLabel>
      </span>
      {inlineUnit ? (
        <span {...stylex.props(styles.unitBox)}>
          <TextInput
            {...input}
            style={[shared.number, styles.unitInput(props.unit?.length ?? 0)]}
          />
          <span aria-hidden data-unit-suffix="" {...stylex.props(styles.unitSuffix)}>
            {props.unit}
          </span>
        </span>
      ) : (
        <TextInput {...input} style={shared.number} />
      )}
    </>
  );
}

/** One of several numbers on one line: its short name is inside of the input. */
export function AxisField({
  axis,
  onDoubleClick,
  ...props
}: NumberProps & {
  readonly axis: string;
  readonly onDoubleClick?: MouseEventHandler<HTMLElement> | undefined;
}) {
  const { name, input, typed } = useNumber(props);
  return (
    <span {...stylex.props(styles.axis, typed !== null && styles.wide(typed))}>
      <span
        {...name}
        onDoubleClick={
          onDoubleClick || name.onDoubleClick
            ? (event) => {
                onDoubleClick?.(event);
                name.onDoubleClick?.(event);
              }
            : undefined
        }
        aria-hidden
        {...stylex.props(styles.axisName, props.readOnly && styles.still)}
      >
        {axis}
      </span>
      <TextInput {...input} style={[shared.number, styles.axisInput]} />
    </span>
  );
}
