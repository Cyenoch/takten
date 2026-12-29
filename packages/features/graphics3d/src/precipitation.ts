import {
  createRng,
  detAtan2,
  detCos,
  detHypot,
  detSin,
  hashString,
  v2,
  type Vec3,
} from "@takten/math";
import { project3D, projectionSpan3D, type View3D } from "@takten/render";
import type { ParticleRows3D } from "./particles";
import type { BuildingSpaces3D, BuildingSection3D } from "./buildings";
import { supportAt3D, type Support3D } from "./support";
import type { SpatialWeather3D } from "./weather";

type Stamp = { readonly frame: number; readonly color: number };

export interface PrecipitationStyle3D {
  readonly emitter: string;
  readonly seed: number;
  readonly rain: Stamp;
  readonly snow: Stamp;
  readonly ring: Stamp;
  readonly splash: Stamp;
  readonly drip?: Stamp;
}

export interface PrecipitationGround3D {
  readonly supports: readonly Support3D[];
  readonly spaces?: BuildingSpaces3D;
  readonly section?: BuildingSection3D;
  ripple?(x: number, z: number, age: number, strength: number): void;
  readonly floorY?: number;
}

interface Mark {
  position: Vec3;
  size: Vec3;
  rotation: Vec3;
  frame: number;
  color: number;
  opacity: number;
}

const withWater = { water: true };
const span = 48;
const fallHeight = 6;
const clamp = (n: number) => v2.clamp(n, 0, 1);

function seedField(seed: number) {
  const random = createRng(seed);
  return Array.from({ length: span * span }, () => {
    const speed = 9 + 3.5 * random();
    const light = random();
    return {
      u: random(),
      v: random(),
      phase: random(),
      size: random(),
      speed,
      light,
      period: fallHeight / speed + (light > 0.67 ? 0.4 : 0),
      x: NaN,
      z: NaN,
      y: undefined as number | undefined,
      water: false,
    };
  });
}

type Landing = Pick<ReturnType<typeof seedField>[number], "x" | "y" | "z" | "water">;

function land(target: Landing, ground: PrecipitationGround3D, x: number, z: number) {
  const support = supportAt3D(ground.supports, x, z, withWater);
  const roof = ground.spaces?.rooftop(x, z);
  const above = roof && (!support || roof.y > support.point.y);
  target.x = x;
  target.z = z;
  target.y = above ? roof.y : support?.point.y;
  target.water = !above && support?.kind === "water";
}

/** Clip a world-space weather mark and its projected extent against the current section. */
export function precipitationClipped3D(
  ground: PrecipitationGround3D,
  view: View3D,
  x: number,
  y: number,
  z: number,
  pad: number,
) {
  if (!ground.spaces) return false;
  const { pose } = view;
  const ray =
    ground.section && view.projection.kind === "perspective"
      ? { m02: pose.m03 - x, m12: pose.m13 - y, m22: pose.m23 - z }
      : pose;
  return ground.spaces.clips(ground.section, x, y, z, pad, ray, ground.floorY ?? 0);
}

interface Drain extends Vec3 {
  readonly top: number;
  readonly water: boolean;
  readonly phase: number;
  readonly period: number;
}

