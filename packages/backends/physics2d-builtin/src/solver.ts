import type { Bodies } from "./bodies";
import { manifold } from "./manifold";
import { softness } from "./softness";

/*
 * Sequential impulses with soft contacts and substeps ("TGS soft", as in Box2D v3). Each substep solves once with a
 * spring-like push out of penetration, moves the bodies, then solves once more without the push so that it adds no energy.
 */

/** Contact stiffness as a fraction of the substep rate, the stiffest that stays calm: more substeps, less sag. */
export const CONTACT_STIFFNESS = 0.25;
const CONTACT_DAMPING = 10;
/** Metres per second at which penetrating bodies are pushed apart at most. */
const MAX_PUSH_SPEED = 3;
/** Two points are solved together unless they are so close that the matrix cannot be inverted well. */
const MAX_CONDITION = 1000;
/** Metres per second below which nothing bounces. */
const BOUNCE_THRESHOLD = 1;

/** Contact constraints of one step: one normal per contact, two point rows (`2 * c`, `2 * c + 1`) each. */
export class ContactSolver {
  count = 0;
  bodyA = new Uint16Array(0);
  bodyB = new Uint16Array(0);
  points = new Uint8Array(0);
  private nx = new Float64Array(0);
  private ny = new Float64Array(0);
  private friction = new Float64Array(0);
  private restitution = new Float64Array(0);

  normalImpulse = new Float64Array(0);
  tangentImpulse = new Float64Array(0);
  /** Largest normal impulse during the step: whether the surfaces really met. */
  peakImpulse = new Float64Array(0);
  private rax = new Float64Array(0);
  private ray = new Float64Array(0);
  private rbx = new Float64Array(0);
  private rby = new Float64Array(0);
  /** Separation minus the part that follows from the anchors, so it can be updated as the bodies move. */
  private gap = new Float64Array(0);
  private normalMass = new Float64Array(0);
  private tangentMass = new Float64Array(0);
  private approach = new Float64Array(0);
  /** Per point: speed along the tangent that a moving surface adds. */
  drag = new Float64Array(0);
  /** Four per contact: the inverse of the matrix that couples its two points (0 if they are solved one by one), and its
   * entry off the diagonal. */
  private block = new Float64Array(0);
  /** Scratch of the contact being solved: per point the velocity to add to the normal speed, and its softness. */
  private readonly bias = new Float64Array(2);
  private readonly massScale = new Float64Array(2);
  private readonly impulseScale = new Float64Array(2);
  /** Result of `solveBoth`. */
  private both0 = 0;
  private both1 = 0;

  private h = 0;
  private maxPush = 0;
  private bounceThreshold = 0;
  private soft = softness(1, 1, 1);
  private stiff = softness(1, 1, 1);

  begin(h: number, unitsPerMeter: number, maxContacts: number): void {
    this.count = 0;
    this.h = h;
    this.maxPush = MAX_PUSH_SPEED * unitsPerMeter;
    this.bounceThreshold = BOUNCE_THRESHOLD * unitsPerMeter;
    const hertz = CONTACT_STIFFNESS / h;
    this.soft = softness(hertz, CONTACT_DAMPING, h);
    this.stiff = softness(2 * hertz, CONTACT_DAMPING, h);
    if (this.bodyA.length < maxContacts) this.reserve(maxContacts);
  }

  private reserve(size: number): void {
    const f = (n: number) => new Float64Array(n);
    this.bodyA = new Uint16Array(size);
    this.bodyB = new Uint16Array(size);
    this.points = new Uint8Array(size);
    this.nx = f(size);
    this.ny = f(size);
    this.friction = f(size);
    this.restitution = f(size);
    this.normalImpulse = f(size * 2);
    this.tangentImpulse = f(size * 2);
    this.peakImpulse = f(size * 2);
    this.rax = f(size * 2);
    this.ray = f(size * 2);
    this.rbx = f(size * 2);
    this.rby = f(size * 2);
    this.gap = f(size * 2);
    this.normalMass = f(size * 2);
    this.tangentMass = f(size * 2);
    this.approach = f(size * 2);
    this.drag = f(size * 2);
    this.block = f(size * 4);
  }

