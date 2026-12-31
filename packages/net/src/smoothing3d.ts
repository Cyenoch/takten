import { angleDelta, detExp, detHypot, wrapAngle, type Vec3 } from "@takten/math";
import type { SelfFrame } from "./prediction";

/** Per controlled root. Sample once before composing its presentation basis. */
export class SmoothCorrection3D {
  private x = 0;
  private y = 0;
  private z = 0;
  private turn = 0;
  private halfLife = 0.04;
  private cut = true;
  private readonly origin = { x: 0, y: 0, z: 0 };
  snapped = false;
  yawOffset = 0;

  correct(
    before: Readonly<Vec3>,
    after: Readonly<Vec3>,
    reason: SelfFrame<unknown>["correction"],
    beforeYaw = 0,
    afterYaw = 0,
  ) {
    const dx = before.x - after.x,
      dy = before.y - after.y,
      dz = before.z - after.z;
    const distance = detHypot(detHypot(dx, dy), dz);
    if (reason !== "normal" || distance > 1.5) return this.reset();
    if (distance >= 0.01) {
      this.x += dx;
      this.y += dy;
      this.z += dz;
      const residual = detHypot(detHypot(this.x, this.y), this.z);
      if (residual > 1.5) return this.reset();
      this.halfLife = residual >= 0.25 ? 0.025 : 0.04;
    }
    const delta = angleDelta(afterYaw, beforeYaw);
    if (Math.abs(delta) >= Math.PI / 720) this.turn = wrapAngle(this.turn + delta);
  }
  /** The result can reuse the input vector. The clip callback borrows the original pose. */
  sample(
    predicted: Readonly<Vec3>,
    realDt: number,
    out: Vec3,
    clip?: (origin: Readonly<Vec3>, shown: Vec3) => void,
  ) {
    this.snapped = this.cut;
    this.cut = false;
    const decay = detExp((-0.69314718 * Math.min(1, realDt)) / this.halfLife);
    this.turn *= decay;
    this.yawOffset = this.turn;
    const origin = this.origin;
    origin.x = predicted.x;
    origin.y = predicted.y;
    origin.z = predicted.z;
    out.x = origin.x + this.x * decay;
    out.y = origin.y + this.y * decay;
    out.z = origin.z + this.z * decay;
    if (this.x || this.y || this.z) clip?.(origin, out);
    this.x = out.x - origin.x;
    this.y = out.y - origin.y;
    this.z = out.z - origin.z;
  }
  reset() {
    this.x = this.y = this.z = this.turn = this.yawOffset = 0;
    this.halfLife = 0.04;
    this.cut = true;
  }
}
