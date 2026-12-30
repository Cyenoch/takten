import { createDataAssets, DataReader, type AssetsApi, type DataFiles } from "@takten/assets";
import { bakeCurve2d, sampleCurve2d, type Curve2d, type CurvePoint } from "@takten/math";

import { Paths } from "./layer";
import { readTerrain, type BakedTerrain, type TerrainProfile } from "./terrain";

export { Paths };

/** A name for a point of a path, reported when a follower passes it. */
export interface PathMarker {
  /** Index in `points`, so it stays on its point when the shape changes. */
  readonly at: number;
  readonly name: string;
  /** Steps that a follower stands still here. */
  readonly wait?: number;
}

/** A path as written in code or in a JSON file. Coordinates are in the space of the follower's parent. */
export interface PathDef {
  /** Connects the last point to the first one. */
  readonly closed?: boolean;
  readonly points: readonly CurvePoint[];
  readonly markers?: readonly PathMarker[];
  readonly terrain?: TerrainProfile;
}

/** A point of a path with its markers. */
export interface PathPlace {
  readonly distance: number;
  readonly names: readonly string[];
  /** The longest wait of its markers, in steps. */
  readonly wait: number;
}

interface BakedPath {
  readonly curve: Curve2d;
  readonly terrain?: BakedTerrain;
  readonly places: readonly PathPlace[];
}

export interface PathsApi {
  /** Handle of a path written in code, usable at once. Equal definitions share one handle. */
  define(def: PathDef): number;
  /** Handle of a JSON file. Await `app.get(Assets).whenLoaded()` before the first step that uses it. */
  file(path: string): number;
  /**
   * For editors: swaps a path that may be in use, between two steps. Throws on an invalid definition without changing
   * the old one.
   */
  replacePath(path: string, def: PathDef): number;
  /**
   * For editors: removes a previously loaded path file so readers see `undefined` / empty state instead of stale data,
   * and follower systems skip it cleanly until restored via `replacePath`.
   */
  removePath(path: string): void;
  /** True when `handle` belongs to a path removed via `removePath`. */
  isRemoved(handle: number): boolean;
  /** The curve behind a handle, or `undefined` when unloaded, handle 0, or removed. */
  tryCurve(handle: number): Curve2d | undefined;
  /** The marker places behind a handle, or `undefined` when unloaded, handle 0, or removed. */
  tryPlaces(handle: number): readonly PathPlace[] | undefined;
  /** The curve behind a handle, for `sampleCurve2d` and `closestDistanceOnCurve2d`. Throws if it is not loaded. */
  curve(handle: number): Curve2d;
  /** Geometry accepted together with the path. Ordinary motion paths have no terrain. */
  terrain(handle: number): BakedTerrain | undefined;
  /** The points with markers, from the start of the path to its end. Throws like `curve`. */
  places(handle: number): readonly PathPlace[];
}

function readHandle(r: DataReader): { x: number; y: number } {
  r.only("x", "y");
  return { x: r.at("x").number(), y: r.at("y").number() };
}

function readPoint(r: DataReader): CurvePoint {
  r.only("x", "y", "in", "out");
  return {
    x: r.at("x").number(),
    y: r.at("y").number(),
    in: r.optional("in", readHandle, undefined),
    out: r.optional("out", readHandle, undefined),
  };
}

/** The format of path files. */
export function readPath(r: DataReader): BakedPath {
  r.only("closed", "points", "markers", "terrain");
  const points = r.at("points").list().map(readPoint);
  const closed = r.optional("closed", (c) => c.boolean(), false);
  const markers = r.optional("markers", (m) => m.list().map((x) => readMarker(x, points)), []);
  let curve: Curve2d;
  try {
    curve = bakeCurve2d(points, closed);
  } catch (cause) {
    return r.at("points").fail(cause instanceof Error ? cause.message : String(cause));
  }
  const terrain = r.optional("terrain", (field) => readTerrain(field, curve), undefined);
  return { curve, places: placesOf(curve, markers), terrain };
}

function readMarker(r: DataReader, points: readonly CurvePoint[]): Required<PathMarker> {
  r.only("at", "name", "wait");
  const name = r.at("name").string();
  if (name === "") r.at("name").fail("a marker needs a name");
  return {
    at: r.at("at").integer(0, points.length - 1),
    name,
    wait: r.optional("wait", (w) => w.integer(0, 0xffffffff), 0),
  };
}

function placesOf(curve: Curve2d, markers: readonly Required<PathMarker>[]): PathPlace[] {
  const places = new Map<number, { distance: number; names: string[]; wait: number }>();
  for (const { at, name, wait } of markers) {
    const distance = curve.points[at] as number;
    const place = places.get(distance) ?? { distance, names: [], wait: 0 };
    place.names.push(name);
    place.wait = Math.max(place.wait, wait);
    places.set(distance, place);
  }
  return [...places.values()].sort((a, b) => a.distance - b.distance);
}

/**
 * Evenly spaced points on a curve as `[x, y, x, y, ...]`, e.g. for an outline of `@takten/shapes`. `spacing` is changed
 * a little so that it divides the length. A closed curve does not repeat its first point.
 */
export function samplePoints(curve: Curve2d, spacing: number): number[] {
  if (!(spacing > 0)) throw new Error(`[path] spacing must be above 0, got ${spacing}`);
  const count = Math.max(1, Math.round(curve.length / spacing));
  const sample = { x: 0, y: 0, tangentX: 1, tangentY: 0 };
  return Array.from({ length: curve.closed ? count : count + 1 }, (_, i) => {
    const { x, y } = sampleCurve2d(curve, (curve.length * i) / count, sample);
    return [x, y];
  }).flat();
}

export function createPaths(
  assets: AssetsApi,
  files: DataFiles | undefined,
): PathsApi & { release(): void } {
  const data = createDataAssets<PathDef, BakedPath>(assets, "path", readPath, files, {
    readInSteps: true,
  });
  const removed = new Set<string>();
  const isRemoved = (handle: number): boolean => handle !== 0 && removed.has(assets.nameOf(handle));
  const tryGet = (handle: number): BakedPath | undefined => {
    if (handle === 0 || isRemoved(handle)) return undefined;
    return data.get(handle);
  };
  const get = (handle: number): BakedPath => {
    const path = tryGet(handle);
    if (path) return path;
    if (isRemoved(handle)) {
      throw new Error(`[path] "${assets.nameOf(handle)}" was removed`);
    }
    // Skipping a follower until its file arrives would make the simulation depend on loading times.
    throw new Error(
      handle === 0
        ? "[path] no path is set (handle 0)"
        : `[path] "${assets.nameOf(handle)}" is ${assets.status(handle).state}; await app.get(Assets).whenLoaded() before stepping`,
    );
  };
  return {
    define: (def) => data.inline(def),
    file: (path) => data.file(path),
    replacePath: (path, def) => {
      const handle = data.replace(path, () => readPath(new DataReader(def, `"${path}"`)));
      removed.delete(path);
      return handle;
    },
    removePath: (path) => {
      removed.add(path);
    },
    isRemoved,
    tryCurve: (handle) => tryGet(handle)?.curve,
    tryPlaces: (handle) => tryGet(handle)?.places,
    curve: (handle) => get(handle).curve,
    terrain: (handle) => get(handle).terrain,
    places: (handle) => get(handle).places,
    release: () => data.release(),
  };
}