  /** Adds the current `manifold` as a constraint with zero impulses and returns its index. */
  add(bodies: Bodies, a: number, b: number, friction: number, restitution: number): number {
    const c = this.count++;
    const { nx, ny, count } = manifold;
    this.bodyA[c] = a;
    this.bodyB[c] = b;
    this.points[c] = count;
    this.drag.fill(0, 2 * c, 2 * c + 2);
    this.nx[c] = nx;
    this.ny[c] = ny;
    this.friction[c] = friction;
    this.restitution[c] = restitution;
    const ma = bodies.invMass[a]! + bodies.invMass[b]!;
    const ia = bodies.invInertia[a]!;
    const ib = bodies.invInertia[b]!;
    for (let k = 0; k < count; k++) {
      const p = 2 * c + k;
      const rax = manifold.x[k]! - bodies.x[a]!;
      const ray = manifold.y[k]! - bodies.y[a]!;
      const rbx = manifold.x[k]! - bodies.x[b]!;
      const rby = manifold.y[k]! - bodies.y[b]!;
      this.rax[p] = rax;
      this.ray[p] = ray;
      this.rbx[p] = rbx;
      this.rby[p] = rby;
      this.gap[p] = manifold.separation[k]!;
      this.normalImpulse[p] = 0;
      this.tangentImpulse[p] = 0;
      this.peakImpulse[p] = 0;
      const na = rax * ny - ray * nx;
      const nb = rbx * ny - rby * nx;
      this.normalMass[p] = 1 / (ma + ia * na * na + ib * nb * nb);
      // Tangent is (ny, -nx).
      const ta = -rax * nx - ray * ny;
      const tb = -rbx * nx - rby * ny;
      this.tangentMass[p] = 1 / (ma + ia * ta * ta + ib * tb * tb);
      const dvx = bodies.vx[b]! - bodies.w[b]! * rby - bodies.vx[a]! + bodies.w[a]! * ray;
      const dvy = bodies.vy[b]! + bodies.w[b]! * rbx - bodies.vy[a]! - bodies.w[a]! * rax;
      this.approach[p] = dvx * nx + dvy * ny;
    }
    this.couple(c, ma, ia, ib);
    return c;
  }

  private couple(c: number, ma: number, ia: number, ib: number): void {
    const { block, nx, ny, rax, ray, rbx, rby } = this;
    const at = 4 * c;
    block[at] = 0;
    if (this.points[c] !== 2) return;
    const p = 2 * c;
    const a0 = rax[p]! * ny[c]! - ray[p]! * nx[c]!;
    const b0 = rbx[p]! * ny[c]! - rby[p]! * nx[c]!;
    const a1 = rax[p + 1]! * ny[c]! - ray[p + 1]! * nx[c]!;
    const b1 = rbx[p + 1]! * ny[c]! - rby[p + 1]! * nx[c]!;
    const k00 = ma + ia * a0 * a0 + ib * b0 * b0;
    const k01 = ma + ia * a0 * a1 + ib * b0 * b1;
    const k11 = ma + ia * a1 * a1 + ib * b1 * b1;
    const det = k00 * k11 - k01 * k01;
    if (k00 * k00 >= MAX_CONDITION * det) return;
    block[at] = k11 / det;
    block[at + 1] = -k01 / det;
    block[at + 2] = k00 / det;
    block[at + 3] = k01;
  }

  /**
   * Solves both points of contact `c` at once, given their normal speeds; one after the other, a box that lands flat
   * would start to spin. Puts the new impulses into `both0` and `both1`. False if one of the points lets go.
   */
  private solveBoth(c: number, v0: number, v1: number): boolean {
    const { bias, block, impulseScale, massScale, normalImpulse, normalMass } = this;
    const i00 = block[4 * c]!;
    if (i00 === 0 || massScale[0] !== massScale[1]) return false;
    const i01 = block[4 * c + 1]!;
    const i11 = block[4 * c + 2]!;
    const k01 = block[4 * c + 3]!;
    const e0 = v0 + bias[0]!;
    const e1 = v1 + bias[1]!;
    const old0 = normalImpulse[2 * c]!;
    const old1 = normalImpulse[2 * c + 1]!;
    const scale = massScale[0]!;
    const keep = 1 - impulseScale[0]!;
    this.both0 = keep * old0 - scale * (i00 * e0 + i01 * e1);
    this.both1 = keep * old1 - scale * (i01 * e0 + i11 * e1);
    if (this.both0 >= 0 && this.both1 >= 0) return true;
    // One point lets go: the other one alone, provided that the first then really moves apart.
    const m0 = normalMass[2 * c]!;
    const m1 = normalMass[2 * c + 1]!;
    this.both0 = keep * old0 - scale * m0 * (e0 - k01 * old1);
    this.both1 = 0;
    if (this.both0 >= 0 && e1 + k01 * (this.both0 - old0) - old1 / m1 >= 0) return true;
    this.both0 = 0;
    this.both1 = keep * old1 - scale * m1 * (e1 - k01 * old0);
    if (this.both1 >= 0 && e0 + k01 * (this.both1 - old1) - old0 / m0 >= 0) return true;
    this.both1 = 0;
    return e0 - old0 / m0 - k01 * old1 >= 0 && e1 - old1 / m1 - k01 * old0 >= 0;
  }

