import { v2 } from "@takten/math";
import type { PointerInputEvent } from "@takten/platform";

import { applyDeadzone, clampLength, ZERO, type Vec } from "./stick";
import { placeOn, shapeOf, type JoystickDef, type Surface, type TouchLayout } from "./touch";

/** What a UI needs to draw the stick. Positions are canvas CSS px. */
export interface JoystickState {
  /** A finger is on it. */
  readonly active: boolean;
  /** Always true for a fixed stick; a floating one is only there while it is active. */
  readonly visible: boolean;
  /** Centre of the base. */
  readonly base: Vec;
  /** Centre of the knob, at most `radius` from the base. */
  readonly knob: Vec;
  /** Output after the dead zone, length <= 1. */
  readonly value: Vec;
  /** Finger travel for full deflection and opacity, as the player wants them. */
  readonly radius: number;
  readonly opacity: number;
}

type Push = Omit<JoystickState, "radius" | "opacity">;

const IDLE: Push = {
  active: false,
  visible: false,
  base: ZERO,
  knob: ZERO,
  value: ZERO,
};

export class Joystick {
  private current: Push = IDLE;
  private pointerId: number | undefined;

  constructor(
    private readonly def: JoystickDef,
    private readonly layout: () => TouchLayout,
  ) {}

  state(canvas: Surface): JoystickState {
    const { radius } = this;
    const { opacity } = this.layout();
    const base = this.current.active ? undefined : this.place(canvas);
    if (!base) return { ...this.current, radius, opacity };
    return { active: false, visible: true, base, knob: base, value: ZERO, radius, opacity };
  }

  private get radius(): number {
    return this.def.radius * this.layout().scale;
  }

  /** Centre of a fixed stick. */
  private place(canvas: Surface): Vec | undefined {
    const { place } = this.def;
    const { offset = place?.offset } = this.layout();
    return (
      place &&
      offset &&
      placeOn(canvas, { anchor: place.anchor, offset }, shapeOf(this.def, this.layout().scale))
    );
  }

  get value(): Vec {
    return this.current.value;
  }

  /** Returns whether the event belongs to this stick, in which case nothing else should use it. */
  handle(e: PointerInputEvent, canvas: Surface): boolean {
    if (e.type === "pointerdown") {
      if (this.pointerId !== undefined || e.pointerType !== "touch") return false;
      const base = this.baseFor(e, canvas);
      if (!base) return false;
      this.pointerId = e.id;
      this.move(base, e);
      return true;
    }
    if (e.id !== this.pointerId) return false;
    if (e.type === "pointermove") this.move(this.current.base, e);
    else this.release();
    return true;
  }

  release(): void {
    this.pointerId = undefined;
    this.current = IDLE;
  }

  private baseFor(e: PointerInputEvent, canvas: Surface): Vec | undefined {
    const { region } = this.def;
    const base = this.place(canvas);
    if (base) return v2.length(v2.sub(v2.vec2(), e, base)) <= this.radius ? base : undefined;
    const u = e.x / canvas.width - region.x;
    const v = e.y / canvas.height - region.y;
    return u >= 0 && u < region.width && v >= 0 && v < region.height ? e : undefined;
  }

  private move(base: Vec, finger: Vec): void {
    const { deadzone, follow } = this.def;
    const { radius } = this;
    const pull = v2.sub(v2.vec2(), finger, base);
    const push = clampLength(v2.scale(pull, pull, 1 / radius));
    const knob = v2.add(v2.vec2(), base, v2.scale(v2.vec2(), push, radius));
    // Following moves the base by exactly what the finger overshot.
    const shift = follow ? v2.sub(v2.vec2(), finger, knob) : ZERO;
    this.current = {
      active: true,
      visible: true,
      base: v2.add(v2.vec2(), base, shift),
      knob: v2.add(v2.vec2(), knob, shift),
      value: applyDeadzone(push, deadzone),
    };
  }
}
