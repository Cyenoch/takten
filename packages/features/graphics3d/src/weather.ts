import { detHypot, detSin, v2, type Vec3 } from "@takten/math";
import { smoothstep } from "@takten/tween";
import type { BuildingSpaces3D } from "./buildings";
import { supportAt3D, type Support3D, type SupportHit3D } from "./support";

/** Exposed ground moisture and settled snow. Amounts are normalized, rates are signed. */
export interface WeatherCover3D {
  readonly wetness: number;
  readonly snowCover: number;
}

/** Signed cover rates per second. Thaw returns the melted fraction to the ground. */
export function advanceWeather3D(
  cover: WeatherCover3D,
  rate: WeatherCover3D,
  seconds: number,
): WeatherCover3D {
  const melting = rate.snowCover < 0 ? Math.min(seconds, cover.snowCover / -rate.snowCover) : 0;
  // Runoff during a saturated thaw is lost before the remaining dry interval.
  const damp = v2.clamp(cover.wetness + melting * (rate.wetness - rate.snowCover), 0, 1);
  return {
    wetness: v2.clamp(damp + (seconds - melting) * rate.wetness, 0, 1),
    snowCover: v2.clamp(cover.snowCover + seconds * rate.snowCover, 0, 1),
  };
}

/** World XZ direction of travel, mean speed and signed gust in m/s, sample time in seconds. */
export interface WindField3D {
  readonly directionX: number;
  readonly directionZ: number;
  readonly speed: number;
  readonly gust: number;
  readonly time: number;
}

/** Sample a mean velocity with a fractional gust amplitude in [0, 1]. */
export function windField3D(
  time: number,
  velocity: { readonly x: number; readonly z: number },
  amplitude = 0,
): WindField3D {
  const speed = detHypot(velocity.x, velocity.z);
  // Both gust frequencies complete an integer number of cycles every 200π seconds.
  const phase = time % (200 * Math.PI);
  const wave = 0.72 * detSin(1.34 * phase) + 0.28 * detSin(2.51 * phase);
  return {
    directionX: speed ? velocity.x / speed : 0,
    directionZ: speed ? velocity.z / speed : 0,
    speed,
    gust: speed && amplitude ? speed * amplitude * wave : 0,
    time,
  };
}

/** Instantaneous rain and snow intensities and their accumulated cover, all in [0, 1]. */
export interface SpatialWeather3D extends WeatherCover3D {
  readonly wind: WindField3D;
  readonly rain: number;
  readonly snow: number;
}

export interface SurfaceWeather3D {
  readonly wetness: number;
  readonly puddle: number;
  readonly snow: number;
}

/** Local relief and porosity are normalized, normalY is the world-space unit normal's Y. */
export function surfaceWeather3D(
  cover: WeatherCover3D,
  surface: {
    readonly normalY: number;
    readonly sheltered: boolean;
    readonly depression: number;
    readonly porosity: number;
  },
): SurfaceWeather3D {
  if (surface.sheltered) return { wetness: 0, puddle: 0, snow: 0 };
  const { normalY, depression, porosity } = surface;
  const excess = v2.clamp((cover.wetness - 0.48 - 0.28 * porosity) / 0.24, 0, 1);
  return {
    wetness: cover.wetness,
    puddle: depression * excess * smoothstep(0.85, 0.98, normalY),
    snow: cover.snowCover * smoothstep(0.55, 0.8, normalY),
  };
}

/** Four-neighbour relief on the same support. An open edge drains the sample. */
export function weatherDepression3D(
  point: Readonly<Vec3>,
  heightAt: (x: number, z: number) => number | undefined,
  spacing = 0.5,
  relief = 0,
): number {
  const { x, y, z } = point;
  const west = heightAt(x - spacing, z);
  if (west === undefined || west < y) return 0;
  const east = heightAt(x + spacing, z);
  if (east === undefined || east < y) return 0;
  const north = heightAt(x, z - spacing);
  if (north === undefined || north < y) return 0;
  const south = heightAt(x, z + spacing);
  if (south === undefined || south < y) return 0;
  // Full coverage at an average five centimetres of local relief.
  return v2.clamp(Math.max(relief, ((west + east + north + south) * 0.25 - y) / 0.05), 0, 1);
}

interface WeatherGroundSample {
  readonly roof: number | undefined;
  readonly groundY: number | undefined;
  readonly waterY?: number;
  readonly depression: number;
  readonly porosity: number;
}

/** Read a physical surface for contacts and the same XZ field for shading. */
export function weatherGround3D(
  supports: readonly Support3D[],
  spaces: BuildingSpaces3D,
  material: {
    readonly porosity: Readonly<Record<string, number>>;
    /** Optional sub-grid hollows on relatively level surfaces, normalized to [0, 1]. */
    readonly relief?: (support: SupportHit3D) => number;
  },
) {
  const water = { water: true };
  // A small moving stencil reuses adjacent samples in either scan direction.
  const cells: (SupportHit3D | undefined)[] = [];
  function sampleSupport(x: number, z: number, spacing: number) {
    const slot = (Math.round(x / spacing) & 63) + (Math.round(z / spacing) & 63) * 64;
    const prior = cells[slot];
    if (prior && prior.point.x === x && prior.point.z === z) return prior;
    return (cells[slot] = supportAt3D(supports, x, z, water));
  }
  const porosity = (name: string) =>
    Object.hasOwn(material.porosity, name) ? material.porosity[name]! : 0.5;
  function depression(hit: SupportHit3D, spacing: number) {
    if (hit.kind === "water" || hit.normal.y < 0.85) return 0;
    return weatherDepression3D(
      hit.point,
      (x, z) => {
        const other = sampleSupport(x, z, spacing);
        return other?.id === hit.id ? other.point.y : undefined;
      },
      spacing,
      material.relief?.(hit),
    );
  }
  function sample(x: number, z: number, spacing = 0.5): WeatherGroundSample {
    const roof = spaces.rooftop(x, z)?.y;
    const hit = sampleSupport(x, z, spacing);
    if (hit?.kind === "water")
      return { roof, waterY: hit.point.y, groundY: undefined, depression: 0, porosity: 0 };
    if (!hit || (roof !== undefined && roof > hit.point.y + 0.001))
      return { roof, groundY: undefined, depression: 0, porosity: 0.5 };
    return {
      roof,
      groundY: hit.point.y,
      depression: depression(hit, spacing),
      porosity: porosity(hit.material),
    };
  }
  function at(
    cover: WeatherCover3D,
    hit: {
      readonly point: Readonly<Vec3>;
      readonly normal: Readonly<Vec3>;
      readonly material: string;
    },
  ) {
    const { x, y, z } = hit.point;
    const sheltered = spaces.cover(x, y + 0.001, z) !== undefined;
    const top =
      !sheltered && (cover.snowCover > 0 || (hit.normal.y > 0.85 && cover.wetness > 0.48))
        ? supportAt3D(supports, x, z, water)
        : undefined;
    return surfaceWeather3D(cover, {
      sheltered: sheltered || (top?.kind === "water" && y <= top.point.y),
      normalY: hit.normal.y,
      depression: top && Math.abs(top.point.y - y) <= 0.01 ? depression(top, 0.5) : 0,
      porosity: porosity(hit.material),
    });
  }
  return { supports, spaces, sample, at, revision: {} };
}
