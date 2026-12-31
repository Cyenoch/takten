import { DataReader } from "@takten/assets";
import { affine3D, detCos, detSin, type Affine3D, type Pose3D, type Vec3 } from "@takten/math";
import { roll } from "../kernel";
import type { Bindings, Samples } from "./sources";
import type { ProgramEmitter } from "./compile";

export type ProgramShape =
  | { readonly kind: "point" }
  | { readonly kind: "sphere"; readonly radius: number }
  | { readonly kind: "box"; readonly halfSize: Readonly<Vec3> }
  | { readonly kind: "cone"; readonly halfAngle: number; readonly direction?: Readonly<Vec3> }
  | { readonly kind: "spline" | "model"; readonly source: string };

const origin: Pose3D = {
  x: 0,
  y: 0,
  z: 0,
  qx: 0,
  qy: 0,
  qz: 0,
  qw: 1,
  scaleX: 1,
  scaleY: 1,
  scaleZ: 1,
};
export const HZ = 60;

export function compileEmission(def: ProgramEmitter, path: string, bindings: Bindings) {
  const reader = new DataReader(def, path);
  const rate = reader.optional("rate", (r) => r.number(0, 65536 * HZ), 0);
  const distance = reader.optional("distance", (r) => r.number(0), 0);
  if (distance && !def.transform) reader.at("distance").fail("requires transform");
  const speed = reader.optional("speed", (r) => r.number(0), 0);
  const inherit = reader.optional("inheritVelocity", (r) => r.number(), 0);
  const shape = def.shape ?? { kind: "point" };
  const r = reader.at("shape");
  let axis: Vec3 | undefined;
  switch (shape.kind) {
    case "cone":
      r.at("halfAngle").number(0, Math.PI);
      if (shape.direction) {
        const d = r.at("direction");
        const x = d.at("x").number(),
          y = d.at("y").number(),
          z = d.at("z").number();
        const length = Math.sqrt(x * x + y * y + z * z);
        if (!length || !Number.isFinite(length)) d.fail("expected a nonzero direction");
        axis = { x: x / length, y: y / length, z: z / length };
      }
      break;
    case "sphere":
      r.at("radius").number(0);
      break;
    case "box":
      for (const axis of ["x", "y", "z"]) r.at("halfSize").at(axis).number(0);
      break;
    case "point":
    case "model":
    case "spline":
      break;
    default:
      r.fail("unknown shape");
  }
  const spline =
    shape.kind === "spline"
      ? bindings.require(shape.source, "path", path + ".shape", "local")
      : undefined;
  const surface =
    shape.kind === "model"
      ? bindings.require(shape.source, "surface", path + ".shape", "local")
      : undefined;
  const transform = def.transform
    ? bindings.require(def.transform, "transform", path + ".transform", "world")
    : undefined;
  const mask = def.mask ? bindings.require(def.mask, "mask", path + ".mask", "local") : undefined;
  return { rate, distance, speed, inherit, shape, spline, surface, transform, mask, axis };
}

export class Emission {
  private previous = origin;
  private current = origin;
  private carry = 0;
  private rateCarry = 0;
  private readonly matrix = affine3D.identity();
  private readonly movement = { x: 0, y: 0, z: 0 };
  readonly world = affine3D.identity();
  constructor(
    private readonly plan: ReturnType<typeof compileEmission>,
    private readonly samples: Samples,
    private readonly anchorAt?: (seconds: number) => Readonly<Affine3D>,
  ) {}

  place(out: Affine3D, anchor?: Readonly<Affine3D>) {
    affine3D.fromTRS(out, this.current);
    if (anchor) affine3D.multiply(out, anchor, out);
  }