  /** Applies the impulses carried over from the previous step or substep. */
  warmStart(bodies: Bodies): void {
    const { vx, vy, w, invMass, invInertia } = bodies;
    for (let c = 0; c < this.count; c++) {
      const a = this.bodyA[c]!;
      const b = this.bodyB[c]!;
      const nx = this.nx[c]!;
      const ny = this.ny[c]!;
      for (let p = 2 * c, end = p + this.points[c]!; p < end; p++) {
        const n = this.normalImpulse[p]!;
        const t = this.tangentImpulse[p]!;
        const px = n * nx + t * ny;
        const py = n * ny - t * nx;
        vx[a] = vx[a]! - px * invMass[a]!;
        vy[a] = vy[a]! - py * invMass[a]!;
        w[a] = w[a]! - (this.rax[p]! * py - this.ray[p]! * px) * invInertia[a]!;
        vx[b] = vx[b]! + px * invMass[b]!;
        vy[b] = vy[b]! + py * invMass[b]!;
        w[b] = w[b]! + (this.rbx[p]! * py - this.rby[p]! * px) * invInertia[b]!;
      }
    }
  }

  /** One pass over all contacts. `push`: also drive penetrating bodies apart. */
  solve(bodies: Bodies, push: boolean): void {
    const { vx, vy, w, invMass, invInertia, dx, dy, dc, ds } = bodies;
    const { rax, ray, rbx, rby, gap, normalMass, tangentMass } = this;
    const { normalImpulse, tangentImpulse, peakImpulse } = this;
    const { bias, drag, impulseScale, massScale } = this;
    const invH = 1 / this.h;
    const maxPush = this.maxPush;
    for (let c = 0; c < this.count; c++) {
      const a = this.bodyA[c]!;
      const b = this.bodyB[c]!;
      const nx = this.nx[c]!;
      const ny = this.ny[c]!;
      const friction = this.friction[c]!;
      const ma = invMass[a]!;
      const mb = invMass[b]!;
      const ia = invInertia[a]!;
      const ib = invInertia[b]!;
      const s = ma === 0 || mb === 0 ? this.stiff : this.soft;
      let avx = vx[a]!;
      let avy = vy[a]!;
      let aw = w[a]!;
      let bvx = vx[b]!;
      let bvy = vy[b]!;
      let bw = w[b]!;
      const first = 2 * c;
      const end = first + this.points[c]!;

      // Friction first: staying apart matters more, so the normal pass has the last word.
      for (let p = first; p < end; p++) {
        const ax = rax[p]!;
        const ay = ray[p]!;
        const bx = rbx[p]!;
        const by = rby[p]!;
        const dvx = bvx - bw * by - avx + aw * ay;
        const dvy = bvy + bw * bx - avy - aw * ax;
        const max = friction * normalImpulse[p]!;
        const old = tangentImpulse[p]!;
        let total = old - tangentMass[p]! * (dvx * ny - dvy * nx + drag[p]!);
        total = total > max ? max : total < -max ? -max : total;
        tangentImpulse[p] = total;
        const px = (total - old) * ny;
        const py = (old - total) * nx;
        avx -= px * ma;
        avy -= py * ma;
        aw -= (ax * py - ay * px) * ia;
        bvx += px * mb;
        bvy += py * mb;
        bw += (bx * py - by * px) * ib;
      }

      const mx = dx[b]! - dx[a]!;
      const my = dy[b]! - dy[a]!;
      const aCos = dc[a]! - 1;
      const aSin = ds[a]!;
      const bCos = dc[b]! - 1;
      const bSin = ds[b]!;
      for (let p = first; p < end; p++) {
        const ax = rax[p]!;
        const ay = ray[p]!;
        const bx = rbx[p]!;
        const by = rby[p]!;
        // How far the two anchors have moved apart since the step began.
        const sx = mx + (bCos * bx - bSin * by) - (aCos * ax - aSin * ay);
        const sy = my + (bSin * bx + bCos * by) - (aSin * ax + aCos * ay);
        const separation = gap[p]! + sx * nx + sy * ny;
        const k = p - first;
        bias[k] = 0;
        massScale[k] = 1;
        impulseScale[k] = 0;
        if (separation > 0) {
          // Not touching yet: allow just the speed that closes the gap within the substep.
          bias[k] = separation * invH;
        } else if (push) {
          bias[k] = Math.max(-maxPush, s.biasRate * separation);
          massScale[k] = s.massScale;
          impulseScale[k] = s.impulseScale;
        }
      }

      const together =
        end - first === 2 &&
        this.solveBoth(
          c,
          (bvx - bw * rby[first]! - avx + aw * ray[first]!) * nx +
            (bvy + bw * rbx[first]! - avy - aw * rax[first]!) * ny,
          (bvx - bw * rby[first + 1]! - avx + aw * ray[first + 1]!) * nx +
            (bvy + bw * rbx[first + 1]! - avy - aw * rax[first + 1]!) * ny,
        );
      for (let p = first; p < end; p++) {
        const ax = rax[p]!;
        const ay = ray[p]!;
        const bx = rbx[p]!;
        const by = rby[p]!;
        const old = normalImpulse[p]!;
        let total: number;
        if (together) {
          total = p === first ? this.both0 : this.both1;
        } else {
          const k = p - first;
          const dvx = bvx - bw * by - avx + aw * ay;
          const dvy = bvy + bw * bx - avy - aw * ax;
          const wanted = dvx * nx + dvy * ny + bias[k]!;
          total = old - normalMass[p]! * massScale[k]! * wanted - impulseScale[k]! * old;
          if (total < 0) total = 0;
        }
        normalImpulse[p] = total;
        if (total > peakImpulse[p]!) peakImpulse[p] = total;
        const px = (total - old) * nx;
        const py = (total - old) * ny;
        avx -= px * ma;
        avy -= py * ma;
        aw -= (ax * py - ay * px) * ia;
        bvx += px * mb;
        bvy += py * mb;
        bw += (bx * py - by * px) * ib;
      }

      // Index 0 is shared by all static colliders and must stay at rest; its inverse mass is 0, so it does.
      vx[a] = avx;
      vy[a] = avy;
      w[a] = aw;
      vx[b] = bvx;
      vy[b] = bvy;
      w[b] = bw;
    }
  }