function roofDrains(ground: PrecipitationGround3D, seed: number) {
  const drains: Drain[] = [];
  if (!ground.spaces) return drains;
  const landing: Landing = { x: 0, z: 0, y: undefined, water: false };
  for (const { id, basis } of ground.spaces.slabs) {
    const random = createRng(hashString(id, seed));
    for (let side = 0; side < 4; side++) {
      const alongX = side < 2;
      const sign = side % 2 ? 1 : -1;
      const dx = alongX ? basis.m00 : basis.m02;
      const dz = alongX ? basis.m20 : basis.m22;
      const length = detHypot(dx, dz);
      if (length === 0) continue;
      if (basis.m10 || basis.m12) {
        // Remove the component along this edge to measure fall across it, including shear.
        const parallel = (basis.m00 * basis.m02 + basis.m20 * basis.m22) / (length * length);
        const rise = alongX ? basis.m12 - parallel * basis.m10 : basis.m10 - parallel * basis.m12;
        if (sign * rise >= 0) continue;
      }
      const count = Math.ceil(length / 1.6);
      // Offset perpendicular to the edge even when the parent basis is sheared.
      const winding = Math.sign(basis.m00 * basis.m22 - basis.m02 * basis.m20);
      const scale = (winding * sign * (alongX ? 1 : -1) * 0.09) / length;
      for (let i = 0; i < count; i++) {
        const along = (i + 0.22 + random() * 0.56) / count - 0.5;
        const u = alongX ? along : sign * 0.5;
        const v = alongX ? sign * 0.5 : along;
        const x = basis.m03 + basis.m00 * u + basis.m02 * v;
        const z = basis.m23 + basis.m20 * u + basis.m22 * v;
        const top = basis.m13 + basis.m10 * u + basis.m12 * v;
        if (ground.spaces.rooftop(x + dz * scale, z - dx * scale)?.id !== id) continue;
        land(landing, ground, x - dz * scale, z + dx * scale);
        if (landing.y === undefined || top - landing.y < 0.25) continue;
        const fall = Math.sqrt((2 * (top - landing.y)) / 9.81);
        drains.push({
          x: landing.x,
          y: landing.y,
          z: landing.z,
          top,
          water: landing.water,
          phase: random(),
          period: fall + 0.4 + random() * 0.78,
        });
      }
    }
  }
  return drains;
}

/** A bounded, world-anchored field for the standard quad and flipbook particle binding. */
export class Precipitation3D implements ParticleRows3D {
  readonly priority = "ambient";
  readonly emitter: string;
  private readonly marks: Mark[] = [];
  private readonly field: ReturnType<typeof seedField>;
  private supports?: readonly Support3D[];
  private slabs?: BuildingSpaces3D["slabs"];
  private drains: Drain[] = [];
  count = 0;

  constructor(private readonly style: PrecipitationStyle3D) {
    this.emitter = style.emitter;
    this.field = seedField(style.seed);
  }

  worldPosition(row: number) {
    return this.marks[row]!.position;
  }

  value(name: string, row: number) {
    if (
      name === "size" ||
      name === "rotation" ||
      name === "color" ||
      name === "frame" ||
      name === "opacity"
    )
      return this.marks[row]![name];
    throw new Error(`[graphics3D] ${this.emitter} has no particle attribute "${name}"`);
  }

  private mark(
    stamp: Stamp,
    x: number,
    y: number,
    z: number,
    width: number,
    height: number,
    opacity: number,
    roll: number,
    tilt: number,
    yaw: number,
  ) {
    const mark = (this.marks[this.count++] ??= {
      position: { x: 0, y: 0, z: 0 },
      size: { x: 1, y: 1, z: 1 },
      rotation: { x: 0, y: 0, z: 0 },
      frame: 0,
      color: 0,
      opacity: 0,
    });
    mark.position.x = x;
    mark.position.y = y;
    mark.position.z = z;
    mark.size.x = width;
    mark.size.y = height;
    mark.rotation.x = tilt;
    mark.rotation.y = yaw;
    mark.rotation.z = roll;
    mark.frame = stamp.frame;
    mark.color = stamp.color;
    mark.opacity = opacity;
  }

