import { JointKind } from "@takten/physics2d";

import type { Bodies } from "./bodies";
import { RIGID, type Softness } from "./softness";

/** Accumulated impulses, as they are kept in `Joint2D.state`. */
export const IMPULSES = 7;
/** Point constraint (x, y); across the axis (x) for prismatic and groove. */
const LINEAR_X = 0;
const LINEAR_Y = 1;
const ANGULAR = 2;
/** Along the free direction: spring (or the rod of a distance joint), limits, motor. */
const SPRING = 3;
const LOWER = 4;
const UPPER = 5;
const MOTOR = 6;

/** What a joint is set up with, from the component and the place of the bodies at the start of the step. */
export interface JointSetup {
  kind: number;
  a: number;
  b: number;
  /** Anchors in the world. */
  ax: number;
  ay: number;
  bx: number;
  by: number;
  /** Unit vector of the axis in the world. */
  axisX: number;
  axisY: number;
  /** Rotation of `b` relative to `a`, minus the rest angle. */
  angle: number;
  length: number;
  limited: boolean;
  lower: number;
  upper: number;
  motorSpeed: number;
  /** Strongest impulse of the motor in a substep; 0: no motor. */
  motorImpulse: number;
  /** Null without a spring. */
  spring: Softness | null;
}

/** One joint in the solver, in the same scheme as the contacts: soft with `push`, then exact without. */
export class JointConstraint {
  readonly impulse = new Float64Array(IMPULSES);
  /** Strongest impulses during the step. */
  peakForce = 0;
  peakTorque = 0;
  private s!: JointSetup;
  private h = 0;
  private stiff: Softness = RIGID;
  /** For a limit that is not reached yet: allows just the speed that gets there within the substep. */
  private ahead: Softness = RIGID;

  // Anchors relative to the centres of mass, at the start of the step and now.
  private ra0x = 0;
  private ra0y = 0;
  private rb0x = 0;
  private rb0y = 0;
  private rax = 0;
  private ray = 0;
  private rbx = 0;
  private rby = 0;
  /** From the anchor on `a` to the one on `b`. */
  private dx = 0;
  private dy = 0;
  private angle = 0;
  /** Direction of the row being solved, and its lever arms. */
  private ux = 0;
  private uy = 0;
  private ua = 0;
  private ub = 0;

  begin(bodies: Bodies, setup: JointSetup, h: number, stiff: Softness): void {
    const { a, b } = setup;
    this.s = setup;
    this.h = h;
    this.stiff = stiff;
    this.ahead = { biasRate: 1 / h, massScale: 1, impulseScale: 0 };
    this.peakForce = 0;
    this.peakTorque = 0;
    this.dropUnused();
    this.ra0x = setup.ax - bodies.x[a]!;
    this.ra0y = setup.ay - bodies.y[a]!;
    this.rb0x = setup.bx - bodies.x[b]!;
    this.rb0y = setup.by - bodies.y[b]!;
  }

  /** A row that is switched off must not push on with the impulse it had before. */
  private dropUnused(): void {
    const { impulse, s } = this;
    const { kind } = s;
    const rod = kind === JointKind.Distance && !s.limited;
    const point = kind === JointKind.Revolute || kind === JointKind.Weld;
    if (kind === JointKind.Distance) impulse[LINEAR_X] = 0;
    if (!point) impulse[LINEAR_Y] = 0;
    if (kind !== JointKind.Weld && kind !== JointKind.Prismatic) impulse[ANGULAR] = 0;
    if (kind === JointKind.Weld || !(s.spring || rod)) impulse[SPRING] = 0;
    if (kind === JointKind.Weld || !s.limited) {
      impulse[LOWER] = 0;
      impulse[UPPER] = 0;
    }
    if (!this.hasMotor) impulse[MOTOR] = 0;
  }

  private get hasMotor(): boolean {
    const { kind, motorImpulse } = this.s;
    return motorImpulse > 0 && kind !== JointKind.Distance && kind !== JointKind.Weld;
  }

