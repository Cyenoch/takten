import { TOUCHING, type ContactCache } from "./contactCache";
import type { ContactSolver } from "./solver";

export const NO_CONSTRAINT = -1;

/** The contacts of the running step, in the order of the cache; they replace it at the end. */
export class Contacts {
  readonly capacity: number;
  count = 0;
  readonly a: Uint32Array;
  readonly b: Uint32Array;
  readonly bodyA: Uint32Array;
  readonly bodyB: Uint32Array;
  readonly parts: Uint8Array;
  readonly flags: Uint8Array;
  /** Flags of the same pair in the previous step, 0 if it is new. */
  readonly before: Uint8Array;
  /** Index in the solver, or `NO_CONSTRAINT`. */
  readonly constraint: Int32Array;
  readonly hullA: Uint16Array;
  readonly hullB: Uint16Array;
  readonly nx: Float64Array;
  readonly ny: Float64Array;
  /** The deepest point. */
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly separation: Float64Array;
  /** Two per contact. */
  readonly ids: Uint8Array;
  /** The points of a row that the solver does not have, in the format of the cache. */
  private readonly points: Uint32Array;
  private readonly normalImpulse: Float32Array;
  private readonly tangentImpulse: Float32Array;
  /** Rows of the cache whose pair is gone. */
  readonly ended: number[] = [];

  constructor(capacity: number) {
    this.capacity = capacity;
    this.a = new Uint32Array(capacity);
    this.b = new Uint32Array(capacity);
    this.bodyA = new Uint32Array(capacity);
    this.bodyB = new Uint32Array(capacity);
    this.parts = new Uint8Array(capacity);
    this.flags = new Uint8Array(capacity);
    this.before = new Uint8Array(capacity);
    this.constraint = new Int32Array(capacity);
    this.hullA = new Uint16Array(capacity);
    this.hullB = new Uint16Array(capacity);
    this.nx = new Float64Array(capacity);
    this.ny = new Float64Array(capacity);
    this.x = new Float64Array(capacity);
    this.y = new Float64Array(capacity);
    this.separation = new Float64Array(capacity);
    this.ids = new Uint8Array(capacity * 2);
    this.points = new Uint32Array(capacity);
    this.normalImpulse = new Float32Array(capacity * 2);
    this.tangentImpulse = new Float32Array(capacity * 2);
  }

  clear(): void {
    this.count = 0;
    this.ended.length = 0;
  }

  add(): number {
    if (this.count === this.capacity) {
      throw new Error(
        `[physics2d] more than ${this.capacity} contacts at once; raise builtinPhysics2d({ maxContacts })`,
      );
    }
    this.constraint[this.count] = NO_CONSTRAINT;
    this.points[this.count] = 0;
    return this.count++;
  }

  /** Takes over a row of the cache of which neither side changed. */
  carry(cache: ContactCache, from: number): void {
    const row = this.add();
    this.a[row] = cache.a[from]!;
    this.b[row] = cache.b[from]!;
    this.bodyA[row] = cache.bodyA[from]!;
    this.bodyB[row] = cache.bodyB[from]!;
    this.parts[row] = cache.points[from]! >>> 24;
    this.flags[row] = cache.flags[from]!;
    this.before[row] = cache.flags[from]!;
    this.nx[row] = cache.nx[from]!;
    this.ny[row] = cache.ny[from]!;
    this.x[row] = cache.x[from]!;
    this.y[row] = cache.y[from]!;
    this.points[row] = cache.points[from]! & 0xffffff;
    for (let p = 0; p < 2; p++) {
      this.normalImpulse[2 * row + p] = cache.normalImpulse[2 * from + p]!;
      this.tangentImpulse[2 * row + p] = cache.tangentImpulse[2 * from + p]!;
    }
  }

  /** After solving: marks the contacts whose surfaces met. */
  findTouching(solver: ContactSolver): void {
    for (let row = 0; row < this.count; row++) {
      const con = this.constraint[row]!;
      if (con === NO_CONSTRAINT) continue;
      const n = solver.points[con]!;
      const met =
        solver.peakImpulse[2 * con]! > 0 || (n === 2 && solver.peakImpulse[2 * con + 1]! > 0);
      const touches = met || (n > 0 && this.separation[row]! <= 0);
      this.flags[row] = this.flags[row]! | (touches ? TOUCHING : this.before[row]! & TOUCHING);
    }
  }

  store(cache: ContactCache, solver: ContactSolver): void {
    cache.reset(this.count);
    for (let row = 0; row < this.count; row++) {
      const con = this.constraint[row]!;
      let points = this.points[row]!;
      if (con === NO_CONSTRAINT) {
        for (let p = 0; p < (points & 0xff); p++) {
          cache.normalImpulse[2 * row + p] = this.normalImpulse[2 * row + p]!;
          cache.tangentImpulse[2 * row + p] = this.tangentImpulse[2 * row + p]!;
        }
      } else {
        const n = solver.points[con]!;
        if (n > 0) {
          points = n | (this.ids[2 * row]! << 8) | (n === 2 ? this.ids[2 * row + 1]! << 16 : 0);
        }
        for (let p = 0; p < n; p++) {
          cache.normalImpulse[2 * row + p] = solver.normalImpulse[2 * con + p]!;
          cache.tangentImpulse[2 * row + p] = solver.tangentImpulse[2 * con + p]!;
        }
      }
      cache.a[row] = this.a[row]!;
      cache.b[row] = this.b[row]!;
      cache.bodyA[row] = this.bodyA[row]!;
      cache.bodyB[row] = this.bodyB[row]!;
      cache.flags[row] = this.flags[row]!;
      cache.points[row] = points | (this.parts[row]! << 24);
      cache.nx[row] = this.nx[row]!;
      cache.ny[row] = this.ny[row]!;
      cache.x[row] = this.x[row]!;
      cache.y[row] = this.y[row]!;
    }
  }
}