  /** Gives back the approach speed of contacts that hit hard enough, once, after the last substep. */
  bounce(bodies: Bodies): void {
    const { vx, vy, w, invMass, invInertia } = bodies;
    for (let c = 0; c < this.count; c++) {
      const restitution = this.restitution[c]!;
      if (restitution === 0) continue;
      const a = this.bodyA[c]!;
      const b = this.bodyB[c]!;
      const nx = this.nx[c]!;
      const ny = this.ny[c]!;
      const first = 2 * c;
      const count = this.points[c]!;
      const hits = (p: number) =>
        this.approach[p]! <= -this.bounceThreshold && this.peakImpulse[p] !== 0;
      const speed = (p: number) =>
        (vx[b]! - w[b]! * this.rby[p]! - vx[a]! + w[a]! * this.ray[p]!) * nx +
        (vy[b]! + w[b]! * this.rbx[p]! - vy[a]! - w[a]! * this.rax[p]!) * ny;
      for (let k = 0; k < 2; k++) {
        this.bias[k] = restitution * this.approach[first + k]!;
        this.massScale[k] = 1;
        this.impulseScale[k] = 0;
      }
      const together =
        count === 2 &&
        hits(first) &&
        hits(first + 1) &&
        this.solveBoth(c, speed(first), speed(first + 1));
      for (let p = first; p < first + count; p++) {
        if (!hits(p)) continue;
        const old = this.normalImpulse[p]!;
        const alone = old - this.normalMass[p]! * (speed(p) + this.bias[p - first]!);
        const total = together ? (p === first ? this.both0 : this.both1) : Math.max(0, alone);
        this.normalImpulse[p] = total;
        const px = (total - old) * nx;
        const py = (total - old) * ny;
        vx[a] = vx[a]! - px * invMass[a]!;
        vy[a] = vy[a]! - py * invMass[a]!;
        w[a] = w[a]! - (this.rax[p]! * py - this.ray[p]! * px) * invInertia[a]!;
        vx[b] = vx[b]! + px * invMass[b]!;
        vy[b] = vy[b]! + py * invMass[b]!;
        w[b] = w[b]! + (this.rbx[p]! * py - this.rby[p]! * px) * invInertia[b]!;
      }
    }
  }
}
