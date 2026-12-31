import type { QualityTier } from "@takten/render";
import {
  DirectionalLight,
  type Matrix4,
  PointLight,
  type SpotLight,
  Vector2,
  Vector4,
} from "three";
import type { ShadowDepth } from "./shadowDepth";

export const minimumShadowTile = 128;
const resolution = { low: 1024, medium: 2048, high: 4096 };
const guards = { low: 2, medium: 4, high: 8 };

export interface ShadowTile {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly guard: number;
  /** Inclusive texel centres. Bilinear comparisons never straddle a guard band. */
  readonly bounds: Vector4;
}

export type ShadowLight = DirectionalLight | SpotLight | PointLight;

export interface ShadowProjection {
  readonly light: ShadowLight;
  readonly domain: number;
  readonly entity: number;
  readonly tiles: readonly ShadowTile[];
}

/** Stable shader inputs follow the light through camera changes and attachment retirement. */
export class ShadowSample {
  readonly bounds: Vector4[];
  /** Near, far, source radius projected to unit UVs, visibility outside the projection. */
  readonly depth: Vector4[];
  readonly fade = new Vector2();
  /** Fixed PCF radius, maximum PCSS radius (zero for PCF). */
  readonly filter = new Vector2();
  atlas?: ShadowDepth;
  mode: "pcf" | "pcss" = "pcf";
  radius = 0;

  constructor(light: ShadowLight) {
    const faces = light instanceof PointLight ? 6 : light instanceof DirectionalLight ? 4 : 1;
    this.bounds = Array.from({ length: faces }, () => new Vector4());
    this.depth = Array.from(
      { length: light instanceof DirectionalLight ? 4 : 1 },
      () => new Vector4(),
    );
  }
}

// WebGLLights sorts by shadow and projector membership. The bound projection matrix
// identifies the actual slot, including when helpers join the renderer's light list.
export const shadowSamples = new WeakMap<Matrix4, ShadowSample>();

const samples = new WeakMap<ShadowLight, ShadowSample>();

export function shadowSample(light: ShadowLight) {
  let sample = samples.get(light);
  if (!sample) samples.set(light, (sample = new ShadowSample(light)));
  shadowSamples.set(light.shadow.matrix, sample);
  return sample;
}

export function shadowExtent(tile: ShadowTile) {
  return tile.size - 2 * tile.guard;
}

/** A quadtree free list per resolution. An entire light must fit before splitting any node. */
export class ShadowLayout {
  side = 0;
  used = 0;
  guard = 0;
  private readonly free = new Map<number, number[]>();

  begin(tier: QualityTier, limit: number) {
    this.reset(2 ** Math.floor(Math.log2(Math.min(resolution[tier], limit))), guards[tier]);
  }

  reset(side: number, guard: number) {
    this.side = side;
    this.guard = guard;
    this.used = 0;
    for (let size = this.side; size >= minimumShadowTile; size /= 2) {
      const list = this.free.get(size);
      if (list) list.length = 0;
      else this.free.set(size, []);
    }
    this.free.get(this.side)?.push(0);
  }

  allocate(request: number, count: number, reserve = 0): ShadowTile[] | undefined {
    let available = 0;
    for (let size = this.side; size >= minimumShadowTile; size /= 2) {
      available = available * 4 + this.free.get(size)!.length;
      if (
        size > request ||
        available < count ||
        this.used + count * size * size + reserve * minimumShadowTile ** 2 > this.side * this.side
      )
        continue;
      return Array.from({ length: count }, () => this.claim(size)!);
    }
    return undefined;
  }

  /** A saved projection must have exactly the same texel density as the active tile. */
  claim(size: number): ShadowTile | undefined {
    const offset = this.take(size);
    if (offset === undefined) return;
    const x = offset % this.side;
    const y = Math.floor(offset / this.side);
    const inset = this.guard + 0.5;
    const bounds = new Vector4(x + inset, y + inset, x + size - inset, y + size - inset);
    this.used += size * size;
    return { x, y, size, guard: this.guard, bounds: bounds.divideScalar(this.side) };
  }

  /** Merge a free quartet without moving any neighbouring cached projection. */
  release(tile: ShadowTile) {
    this.used -= tile.size ** 2;
    let offset = tile.y * this.side + tile.x;
    for (let size = tile.size; size <= this.side; size *= 2) {
      const list = this.free.get(size)!;
      if (size === this.side || list.length < 3) {
        list.push(offset);
        return;
      }
      const x = tile.x - (tile.x % (2 * size));
      const y = tile.y - (tile.y % (2 * size));
      const origin = y * this.side + x;
      const row = origin + size * this.side;
      const siblings = [origin, origin + size, row, row + size].filter((value) => value !== offset);
      if (siblings.some((value) => !list.includes(value))) {
        list.push(offset);
        return;
      }
      for (const value of siblings) list.splice(list.indexOf(value), 1);
      offset = origin;
    }
  }

  private take(size: number): number | undefined {
    if (size > this.side) return;
    const list = this.free.get(size)!;
    if (list.length) return list.pop()!;
    const origin = this.take(size * 2);
    if (origin === undefined) return;
    const nextRow = origin + size * this.side;
    list.push(nextRow + size, nextRow, origin + size);
    return origin;
  }
}
