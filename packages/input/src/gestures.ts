import { angleDelta, detAtan2, detHypot } from "@takten/math";
import type { PointerInputEvent } from "@takten/platform";

import type { JoystickDef } from "./touch";

/** Times are simulation steps, distances canvas CSS px. */
export type GestureDef =
  | {
      readonly kind: "gesture";
      readonly gesture: "tap";
      readonly fingers: number;
      /** 2 for a double tap. The first tap of one is also a tap for an action with `count: 1`. */
      readonly count: number;
      readonly maxSteps: number;
      /** Most steps from one tap to the next. */
      readonly interval: number;
      readonly slop: number;
      /** Only the finger on this stick counts, instead of those that are on no control. */
      readonly on?: JoystickDef;
    }
  | {
      readonly kind: "gesture";
      readonly gesture: "longPress";
      readonly steps: number;
      readonly slop: number;
    }
  | {
      readonly kind: "gesture";
      readonly gesture: "swipe";
      readonly minDistance: number;
      readonly maxSteps: number;
      /** Only the finger on this stick counts: a flick. */
      readonly on?: JoystickDef;
    }
  | { readonly kind: "gesture"; readonly gesture: "pinch"; readonly threshold: number }
  /** Threshold in radians. */
  | { readonly kind: "gesture"; readonly gesture: "rotate"; readonly threshold: number };

type Options<G extends GestureDef["gesture"]> = Partial<
  Omit<Extract<GestureDef, { readonly gesture: G }>, "kind" | "gesture">
>;

export const tap = (o: Options<"tap"> = {}): GestureDef => ({
  kind: "gesture",
  gesture: "tap",
  fingers: 1,
  count: 1,
  maxSteps: 15,
  interval: 18,
  slop: 12,
  ...o,
});
export const doubleTap = (o: Omit<Options<"tap">, "count"> = {}): GestureDef =>
  tap({ ...o, count: 2 });
export const longPress = (o: Options<"longPress"> = {}): GestureDef => ({
  kind: "gesture",
  gesture: "longPress",
  steps: 30,
  slop: 12,
  ...o,
});
export const swipe = (o: Options<"swipe"> = {}): GestureDef => ({
  kind: "gesture",
  gesture: "swipe",
  minDistance: 48,
  maxSteps: 20,
  ...o,
});
export const pinch = (o: Options<"pinch"> = {}): GestureDef => ({
  kind: "gesture",
  gesture: "pinch",
  threshold: 10,
  ...o,
});
export const rotate = (o: Options<"rotate"> = {}): GestureDef => ({
  kind: "gesture",
  gesture: "rotate",
  threshold: 0.1,
  ...o,
});

/** What one gesture did in one step. */
export interface GestureSample {
  held: boolean;
  began: boolean;
  ended: boolean;
  /** Where: the finger, or the middle between the fingers. */
  x: number;
  y: number;
  /** Swipe: the way it went in px. Pinch: scale change of this step in `dx`. Rotate: radians turned in `dx`. */
  dx: number;
  dy: number;
  /** Long press: steps held so far, at most `steps`. It is sampled so that `holdInput` can go on counting. */
  progress: number;
}

interface Finger {
  readonly device: "mouse" | "touch";
  readonly startX: number;
  readonly startY: number;
  x: number;
  y: number;
}

/** Steps without a zoom of the trackpad after which its pinch is over: it does not say so itself. */
const ZOOM_PAUSE = 6;

/** Recognizes one gesture action from the touches it is given. Lives outside the Arena. */
export class GestureRecognizer {
  private readonly fingers = new Map<number, Finger>();
  /** Since the first finger landed on an empty screen. */
  private startStep = 0;
  private mostFingers = 0;
  private moved = false;
  private taps = 0;
  private lastTap = { step: 0, x: 0, y: 0 };
  private lastTapDevice: "mouse" | "touch" | undefined;
  private progress = 0;
  /** Distance and angle between the first two fingers. */
  private span = 0;
  private angle = 0;
  /** Change since they landed, until it passes the threshold. */
  private pending = 0;
  private held = false;
  private began = false;
  private ended = false;
  private x = 0;
  private y = 0;
  private dx: number;
  private dy = 0;
  /** Steps left until a pinch on a trackpad is over, 0 when there is none. */
  private zooming = 0;