  private impact(
    view: View3D,
    ground: PrecipitationGround3D,
    x: number,
    y: number,
    z: number,
    water: boolean,
    age: number,
    strength: number,
    size: number,
    yaw: number,
  ) {
    if (water && ground.ripple) {
      ground.ripple(x, z, age, strength);
    } else {
      const t = age / (water ? 0.36 : 0.25);
      if (t >= 1) return;
      const r = (water ? 0.57 : 0.32) * (0.18 + 1.5 * t - 0.68 * t * t) * (0.8 + size * 0.4);
      this.mark(
        this.style.ring,
        x,
        y + 0.026,
        z,
        r,
        r,
        (water ? 0.84 : 0.53) * (1 - t) * strength,
        size * 2 * Math.PI,
        -Math.PI / 2,
        0,
      );
    }
    if (age >= 0.125) return;
    const t = age / 0.125;
    const sprayY = y + 0.03 + t * (1 - t) * 0.39;
    // An eave landing can be visible while its spray projects onto the floor of a cutaway.
    if (ground.section && precipitationClipped3D(ground, view, x, sprayY, z, 0.06)) return;
    this.mark(
      this.style.splash,
      x,
      sprayY,
      z,
      0.09 + 0.13 * t,
      0.12 - 0.055 * t,
      0.78 * (1 - t) * strength,
      size - 0.5,
      0,
      yaw,
    );
  }

  /** Append a footfall or impact after sampling precipitation, even in clear weather. */
  splash(
    view: View3D,
    ground: PrecipitationGround3D,
    point: Readonly<Vec3>,
    age: number,
    strength: number,
    water: boolean,
  ) {
    if (age < 0 || age >= 0.36 || strength <= 0 || project3D(view, point).kind !== "visible")
      return;
    const { x, y, z } = point;
    if (precipitationClipped3D(ground, view, x, y, z, 0.09)) return;
    this.impact(
      view,
      ground,
      x,
      y,
      z,
      water,
      age,
      strength,
      1,
      detAtan2(-view.pose.m20, view.pose.m00),
    );
  }

  sample(view: View3D, weather: SpatialWeather3D, ground: PrecipitationGround3D) {
    this.count = 0;
    if (weather.rain <= 0 && weather.snow <= 0) return;
    if (this.supports !== ground.supports || this.slabs !== ground.spaces?.slabs) {
      for (const seed of this.field) seed.x = NaN;
      this.drains = roofDrains(ground, this.style.seed);
      this.supports = ground.supports;
      this.slabs = ground.spaces?.slabs;
    }
    if (weather.rain > 0) {
      this.fall(view, weather, ground, false);
      this.drip(view, weather, ground);
    }
    if (weather.snow > 0) this.fall(view, weather, ground, true);
  }

  private drip(view: View3D, weather: SpatialWeather3D, ground: PrecipitationGround3D) {
    const yaw = detAtan2(-view.pose.m20, view.pose.m00);
    const point = { x: 0, y: 0, z: 0 };
    let count = 0;
    for (const { x, y, z, top, water, phase, period } of this.drains) {
      const cycle = weather.wind.time / period + phase;
      const elapsed = (cycle - Math.floor(cycle)) * period;
      const age = elapsed - Math.sqrt((2 * (top - y)) / 9.81);
      if (age >= 0.36) continue;
      point.x = x;
      point.z = z;
      point.y = Math.max(y, top - 4.905 * elapsed * elapsed);
      if (
        project3D(view, point).kind !== "visible" ||
        precipitationClipped3D(ground, view, x, point.y, z, 0.05)
      )
        continue;
      if (age < 0) {
        this.mark(
          this.style.drip ?? this.style.rain,
          x,
          point.y,
          z,
          0.035,
          Math.min(0.19, 0.045 + elapsed * 0.21, (point.y - y) * 2),
          weather.rain * 0.8,
          0,
          0,
          yaw,
        );
      } else {
        this.impact(view, ground, x, y, z, water, age, weather.rain, 1, yaw);
      }
      if (++count === 64) break;
    }
  }