  /** Where the bodies have moved to within the step. */
  private update(bodies: Bodies): void {
    const { s } = this;
    const { dc, ds, da, dx, dy } = bodies;
    const ac = dc[s.a]!;
    const as = ds[s.a]!;
    const bc = dc[s.b]!;
    const bs = ds[s.b]!;
    this.rax = ac * this.ra0x - as * this.ra0y;
    this.ray = as * this.ra0x + ac * this.ra0y;
    this.rbx = bc * this.rb0x - bs * this.rb0y;
    this.rby = bs * this.rb0x + bc * this.rb0y;
    this.dx = s.bx - s.ax + dx[s.b]! - dx[s.a]! + this.rbx - this.rb0x - this.rax + this.ra0x;
    this.dy = s.by - s.ay + dy[s.b]! - dy[s.a]! + this.rby - this.rb0y - this.ray + this.ra0y;
    this.angle = s.angle + da[s.b]! - da[s.a]!;
  }

  /** The axis (or the line between the anchors of a distance joint), turned along with `a`. */
  private aim(bodies: Bodies, across: boolean): void {
    const { s } = this;
    let x: number;
    let y: number;
    if (s.kind === JointKind.Distance) {
      const length = Math.sqrt(this.dx * this.dx + this.dy * this.dy);
      x = length > 1e-9 ? this.dx / length : 0;
      y = length > 1e-9 ? this.dy / length : -1;
    } else {
      const c = bodies.dc[s.a]!;
      const n = bodies.ds[s.a]!;
      x = c * s.axisX - n * s.axisY;
      y = n * s.axisX + c * s.axisY;
    }
    this.ux = across ? -y : x;
    this.uy = across ? x : y;
    this.ua = (this.rax + this.dx) * this.uy - (this.ray + this.dy) * this.ux;
    this.ub = this.rbx * this.uy - this.rby * this.ux;
  }

  private push(bodies: Bodies, px: number, py: number, la: number, lb: number): void {
    const { vx, vy, w, invMass, invInertia } = bodies;
    const { a, b } = this.s;
    vx[a] = vx[a]! - px * invMass[a]!;
    vy[a] = vy[a]! - py * invMass[a]!;
    w[a] = w[a]! - la * invInertia[a]!;
    vx[b] = vx[b]! + px * invMass[b]!;
    vy[b] = vy[b]! + py * invMass[b]!;
    w[b] = w[b]! + lb * invInertia[b]!;
  }

  private get slides(): boolean {
    return this.s.kind === JointKind.Prismatic || this.s.kind === JointKind.Groove;
  }

  /** Whether the spring and the limits act on the angle, and not along a line. */
  private get turns(): boolean {
    return this.s.kind === JointKind.Revolute;
  }

  warmStart(bodies: Bodies): void {
    const { impulse: i, s } = this;
    this.update(bodies);
    if (this.slides) {
      this.aim(bodies, true);
      const p = i[LINEAR_X]!;
      this.push(
        bodies,
        p * this.ux,
        p * this.uy,
        p * this.ua + i[ANGULAR]!,
        p * this.ub + i[ANGULAR]!,
      );
    } else if (s.kind !== JointKind.Distance) {
      const px = i[LINEAR_X]!;
      const py = i[LINEAR_Y]!;
      this.push(
        bodies,
        px,
        py,
        this.rax * py - this.ray * px + i[ANGULAR]!,
        this.rbx * py - this.rby * px + i[ANGULAR]!,
      );
    }
    const along = i[SPRING]! + i[LOWER]! - i[UPPER]!;
    if (this.turns) {
      this.push(bodies, 0, 0, along + i[MOTOR]!, along + i[MOTOR]!);
      return;
    }
    const turn = s.kind === JointKind.Groove ? i[MOTOR]! : 0;
    const p = along + (s.kind === JointKind.Prismatic ? i[MOTOR]! : 0);
    this.aim(bodies, false);
    this.push(bodies, p * this.ux, p * this.uy, p * this.ua + turn, p * this.ub + turn);
  }

  solve(bodies: Bodies, push: boolean): void {
    this.update(bodies);
    if (this.s.kind !== JointKind.Weld) this.solveFree(bodies, push);
    if (this.slides) this.solveAcross(bodies, push);
    else if (this.s.kind !== JointKind.Distance) this.solvePoint(bodies, push);
    if (push) this.measure();
  }

