/** An event of at least this many CSS px is a notch of a mouse wheel: browsers send 48 to 120 for one. */
const COARSE = 40;
/** What one notch is taken for in a larger event, and what the small steps of a trackpad add up to. */
const NOTCH = 100;

/** Turns wheel events into notches, one press each. */
export class WheelNotches {
  private rest = 0;

  /** Notches that this event completes; negative is up. */
  add(dy: number): number {
    if (Math.abs(dy) >= COARSE) {
      this.rest = 0;
      return Math.sign(dy) * Math.max(1, Math.round(Math.abs(dy) / NOTCH));
    }
    this.rest = this.rest * dy < 0 ? dy : this.rest + dy;
    if (Math.abs(this.rest) < NOTCH) return 0;
    this.rest = 0;
    return Math.sign(dy);
  }
}
