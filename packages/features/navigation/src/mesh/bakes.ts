import { xxHash32Words } from "@takten/math";

import {
  bake,
  groundOf,
  reachOf,
  valuesOf,
  type Box,
  type Decomposition,
  type Portal,
  type RegionGround,
  type Trapezoid,
} from "./bake";
import type { Ground } from "./ground";
import { BakedRegion } from "./region";

/** Regions to keep that may come back: some rooms, or the doors of a large map. A region takes 1 to 3 KB. */
const MAX_KEPT = 4096;

/** Numbers of a cell and of a portal in a file. */
const CELL = 7;
const PORTAL = 7;

/** What `save` writes. Most numbers are in many cells, so lists have their places in `values`. */
interface BakedFile {
  readonly values: readonly number[];
  /** For each region its key, its cells and its portals. */
  readonly regions: readonly (readonly [
    key: number,
    cells: readonly number[],
    portals: readonly number[],
  ])[];
}

/** A region of some ground, which may not be that of the map. */
export interface RegionPlace {
  readonly ground: Ground;
  /** See `regionKey`. */
  readonly key: number;
  readonly box: Box;
  readonly radius: number;
}

/**
 * Baked regions by what they are made from. A region depends on nothing else, so what is in here saves time and never
 * changes a result, whether it comes from the game itself or from a file.
 */
export class BakedRegions {
  /** The ones used last come last. Regions from a file are only finished when they are needed. */
  private readonly kept = new Map<number, Decomposition | BakedRegion>();
  /** How many were baked because they were not in here. */
  baked = 0;

  /** The region, or undefined without ground. */
  get(place: RegionPlace): BakedRegion | undefined {
    const ground = groundAt(place);
    if (ground === undefined) return undefined;
    const id = idOf(ground);
    let found = this.kept.get(id);
    if (found === undefined) {
      found = bake(ground);
      this.baked++;
    } else {
      this.kept.delete(id);
    }
    if (!(found instanceof BakedRegion) && found.cells.length > 0) {
      found = new BakedRegion(found, place.box);
    }
    this.keep(id, found);
    return found instanceof BakedRegion ? found : undefined;
  }

  private keep(id: number, region: Decomposition | BakedRegion): void {
    this.kept.set(id, region);
    if (this.kept.size <= MAX_KEPT) return;
    for (const oldest of this.kept.keys()) {
      this.kept.delete(oldest);
      return;
    }
  }

  /** A text for `load` with these regions. */
  save(places: Iterable<RegionPlace>): string {
    const values: number[] = [];
    const known = new Map<number, number>();
    const put = (v: number): number => {
      let at = known.get(v);
      if (at === undefined) {
        at = values.push(v) - 1;
        known.set(v, at);
      }
      return at;
    };
    const regions: [number, number[], number[]][] = [];
    for (const place of places) {
      const ground = groundAt(place);
      if (ground === undefined) continue;
      const { cells, portals } = this.get(place)?.mesh ?? { cells: [], portals: [] };
      regions.push([
        idOf(ground),
        cells.flatMap((c) => [
          c.area,
          ...[c.y0, c.y1, c.left0, c.left1, c.right0, c.right1].map(put),
        ]),
        portals.flatMap((p) => [p.a, p.b, p.side, ...[p.x0, p.y0, p.x1, p.y1].map(put)]),
      ]);
    }
    if (regions.length > MAX_KEPT) {
      throw new Error(
        `[navigation] the mesh has ${regions.length} regions, but only ${MAX_KEPT} can be loaded; set a larger regionSize in meshNavigation()`,
      );
    }
    return JSON.stringify({ values, regions } satisfies BakedFile);
  }

  load(text: string): void {
    const { values, regions } = JSON.parse(text) as BakedFile;
    for (const [id, cells, portals] of regions) {
      if (this.kept.has(id)) continue;
      const value = (list: readonly number[], i: number) => values[list[i] as number] as number;
      const mesh: { cells: Trapezoid[]; portals: Portal[] } = { cells: [], portals: [] };
      for (let i = 0; i < cells.length; i += CELL) {
        mesh.cells.push({
          area: cells[i] as number,
          y0: value(cells, i + 1),
          y1: value(cells, i + 2),
          left0: value(cells, i + 3),
          left1: value(cells, i + 4),
          right0: value(cells, i + 5),
          right1: value(cells, i + 6),
        });
      }
      for (let i = 0; i < portals.length; i += PORTAL) {
        mesh.portals.push({
          a: portals[i] as number,
          b: portals[i + 1] as number,
          side: portals[i + 2] as number,
          x0: value(portals, i + 3),
          y0: value(portals, i + 4),
          x1: value(portals, i + 5),
          y1: value(portals, i + 6),
        });
      }
      this.keep(id, mesh);
    }
  }
}

function groundAt({ ground, key, box, radius }: RegionPlace): RegionGround | undefined {
  const shapes = ground.near(key, box, reachOf(radius));
  return shapes.length === 0 ? undefined : groundOf(shapes, radius, box);
}

/** 53 bits of a hash of all that a region is made from. */
function idOf(ground: RegionGround): number {
  const words = new Uint32Array(valuesOf(ground).buffer);
  return (xxHash32Words(words, 0) >>> 11) * 2 ** 32 + (xxHash32Words(words, 1) >>> 0);
}