  schedule(tick: number, births: number[], scale?: number) {
    const { rate, distance, transform } = this.plan;
    const next = transform && this.samples.get(transform);
    const pose = next ? { ...next } : origin;
    const reset = !tick || next?.teleport;
    this.previous = reset ? pose : this.current;
    this.current = pose;
    const { m03, m13, m23 } = this.world;
    this.place(this.world, this.anchorAt?.(tick / HZ));
    this.movement.x = reset ? 0 : this.world.m03 - m03;
    this.movement.y = reset ? 0 : this.world.m13 - m13;
    this.movement.z = reset ? 0 : this.world.m23 - m23;
    if (!tick) return;
    if (rate && scale !== undefined) {
      const amount = (rate * scale) / HZ;
      const count = Math.floor(this.rateCarry + amount + 1e-9);
      if (!Number.isSafeInteger(count) || count > 65536 || !(scale >= 0))
        throw new RangeError("rateScale exceeds the per-tick emission limit");
      for (let i = 1; i <= count; i++) births.push((tick - 1 + (i - this.rateCarry) / amount) / HZ);
      this.rateCarry = Math.max(0, this.rateCarry + amount - count);
    } else if (rate) {
      const first = Math.floor(((tick - 1) * rate) / HZ + 1e-9) + 1;
      const last = Math.floor((tick * rate) / HZ + 1e-9);
      for (let i = first; i <= last; i++) births.push(i / rate);
    }
    if (!distance) return;
    if (next?.teleport) this.carry = 0;
    const { x, y, z } = this.movement;
    const amount = distance * Math.sqrt(x * x + y * y + z * z);
    const count = Math.floor(this.carry + amount + 1e-9);
    if (!Number.isSafeInteger(count) || count + births.length > 65536)
      throw new Error("distance emission exceeds 65536 requests per tick");
    for (let i = 1; i <= count; i++) births.push((tick - 1 + (i - this.carry) / amount) / HZ);
    this.carry = Math.max(0, this.carry + amount - count);
  }

  launch(seed: number, at: number, tick: number, local: boolean) {
    const { shape, spline, surface, speed, inherit, mask } = this.plan;
    const a = roll(seed, 0),
      b = roll(seed, 1),
      c = roll(seed, 2);
    const position = { x: 0, y: 0, z: 0 };
    const velocity = { x: 0, y: 1, z: 0 };
    switch (shape.kind) {
      case "box": {
        const { x, y, z } = shape.halfSize;
        position.x = (2 * a - 1) * x;
        position.y = (2 * b - 1) * y;
        position.z = (2 * c - 1) * z;
        break;
      }
      case "sphere":
      case "cone": {
        const y = 1 - a * (shape.kind === "sphere" ? 2 : 1 - detCos(shape.halfAngle));
        const horizontal = Math.sqrt(Math.max(0, 1 - y * y));
        velocity.x = horizontal * detCos(2 * Math.PI * b);
        velocity.y = y;
        velocity.z = horizontal * detSin(2 * Math.PI * b);
        const axis = this.plan.axis;
        if (axis) {
          // Rotate +Y onto the axis using an orthonormal basis around it.
          const horizontalAxis = Math.sqrt(axis.x * axis.x + axis.z * axis.z);
          const cos = horizontalAxis ? axis.x / horizontalAxis : 1;
          const sin = horizontalAxis ? axis.z / horizontalAxis : 0;
          const x = velocity.x,
            z = velocity.z;
          const radial = x * axis.y + y * horizontalAxis;
          velocity.x = radial * cos - z * sin;
          velocity.y = y * axis.y - x * horizontalAxis;
          velocity.z = radial * sin + z * cos;
        }
        if (shape.kind === "sphere") {
          position.x = velocity.x * shape.radius;
          position.y = y * shape.radius;
          position.z = velocity.z * shape.radius;
        }
        break;
      }
      case "spline":
        Object.assign(position, this.samples.get(spline!)(a));
        break;
      case "model": {
        const point = this.samples.get(surface!)(a, b, c);
        Object.assign(position, point.position);
        Object.assign(velocity, point.normal);
        break;
      }
    }
    if (mask) {
      const weight = this.samples.get(mask)(a, position);
      if (!(weight >= 0 && weight <= 1)) throw new Error("mask weight outside [0,1]");
      if (roll(seed, 3) >= weight) return;
    }
    const matrix = this.matrix;
    if (at === tick / HZ) Object.assign(matrix, this.world);
    else {
      const from = this.previous,
        to = this.current;
      const pose =
        from === to ? to : affine3D.interpolate({ ...origin }, from, to, at * HZ - tick + 1);
      affine3D.fromTRS(matrix, pose);
      if (this.anchorAt) affine3D.multiply(matrix, this.anchorAt(at), matrix);
    }
    if (!local) affine3D.transformPoint(position, matrix, position);
    matrix.m03 = matrix.m13 = matrix.m23 = 0;
    if (!local) affine3D.transformPoint(velocity, matrix, velocity);
    const inherited = {
      x: this.movement.x * HZ * inherit,
      y: this.movement.y * HZ * inherit,
      z: this.movement.z * HZ * inherit,
    };
    if (local && inherit)
      affine3D.transformPoint(inherited, affine3D.invert(matrix, matrix), inherited);
    velocity.x = velocity.x * speed + inherited.x;
    velocity.y = velocity.y * speed + inherited.y;
    velocity.z = velocity.z * speed + inherited.z;
    return { position, velocity };
  }
}
