import { detAtan2, detHypot } from "@takten/math";

import { clampLength, ZERO, type Vec } from "./stick";

/** Share of a new reading: on mini games the player's shaking is in it. */
const FOLLOW = 0.25;

/** How far the device is tilted from how it was held at first, in radians: x to the right, y towards the player. */
export class Tilt {
  private now: Vec | undefined;
  private level: Vec = ZERO;

  /** `gravity` in g and in the axes of the picture: x right, y down, z into the screen. */
  handle({ x, y, z }: { readonly x: number; readonly y: number; readonly z: number }): void {
    const roll = detAtan2(x, detHypot(y, z));
    const pitch = detAtan2(y, z);
    if (!this.now) {
      this.now = { x: roll, y: pitch };
      this.center();
      return;
    }
    const { now } = this;
    this.now = { x: now.x + (roll - now.x) * FOLLOW, y: now.y + (pitch - now.y) * FOLLOW };
  }

  /** How it is held now counts as level from here on. */
  center(): void {
    this.level = this.now ?? ZERO;
  }

  /** As a stick, pushed all the way at `full` radians. */
  value(full: number): Vec {
    if (!this.now) return ZERO;
    const { now, level } = this;
    return clampLength({ x: (now.x - level.x) / full, y: (now.y - level.y) / full });
  }
}