  /** Motor, spring and limits in the direction that the joint leaves free. */
  private solveFree(bodies: Bodies, push: boolean): void {
    const { s } = this;
    const { invMass, invInertia } = bodies;
    const inertia = invInertia[s.a]! + invInertia[s.b]!;
    const turnMass = inertia > 0 ? 1 / inertia : 0;
    this.aim(bodies, false);
    const k =
      invMass[s.a]! +
      invMass[s.b]! +
      invInertia[s.a]! * this.ua * this.ua +
      invInertia[s.b]! * this.ub * this.ub;
    const mass = this.turns ? turnMass : k > 0 ? 1 / k : 0;

    if (this.hasMotor) {
      const turn = this.turns || s.kind === JointKind.Groove;
      this.addMotor(bodies, turn, turn ? turnMass : mass);
    }
    const value = this.turns
      ? this.angle
      : s.kind === JointKind.Distance
        ? Math.sqrt(this.dx * this.dx + this.dy * this.dy)
        : this.dx * this.ux + this.dy * this.uy;
    if (s.spring) {
      const rest = s.kind === JointKind.Distance ? s.length : 0;
      this.addRow(bodies, SPRING, mass, value - rest, s.spring, false);
    } else if (s.kind === JointKind.Distance && !s.limited) {
      this.addRow(bodies, SPRING, mass, value - s.length, push ? this.stiff : RIGID, false);
    }
    if (!s.limited) return;
    this.addLimit(bodies, LOWER, mass, value - s.lower, push);
    this.addLimit(bodies, UPPER, mass, s.upper - value, push);
  }

  /** Speed of `b` relative to `a` in the direction of the row. */
  private speed(bodies: Bodies, turn: boolean): number {
    const { vx, vy, w } = bodies;
    const { a, b } = this.s;
    if (turn) return w[b]! - w[a]!;
    return (
      this.ux * (vx[b]! - vx[a]!) + this.uy * (vy[b]! - vy[a]!) + this.ub * w[b]! - this.ua * w[a]!
    );
  }

  private pushAlong(bodies: Bodies, p: number, turn: boolean): void {
    if (turn) this.push(bodies, 0, 0, p, p);
    else this.push(bodies, p * this.ux, p * this.uy, p * this.ua, p * this.ub);
  }

  private addMotor(bodies: Bodies, turn: boolean, mass: number): void {
    const { impulse, s } = this;
    const old = impulse[MOTOR]!;
    const max = s.motorImpulse;
    const wanted = old - mass * (this.speed(bodies, turn) - s.motorSpeed);
    impulse[MOTOR] = Math.max(-max, Math.min(max, wanted));
    this.pushAlong(bodies, impulse[MOTOR]! - old, turn);
  }

  private addRow(
    bodies: Bodies,
    row: number,
    mass: number,
    error: number,
    soft: Softness,
    oneSided: boolean,
  ): void {
    const { impulse, turns } = this;
    const sign = row === UPPER ? -1 : 1;
    const old = impulse[row]!;
    const speed = sign * this.speed(bodies, turns) + soft.biasRate * error;
    let total = old - mass * soft.massScale * speed - soft.impulseScale * old;
    if (oneSided && total < 0) total = 0;
    impulse[row] = total;
    this.pushAlong(bodies, sign * (total - old), turns);
  }

  private addLimit(bodies: Bodies, row: number, mass: number, room: number, push: boolean): void {
    const soft = room > 0 ? this.ahead : push ? this.stiff : RIGID;
    this.addRow(bodies, row, mass, room, soft, true);
  }

  /** Prismatic and groove: no movement across the axis, and for prismatic no turning. */
  private solveAcross(bodies: Bodies, push: boolean): void {
    const { impulse, s } = this;
    const { invMass, invInertia, w } = bodies;
    const soft = push ? this.stiff : RIGID;
    const ia = invInertia[s.a]!;
    const ib = invInertia[s.b]!;
    this.aim(bodies, true);
    const { ua, ub } = this;
    const error = this.dx * this.ux + this.dy * this.uy;
    const r1 = this.speed(bodies, false) + soft.biasRate * error;
    const k11 = invMass[s.a]! + invMass[s.b]! + ia * ua * ua + ib * ub * ub;
    const old1 = impulse[LINEAR_X]!;
    if (s.kind === JointKind.Groove) {
      const p = (-soft.massScale * r1) / k11 - soft.impulseScale * old1;
      impulse[LINEAR_X] = old1 + p;
      this.pushAlong(bodies, p, false);
      return;
    }
    const r2 = ia + ib > 0 ? w[s.b]! - w[s.a]! + soft.biasRate * this.angle : 0;
    const k12 = ia * ua + ib * ub;
    const k22 = ia + ib > 0 ? ia + ib : 1;
    const det = k11 * k22 - k12 * k12;
    const old2 = impulse[ANGULAR]!;
    const p1 = (-soft.massScale * (k22 * r1 - k12 * r2)) / det - soft.impulseScale * old1;
    const p2 = (-soft.massScale * (k11 * r2 - k12 * r1)) / det - soft.impulseScale * old2;
    impulse[LINEAR_X] = old1 + p1;
    impulse[ANGULAR] = old2 + p2;
    this.push(bodies, p1 * this.ux, p1 * this.uy, p1 * ua + p2, p1 * ub + p2);
  }

