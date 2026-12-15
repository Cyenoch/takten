import { AREA_GROUND, checkArea } from "../areas";
import { InputWatch } from "../derive";
import type { MeshShape } from "./bake";

export interface NavMeshPolygon {
  /**
   * Outline, x and y in turn; it may be concave. With a list of outlines, the ground is what an odd number of them
   * encloses, so holes of this polygon alone are outlines inside the outer one.
   */
  readonly points: readonly number[] | readonly (readonly number[])[];
  /** Kind of ground; default `AREA_GROUND`. Where polygons overlap, the last one counts. */
  readonly area?: number;
}

export interface NavMeshSource {
  readonly polygons: readonly NavMeshPolygon[];
  /** Outlines without ground, wherever they overlap the polygons. */
  readonly holes?: readonly (readonly number[])[];
}

/** Ground that comes from other parts of the World, such as tiles or colliders. */
export interface NavMeshFeed {
  /**
   * Pushes numbers that change whenever `read` would return something else. Called before every query, so keep it
   * cheap. The numbers are only compared, so they may be counters that differ between machines.
   */
  watch(out: number[]): void;
  /**
   * The ground as it is now, in world coordinates. It must depend on nothing but the World. Return it in pieces: where
   * they overlap, the last polygon counts, and holes cut through all of them. A piece that has not changed must be the
   * same object as before, and is never modified. Only the parts of a mesh around other pieces are baked again.
   */
  read(): readonly NavMeshSource[];
}

const isList = (points: NavMeshPolygon["points"]): points is readonly (readonly number[])[] =>
  typeof points[0] === "object";

/** Checks ground from outside; `where` goes in front of the names in errors. */
export function shapesOf({ polygons, holes = [] }: NavMeshSource, where = ""): MeshShape[] {
  const shape = (name: string, points: NavMeshPolygon["points"], area: number): MeshShape => {
    const outlines = isList(points) ? points : [points];
    for (const o of outlines) {
      if (o.length >= 6 && o.length % 2 === 0 && o.every(Number.isFinite)) continue;
      throw new Error(
        `[navigation] mesh ${where}${name} needs at least 3 points as finite x and y in turn, got ${o.length} numbers`,
      );
    }
    return { area, outlines };
  };
  return [
    ...polygons.map(({ points, area = AREA_GROUND }, i) => {
      checkArea(area);
      return shape(`polygon ${i}`, points, area);
    }),
    ...holes.map((points, i) => shape(`hole ${i}`, points, 0)),
  ];
}

/** The feeds of a map. `T` is what it makes of a piece. */
export class Feeds<T> {
  private readonly feeds: NavMeshFeed[] = [];
  private readonly last = new InputWatch();
  private sources: readonly (readonly NavMeshSource[])[] = [];
  private made: readonly T[][] = [];

  add(feed: NavMeshFeed): void {
    this.feeds.push(feed);
  }

  /** Whether a feed may have other ground than at the last call. */
  changed(): boolean {
    if (this.feeds.length === 0) return false;
    return this.last.changed((out) => {
      for (const feed of this.feeds) {
        const at = out.push(0);
        feed.watch(out);
        out[at - 1] = out.length - at;
      }
    });
  }

  /** What `make` makes of all pieces, or has made of them before. `where` goes in front of the names in errors. */
  read(make: (source: NavMeshSource, where: string) => T): T[] {
    const sources = this.feeds.map((feed) => feed.read());
    const made = sources.map((pieces, i) => {
      const before = this.sources[i] ?? [];
      const known = this.made[i] ?? [];
      // Most pieces are where they were: only what is between the first and the last difference has to be looked up.
      const shorter = Math.min(before.length, pieces.length);
      let first = 0;
      while (first < shorter && pieces[first] === before[first]) first++;
      let cut = 0;
      while (cut < shorter - first && pieces.at(-1 - cut) === before.at(-1 - cut)) cut++;
      const moved = new Map<NavMeshSource, T>();
      for (let k = first; k < before.length - cut; k++) {
        moved.set(before[k] as NavMeshSource, known[k] as T);
      }
      const next = known.slice(0, first);
      for (const piece of pieces.slice(first, pieces.length - cut)) {
        next.push(moved.get(piece) ?? make(piece, `feed ${i}: `));
      }
      return next.concat(known.slice(known.length - cut));
    });
    this.sources = sources;
    this.made = made;
    return made.length === 1 ? (made[0] as T[]) : made.flat();
  }
}

/** Marks an outline that belongs to the same shape as the one before. */
const SAME_SHAPE = -1;

/** Layout: the number of outlines, then for each its area and how many numbers follow, then those. */
export function writeGround(source: NavMeshSource, ground: Float64Array): void {
  const data = [0];
  for (const { area, outlines } of shapesOf(source)) {
    outlines.forEach((points, i) => {
      (data[0] as number)++;
      data.push(i === 0 ? area : SAME_SHAPE, points.length);
      for (const v of points) data.push(v);
    });
  }
  if (data.length > ground.length) {
    throw new Error(
      `[navigation] the mesh needs maxPoints ${Math.ceil((data.length - 1) / 2)}, but it is ${(ground.length - 1) / 2}`,
    );
  }
  ground.fill(0);
  ground.set(data);
}

export function readGround(ground: Float64Array): MeshShape[] {
  const shapes: { area: number; outlines: number[][] }[] = [];
  let at = 1;
  for (let i = 0; i < (ground[0] as number); i++) {
    const area = ground[at] as number;
    const end = at + 2 + (ground[at + 1] as number);
    const points = Array.from(ground.subarray(at + 2, end));
    if (area === SAME_SHAPE) shapes.at(-1)?.outlines.push(points);
    else shapes.push({ area, outlines: [points] });
    at = end;
  }
  return shapes;
}