  constructor(private readonly def: GestureDef) {
    this.dx = this.rest;
  }

  /** The stick it belongs to. */
  get on(): JoystickDef | undefined {
    return "on" in this.def ? this.def.on : undefined;
  }

  /** `step` is the one that will sample this event. */
  handle(e: PointerInputEvent, step: number): void {
    if (e.type === "pointerdown") {
      // Only the primary mouse button makes gestures.
      if ((e.buttons & 1) === 0) return;
      if (this.fingers.size === 0) {
        this.startStep = step;
        this.mostFingers = 0;
        this.moved = false;
        this.progress = 0;
      }
      const device = e.pointerType === "touch" ? "touch" : "mouse";
      this.fingers.set(e.id, { device, startX: e.x, startY: e.y, x: e.x, y: e.y });
      this.mostFingers = Math.max(this.mostFingers, this.fingers.size);
      this.measure(true);
      return;
    }
    const finger = this.fingers.get(e.id);
    if (!finger) return;
    // A cancelled touch reports no meaningful position.
    if (e.type !== "pointercancel") {
      finger.x = e.x;
      finger.y = e.y;
      const slop = "slop" in this.def ? this.def.slop : Infinity;
      if (detHypot(e.x - finger.startX, e.y - finger.startY) > slop) this.moved = true;
      this.measure(false);
    }
    if (e.type === "pointermove") return;
    this.fingers.delete(e.id);
    if (e.type === "pointercancel") this.moved = true;
    else this.lift(finger, step);
    this.measure(true);
    if (this.held && this.fingers.size < (this.twoFingers ? 2 : 1)) this.end();
  }

  /** Two fingers on a trackpad, which are no pointers. */
  zoom(e: { readonly x: number; readonly y: number; readonly scale: number }): void {
    if (this.def.gesture !== "pinch" || this.fingers.size > 0) return;
    if (!this.held) this.begin();
    this.zooming = ZOOM_PAUSE;
    this.x = e.x;
    this.y = e.y;
    this.dx *= e.scale;
  }

  /** Focus was lost. */
  cancel(): void {
    this.fingers.clear();
    this.taps = 0;
    this.lastTapDevice = undefined;
    if (this.held) this.end();
  }

  /** Releases active pointers and pending gesture state belonging to `device` without disturbing other devices. */
  cancelDevice(device: "mouse" | "touch"): void {
    let removed = false;
    for (const [id, finger] of this.fingers) {
      if (finger.device !== device) continue;
      this.fingers.delete(id);
      removed = true;
    }
    if (this.lastTapDevice === device) {
      this.taps = 0;
      this.lastTapDevice = undefined;
    }
    if (removed) {
      this.moved = true;
      this.measure(true);
    }
    if (device === "mouse" && this.zooming > 0) {
      this.zooming = 0;
      if (this.held && this.fingers.size === 0) this.end();
      return;
    }
    if (this.held && this.zooming === 0 && this.fingers.size < (this.twoFingers ? 2 : 1)) {
      this.end();
    }
  }

  /** Forgets what no step has seen yet. A gesture that is still held goes on. */
  discard(): void {
    this.began = false;
    this.ended = false;
    this.taps = 0;
    this.dx = this.rest;
    this.dy = 0;
  }