  /** Revolute: the anchors stay together. Weld: the angle too, solved as one, as far anchors couple the two strongly. */
  private solvePoint(bodies: Bodies, push: boolean): void {
    const { impulse, rax, ray, rbx, rby, s } = this;
    const { invMass, invInertia, vx, vy, w } = bodies;
    const { a, b } = s;
    const ia = invInertia[a]!;
    const ib = invInertia[b]!;
    const weld = s.kind === JointKind.Weld && ia + ib > 0;
    const soft = s.kind === JointKind.Weld && s.spring ? s.spring : push ? this.stiff : RIGID;
    const r1 = vx[b]! - w[b]! * rby - vx[a]! + w[a]! * ray + soft.biasRate * this.dx;
    const r2 = vy[b]! + w[b]! * rbx - vy[a]! - w[a]! * rax + soft.biasRate * this.dy;
    const r3 = weld ? w[b]! - w[a]! + soft.biasRate * this.angle : 0;
    const m = invMass[a]! + invMass[b]!;
    const k11 = m + ia * ray * ray + ib * rby * rby;
    const k12 = -ia * rax * ray - ib * rbx * rby;
    const k22 = m + ia * rax * rax + ib * rbx * rbx;
    const k13 = weld ? -ia * ray - ib * rby : 0;
    const k23 = weld ? ia * rax + ib * rbx : 0;
    const k33 = weld ? ia + ib : 1;
    // Cofactors of the symmetric matrix.
    const c11 = k22 * k33 - k23 * k23;
    const c12 = k13 * k23 - k12 * k33;
    const c13 = k12 * k23 - k13 * k22;
    const c22 = k11 * k33 - k13 * k13;
    const c23 = k12 * k13 - k11 * k23;
    const c33 = k11 * k22 - k12 * k12;
    const scale = -soft.massScale / (k11 * c11 + k12 * c12 + k13 * c13);
    const keep = soft.impulseScale;
    const px = scale * (c11 * r1 + c12 * r2 + c13 * r3) - keep * impulse[LINEAR_X]!;
    const py = scale * (c12 * r1 + c22 * r2 + c23 * r3) - keep * impulse[LINEAR_Y]!;
    const turn = weld ? scale * (c13 * r1 + c23 * r2 + c33 * r3) - keep * impulse[ANGULAR]! : 0;
    impulse[LINEAR_X] = impulse[LINEAR_X]! + px;
    impulse[LINEAR_Y] = impulse[LINEAR_Y]! + py;
    impulse[ANGULAR] = impulse[ANGULAR]! + turn;
    this.push(bodies, px, py, rax * py - ray * px + turn, rbx * py - rby * px + turn);
  }

  private measure(): void {
    const { impulse: i, s } = this;
    const along = i[SPRING]! + i[LOWER]! - i[UPPER]!;
    // `LINEAR_Y` is only used by the kinds without a direction of their own, `along` is 0 for a weld.
    const fx = i[LINEAR_X]!;
    const fy =
      i[LINEAR_Y]! + (this.turns ? 0 : along) + (s.kind === JointKind.Prismatic ? i[MOTOR]! : 0);
    const turn =
      i[ANGULAR]! + (this.turns ? along : 0) + (s.kind === JointKind.Prismatic ? 0 : i[MOTOR]!);
    this.peakForce = Math.max(this.peakForce, Math.sqrt(fx * fx + fy * fy) / this.h);
    this.peakTorque = Math.max(this.peakTorque, Math.abs(turn) / this.h);
  }
}
