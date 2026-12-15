import { v2 } from "@takten/math";

/** A finger that rested this long before letting go does not throw anything. */
const REST = 0.08;

/** How fast a finger moves along one axis, without the jitter of single events. */
export class Speed {
  value = 0;
  private position = 0;
  private time = 0;

  start(position: number, time: number): void {
    this.value = 0;
    this.position = position;
    this.time = time;
  }

  move(position: number, time: number): void {
    const dt = time - this.time;
    if (dt <= 0) return;
    this.value = v2.lerpScalar(this.value, (position - this.position) / dt, 0.6);
    this.position = position;
    this.time = time;
  }

  end(time: number): number {
    if (time - this.time > REST) this.value = 0;
    return this.value;
  }
}
