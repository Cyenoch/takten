import { affine3D, heightfieldWorldY, type Affine3D } from "@takten/math";
import { shoreRippleSlots } from "@takten/render";
import type { WindField3D } from "./weather";
import { supportHeight3D, type SupportPlane3D, type SupportTerrain3D } from "./support";

type Footprint = (x: number, z: number) => boolean;
const indexed = new WeakMap<readonly number[], Footprint>();

function indexEdges(edges: readonly number[]) {
  if (edges.length % 4 || !edges.every(Number.isFinite)) {
    throw new Error("[graphics3D] expected finite XZ edge pairs for a support footprint");
  }
  let north = Infinity;
  let south = -Infinity;
  for (let i = 1; i < edges.length; i += 2) {
    north = Math.min(north, edges[i]!);
    south = Math.max(south, edges[i]!);
  }
  if (south <= north) return () => false;
  // Each scan line only visits the edges that can meet it. A world-length strip
  // or a large translation cannot change the number of allocated buckets.
  const count = Math.min(512, Math.ceil(edges.length / 32));
  const scale = count / (south - north);
  const bucket = (z: number) => Math.min(count - 1, Math.floor((z - north) * scale));
  const rows = Array.from({ length: count }, () => [] as number[]);
  for (let i = 0; i < edges.length; i += 4) {
    const a = bucket(edges[i + 1]!);
    const b = bucket(edges[i + 3]!);
    for (let j = Math.min(a, b); j <= Math.max(a, b); j++) rows[j]!.push(i);
  }
  return (x: number, z: number) => {
    if (z < north || z > south) return false;
    let inside = false;
    for (const i of rows[bucket(z)]!) {
      const az = edges[i + 1]!;
      const bz = edges[i + 3]!;
      if (z < Math.min(az, bz) || z > Math.max(az, bz)) continue;
      const ax = edges[i]!;
      const bx = edges[i + 2]!;
      const cross = (bx - ax) * (z - az) - (bz - az) * (x - ax);
      if (cross === 0 && x >= Math.min(ax, bx) && x <= Math.max(ax, bx)) return true;
      if (az > z !== bz > z && cross > 0 === bz > az) inside = !inside;
    }
    return inside;
  };
}

/** Project an immutable XZ boundary into a support plane. Edges are [ax, az, bx, bz, ...].
 * Winding is free. Islands and holes alternate. Shared edges belong to both surfaces. */
export function supportRegion3D(
  edges: readonly number[],
  local?: Readonly<Affine3D>,
  height = 0,
): Footprint {
  let test = indexed.get(edges);
  if (!test) {
    test = indexEdges(edges);
    indexed.set(edges, test);
  }
  if (!local) return test;
  return (x, z) => {
    const y = supportHeight3D(local, height, x, z);
    if (y === undefined) return false;
    return test(
      local.m00 * x + local.m01 * y + local.m02 * z + local.m03,
      local.m20 * x + local.m21 * y + local.m22 * z + local.m23,
    );
  };
}

export interface WaterSurvey3D {
  readonly id: string;
  readonly height: number;
  readonly edges: readonly number[];
}

/** A still surface follows its surveyed model. A live terrain can expose or submerge the bed. */
export function waterPlane3D(
  survey: WaterSurvey3D,
  pose?: Readonly<Affine3D>,
  terrain?: SupportTerrain3D,
): SupportPlane3D {
  const { id, height } = survey;
  const local = pose && affine3D.invert(affine3D.identity(), pose);
  const contains = supportRegion3D(survey.edges, local, height);
  return {
    id,
    kind: "water",
    material: "water",
    floor: 0,
    local,
    height,
    contains(x, z) {
      if (!contains(x, z)) return false;
      if (!terrain) return true;
      const bed = heightfieldWorldY(terrain.field, terrain.local, x, z);
      return bed === undefined || bed < supportHeight3D(local, height, x, z)!;
    },
  };
}

type ShoreInput = readonly [number, number, number, number];
const calm: ShoreInput = [0, 0, 0, 0];

/** Linear incident light. The sun direction points from the water towards the light, in view space. */
export interface ShoreLight3D {
  readonly sky: readonly [number, number, number];
  readonly sun: readonly [number, number, number];
  readonly direction: readonly [number, number, number];
}

const daylight: ShoreLight3D = {
  sky: [0.52, 0.73, 1],
  sun: [1, 0.91, 0.77],
  direction: [0, 0.96, 0.28],
};

/** One displayed sample, shared by adjacent sheets. All contacts use world XZ and seconds. */
export class ShoreRipples3D {
  private readonly hits: ShoreInput[] = [];

  begin() {
    this.hits.length = 0;
  }

  /** Stronger ripples displace weaker ones. Ties keep the original contact order. */
  add(x: number, z: number, age: number, strength: number, duration = 0.36) {
    if (age < 0 || age >= duration || strength <= 0) return;
    const energy = Math.min(1, strength) * (1 - age / duration);
    let at = this.hits.length;
    if (at === shoreRippleSlots.length && energy <= this.hits[at - 1]![3]) return;
    while (at && energy > this.hits[at - 1]![3]) at--;
    const radius = 0.028 + age * (0.96 - 0.24 * (age / duration));
    this.hits.splice(at, 0, [x, z, radius, energy]);
    if (this.hits.length > shoreRippleSlots.length) this.hits.pop();
  }

  /** Map model vertices into the same world space as the wind and water contacts. */
  uniforms(pose: Readonly<Affine3D>, wind: WindField3D, light: ShoreLight3D = daylight) {
    const values = {} as Record<(typeof shoreRippleSlots)[number], ShoreInput>;
    for (const [i, name] of shoreRippleSlots.entries()) values[name] = this.hits[i] ?? calm;
    // The shader's lattice repeats every 32 cells. Gusts shape the crests
    // without moving the clock or changing the position of a held contact.
    const phase = (wind.time * (0.82 + 0.25 * wind.speed)) % 32;
    const amplitude = Math.min(1.5, Math.max(0, (wind.speed + wind.gust) * 0.56));
    return {
      ...values,
      shoreX: [pose.m00, pose.m01, pose.m02, pose.m03] as const,
      shoreZ: [pose.m20, pose.m21, pose.m22, pose.m23] as const,
      shoreWind: [wind.directionX, wind.directionZ, amplitude, phase] as const,
      shoreSky: light.sky,
      shoreSun: light.sun,
      shoreLight: light.direction,
    };
  }
}