  /** Both readers evaluate the next gesture step. Only a fixed sample commits it. */
  sample(out: GestureSample, consume = true): void {
    let { progress, held, began, ended, zooming, x, y } = this;
    const { def } = this;
    const counting = def.gesture === "longPress" && !held && this.fingers.size === 1;
    if (counting) {
      if (!this.moved && this.mostFingers === 1 && progress < def.steps) {
        if (++progress === def.steps) held = began = true;
      } else progress = 0;
    }
    if (zooming > 0 && --zooming === 0) {
      held = false;
      ended = true;
      progress = 0;
    }
    if (held || (counting && progress)) {
      const [first, second] = this.fingers.values();
      if (first) {
        const other = this.twoFingers && second ? second : first;
        x = (first.x + other.x) / 2;
        y = (first.y + other.y) / 2;
      }
    }
    out.held = held;
    out.began = began;
    out.ended = ended;
    out.x = x;
    out.y = y;
    out.dx = this.dx;
    out.dy = this.dy;
    out.progress = this.fingers.size === 1 ? progress : 0;
    if (!consume) return;
    this.progress = progress;
    this.held = held;
    this.zooming = zooming;
    this.x = x;
    this.y = y;
    this.began = false;
    this.ended = false;
    this.dx = this.rest;
    this.dy = 0;
  }

  private get twoFingers(): boolean {
    return this.def.gesture === "pinch" || this.def.gesture === "rotate";
  }

  /** `dx` of a step in which nothing changes. */
  private get rest(): number {
    return this.def.gesture === "pinch" ? 1 : 0;
  }

  private begin(): void {
    this.held = true;
    this.began = true;
  }

  private end(): void {
    this.held = false;
    this.ended = true;
    this.progress = 0;
    this.zooming = 0;
  }

  /** A gesture that is over as soon as it is recognized. */
  private fire(x: number, y: number): void {
    this.began = true;
    this.ended = true;
    this.x = x;
    this.y = y;
  }

  private lift(finger: Finger, step: number): void {
    const { def } = this;
    if (this.fingers.size > 0) return;
    const steps = step - this.startStep;
    if (def.gesture === "swipe") {
      const dx = finger.x - finger.startX;
      const dy = finger.y - finger.startY;
      if (this.mostFingers !== 1 || steps > def.maxSteps) return;
      if (detHypot(dx, dy) < def.minDistance) return;
      this.fire(finger.startX, finger.startY);
      this.dx = dx;
      this.dy = dy;
    } else if (def.gesture === "tap") {
      if (this.moved || this.mostFingers !== def.fingers || steps > def.maxSteps) {
        this.taps = 0;
        return;
      }
      const { lastTap } = this;
      const near = detHypot(finger.x - lastTap.x, finger.y - lastTap.y) <= def.slop * 2;
      this.taps =
        near && this.lastTapDevice === finger.device && step - lastTap.step <= def.interval
          ? this.taps + 1
          : 1;
      this.lastTap = { step, x: finger.x, y: finger.y };
      this.lastTapDevice = finger.device;
      if (this.taps < def.count) return;
      this.taps = 0;
      this.fire(finger.x, finger.y);
    }
  }

  /** Follows the first two fingers. After one landed or left, only the new starting point is taken. */
  private measure(restart: boolean): void {
    const { def } = this;
    if (def.gesture !== "pinch" && def.gesture !== "rotate") return;
    const [a, b] = this.fingers.values();
    if (!a || !b) return;
    const span = Math.max(1, detHypot(b.x - a.x, b.y - a.y));
    const angle = detAtan2(b.y - a.y, b.x - a.x);
    if (restart) this.pending = 0;
    else {
      const turned = angleDelta(this.angle, angle);
      if (!this.held) {
        this.pending += def.gesture === "pinch" ? span - this.span : turned;
        // The change up to the threshold is left out, so the view does not jump.
        if (Math.abs(this.pending) >= def.threshold) this.begin();
      } else if (def.gesture === "pinch") this.dx *= span / this.span;
      else this.dx += turned;
    }
    this.span = span;
    this.angle = angle;
  }
}