  private fall(
    view: View3D,
    weather: SpatialWeather3D,
    ground: PrecipitationGround3D,
    snow: boolean,
  ) {
    const { pose, projection, viewport } = view;
    const { wind, rain } = weather;
    const floor = ground.floorY ?? 0;
    const distance = pose.m12 > 0.1 ? (pose.m13 - floor - fallHeight / 2) / pose.m12 : 10;
    const centerX = Math.floor(pose.m03 - pose.m02 * distance);
    const centerZ = Math.floor(pose.m23 - pose.m22 * distance);
    const halfHeight = projectionSpan3D(projection, 1) / 2;
    const halfWidth = (halfHeight * viewport.width) / viewport.height;
    const yaw = detAtan2(-pose.m20, pose.m00);
    const speed = wind.speed + wind.gust;
    const driftX = speed * wind.directionX;
    const driftZ = speed * wind.directionZ;
    const lateral = driftX * pose.m00 + driftZ * pose.m20;
    const pad = snow ? 0.09 : 0.36;
    for (let iz = centerZ - span / 2; iz < centerZ + span / 2; iz++) {
      const start = (((iz % span) + span) % span) * span;
      for (let ix = centerX - span / 2; ix < centerX + span / 2; ix++) {
        const seed = this.field[start + (((ix % span) + span) % span)]!;
        if (snow && seed.light > 0.61) continue;
        const period = snow ? 1 / (0.11 + seed.size * 0.13) : seed.period;
        const cycle = seed.phase + wind.time / period;
        const pass = Math.floor(cycle);
        const elapsed = (cycle - pass) * period;
        const fall = snow ? fallHeight / period : seed.speed;
        const above = fallHeight - elapsed * fall;
        const age = -above / fall;
        if (age >= 0.36) continue;
        const u = seed.u + pass * 0.61803399;
        const v = seed.v + pass * 0.41421356;
        const hitX = ix + (u - Math.floor(u));
        const hitZ = iz + (v - Math.floor(v));
        const sway = snow ? detSin(above * 2.7 + seed.light * 12) : 0;
        const drift = Math.min(0, age) * (snow ? 0.29 : 1);
        const x = hitX + driftX * drift + 0.22 * sway;
        const z = hitZ + driftZ * drift + (snow ? 0.24 * detCos(above + seed.size * 9) : 0);
        const dx = x - pose.m03,
          dz = z - pose.m23;
        const across = pose.m00 * dx + pose.m20 * dz;
        if (
          projection.kind === "orthographic" &&
          pose.m10 === 0 &&
          Math.abs(across) > halfWidth + 0.36
        )
          continue;
        if (hitX !== seed.x || hitZ !== seed.z) land(seed, ground, hitX, hitZ);
        if (seed.y === undefined) continue;
        const y = seed.y + Math.max(0, above);
        const dy = y - pose.m13;
        const depth = -(pose.m02 * dx + pose.m12 * dy + pose.m22 * dz);
        const scale = projection.kind === "perspective" ? depth : 1;
        if (
          depth < projection.near ||
          depth > projection.far ||
          Math.abs(across + pose.m10 * dy) > scale * halfWidth + pad ||
          Math.abs(pose.m01 * dx + pose.m11 * dy + pose.m21 * dz) > scale * halfHeight + pad ||
          precipitationClipped3D(ground, view, x, y, z, snow ? 0.09 : 0.29)
        )
          continue;
        if (snow) {
          const size = 0.048 + seed.size * 0.069;
          const alpha =
            weather.snow *
            (0.45 + 0.65 * seed.light) *
            clamp(Math.min(above * 3, fallHeight - above));
          this.mark(
            this.style.snow,
            x,
            y,
            z,
            size,
            size * (0.73 + 0.25 * sway),
            alpha,
            above * 1.8,
            -0.61,
            yaw,
          );
        } else if (above > 0) {
          const opacity = (0.24 + 0.37 * seed.light) * rain * clamp(fallHeight - above);
          this.mark(
            this.style.rain,
            x,
            y,
            z,
            0.024 + 0.013 * seed.size,
            Math.min(2 * above, seed.speed * 0.043),
            opacity,
            detAtan2(lateral, seed.speed),
            0,
            yaw,
          );
        } else {
          this.impact(view, ground, x, y, z, seed.water, age, rain, seed.size, yaw);
        }
      }
    }
  }
}
