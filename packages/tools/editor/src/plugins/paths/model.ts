import { Assets } from "@takten/assets";
import type { EntityId } from "@takten/ecs";
import type { CommandCall, DataRoot } from "@takten/commands";
import {
  bakeCurve2d,
  mat2d,
  sampleCurve2d,
  type Curve2d,
  type CurvePoint,
  type Mat2d,
  type Vec2,
} from "@takten/math";
import {
  PathFollow,
  Paths,
  type PathDef,
  type PathMarker,
  type TerrainProfile,
} from "@takten/path";
import { setHandle, splitPath } from "@takten/path/edit";
import { own } from "@takten/scene";

import type { DataValueName, EditorService, ShownWorld } from "../../client/api";
import { paths as words } from "../../client/messages/paths";

/** Resolves the active `Curve2d` for a `PathFollow` entity, returning `null` once its `.path.json` has been removed. */
export function curveForEntity(shown: ShownWorld, entity: EntityId): Curve2d | null {
  const { world } = shown.app;
  if (!shown.app.components.has(PathFollow.name) || !world.has(entity, PathFollow)) return null;
  const handle = world.getField(entity, PathFollow, "path");
  const paths = shown.app.tryGet(Paths);
  if (handle !== 0 && paths) {
    const live = paths.tryCurve(handle);
    if (live) return live;
    if (paths.isRemoved(handle)) return null;
  }
  // A file that is still loading, or is not saved yet, is taken from the session below.
  const assets = shown.app.tryGet(Assets);
  if (!handle || !assets) return null;
  const file = shown.editor.assetFileOf(assets.nameOf(handle));
  const raw = shown.editor.connection.state.data.get(file);
  return isPathDef(raw) ? bakedCurve(raw) : null;
}

export const PATH_SUFFIX = ".path.json";

/** Valid starter path created by "New" before the user draws on the canvas. */
export const NEW_PATH: PathDef = {
  points: [
    { x: 0, y: 0 },
    { x: 160, y: 0 },
  ],
};

export type PathComponent = "PathFollow" | "PathTerrain2D";

export function entityPath(editor: EditorService, entityId: string, component: PathComponent) {
  const open = editor.document;
  if (open.kind !== "ok" || open.live) return null;
  const fields = own(open.resolved.entities.get(entityId)?.components ?? {}, component);
  if (!fields) return null;
  const assetPath = typeof fields["path"] === "string" ? fields["path"] : "";
  const file = assetPath ? editor.assetFileOf(assetPath) : null;
  const data = file && editor.connection.state.data.get(file);
  return {
    component,
    openFile: open.file,
    entityId,
    assetPath,
    file,
    path: isPathDef(data) ? data : null,
  };
}

const hill: PathDef = {
  points: [
    { x: -144, y: 24 },
    { x: -100, y: -8, out: { x: 28, y: -21 } },
    { x: 0, y: -40, in: { x: -54, y: 0 }, out: { x: 54, y: 0 } },
    { x: 100, y: -8, in: { x: -28, y: -21 } },
    { x: 144, y: 24 },
  ],
  terrain: { kind: "hill", width: 16, baseY: 96 },
};

export const TERRAIN_TEMPLATES = {
  hill,
  road: {
    points: hill.points,
    terrain: { kind: "road", width: 28, endWidth: 48, cap: "round" },
  },
  bank: {
    closed: true,
    points: [
      { x: -142, y: 12, in: { x: 0, y: 50 }, out: { x: 0, y: -52 } },
      { x: -38, y: -74, in: { x: -52, y: 0 }, out: { x: 52, y: 0 } },
      { x: 134, y: -12, in: { x: 0, y: -54 }, out: { x: 0, y: 52 } },
      { x: 32, y: 82, in: { x: 54, y: 0 }, out: { x: -56, y: 0 } },
    ],
    terrain: { kind: "bank", width: 16, joint: "round" },
  },
} satisfies Record<TerrainProfile["kind"], PathDef>;

/** Change topology with the profile in one write, keeping settings shared by both surfaces. */
export function terrainPath(path: PathDef, kind: TerrainProfile["kind"]): PathDef {
  const { terrain, closed: _closed, ...source } = path;
  if (terrain?.kind === kind) return path;
  const shared = terrain && {
    ...(terrain.repeat !== undefined && { repeat: terrain.repeat }),
    ...(terrain.joint && { joint: terrain.joint }),
    ...(terrain.area !== undefined && { area: terrain.area }),
    ...(terrain.solid !== undefined && { solid: terrain.solid }),
  };
  const width = terrain?.width ?? (kind === "road" ? 32 : 16);
  if (kind === "bank") return { ...source, closed: true, terrain: { kind, width, ...shared } };
  const cap = terrain && terrain.kind !== "bank" && terrain.cap;
  const open = { width, ...shared, ...(cap && { cap }) };
  if (kind === "road") return { ...source, terrain: { kind, ...open } };
  const bottom = path.points.reduce(
    (y, pt) => Math.max(y, pt.y + Math.max(0, pt.in?.y ?? 0, pt.out?.y ?? 0)),
    -Infinity,
  );
  return { ...source, terrain: { kind, ...open, baseY: bottom + 72 } };
}

/** Pixels. Shorter segments omit curve-handle stubs so handles never crowd each other. */
export const LEAST_STUB_EDGE = 64;
/** Pixels. Shorter segments omit mid-edge add-point handles. */
export const LEAST_MID_EDGE = 36;
/** Screen-pixel distance of a pull-out handle stub from its point. */
const STUB_LENGTH = 24;

const baked = new WeakMap<PathDef, Curve2d>();

export function isPathDef(value: unknown): value is PathDef {
  if (typeof value !== "object" || value === null || !("points" in value)) return false;
  const { points } = value as { points: unknown };
  return Array.isArray(points) && points.length >= 2;
}

/** Memoized curve baking per immutable `PathDef`. */
export function bakedCurve(path: PathDef): Curve2d {
  let curve = baked.get(path);
  if (!curve) {
    curve = bakeCurve2d(path.points, path.closed);
    baked.set(path, curve);
  }
  return curve;
}

const tidy = (value: number): number => Number(value.toFixed(3)) + 0;

/** Primary marker attached to point `index`, if any. */
export function markerAt(path: PathDef, index: number): PathMarker | undefined {
  return path.markers?.find(({ at }) => at === index);
}

/**
 * Updates the stop (`wait`) and/or `name` of the primary marker on point `index`.
 * `readPath` requires every marker to have a non-empty `name`, so setting `wait > 0` on an unnamed point assigns a
 * default name (`Point N`). Clearing the name when `wait === 0` (or zeroing `wait` on an auto-named marker) removes it.
 */
export function setPointMarker(
  path: PathDef,
  index: number,
  update: { readonly name?: string; readonly wait?: number },
): PathDef {
  const existing = path.markers ?? [];
  const foundAt = existing.findIndex(({ at }) => at === index);
  const current = foundAt >= 0 ? existing[foundAt] : undefined;
  const fallbackName = words.defaultMarker(index + 1);
  const nextWait =
    update.wait !== undefined ? Math.max(0, Math.round(update.wait)) : (current?.wait ?? 0);
  const rawName = update.name !== undefined ? update.name.trim() : (current?.name ?? "");

  let nextMarker: PathMarker | null;
  if (nextWait === 0 && (rawName === "" || (update.wait === 0 && rawName === fallbackName))) {
    nextMarker = null;
  } else {
    const name = rawName === "" ? fallbackName : rawName;
    nextMarker = nextWait > 0 ? { at: index, name, wait: nextWait } : { at: index, name };
  }

  let nextMarkers: PathMarker[];
  if (foundAt >= 0) {
    nextMarkers = nextMarker
      ? existing.map((m, i) => (i === foundAt ? nextMarker : m))
      : existing.filter((_, i) => i !== foundAt);
  } else {
    nextMarkers = nextMarker ? [...existing, nextMarker] : [...existing];
  }

  const { markers: _ignored, ...rest } = path;
  return nextMarkers.length === 0 ? rest : { ...rest, markers: nextMarkers };
}

/**
 * Splits a segment at `distance` using De Casteljau (`splitPath`) so the curve shape is unchanged. When `movedTo` is
 * given (e.g. while dragging the mid-edge handle), moves the inserted point there while keeping its split handles.
 */
export function splitSegmentAt(
  path: PathDef,
  distance: number,
  movedTo?: Vec2,
): { readonly path: PathDef; readonly index: number } {
  const result = splitPath(path, distance);
  if (!movedTo) return result;
  const points = result.path.points.map((point, i) =>
    i === result.index ? { ...point, x: movedTo.x, y: movedTo.y } : point,
  );
  return { path: { ...result.path, points }, index: result.index };
}

/**
 * Toggles a point between a smooth symmetric curve (handles along its neighbour tangent) and a sharp corner.
 * Useful for keyboard-only editing as well as quick smoothing from the point tag.
 */
export function togglePointCurve(path: PathDef, index: number): PathDef {
  const point = path.points[index];
  if (!point) return path;
  if (point.in || point.out) {
    return setHandle(setHandle(path, index, "in", undefined), index, "out", undefined);
  }
  const n = path.points.length;
  const prev = index > 0 ? path.points[index - 1] : path.closed ? path.points[n - 1] : undefined;
  const next = index < n - 1 ? path.points[index + 1] : path.closed ? path.points[0] : undefined;
  let dx = 0;
  let dy = 0;
  if (prev && next) {
    dx = next.x - prev.x;
    dy = next.y - prev.y;
  } else if (next) {
    dx = next.x - point.x;
    dy = next.y - point.y;
  } else if (prev) {
    dx = point.x - prev.x;
    dy = point.y - prev.y;
  }
  const span = Math.hypot(dx, dy);
  if (span < 1e-6) return path;
  const arm = Math.min(48, Math.max(16, span * 0.2));
  const out = { x: tidy((dx / span) * arm), y: tidy((dy / span) * arm) };
  const hasPrev = prev !== undefined;
  const hasNext = next !== undefined;
  if (hasPrev && hasNext) return setHandle(path, index, "out", out, true);
  if (hasNext) return setHandle(path, index, "out", out, false);
  return setHandle(path, index, "in", { x: tidy(-out.x), y: tidy(-out.y) }, false);
}

export interface HandleStub {
  readonly index: number;
  readonly side: "in" | "out";
  readonly at: Vec2;
  readonly tether: Vec2;
}

/**
 * Computes fainter pull-out curve-handle stubs for corner points that do not have a handle on an adjacent segment yet.
 * Only emitted when the segment is long enough on screen that the stub cannot crowd the point or the mid-edge dot.
 */
export function stubHandlesOf(
  path: PathDef,
  curve: Curve2d,
  matrix: Readonly<Mat2d>,
  pixel: number,
): readonly HandleStub[] {
  const { points, closed = false } = path;
  const n = points.length;
  const segCount = closed ? n : n - 1;
  const sample = { x: 0, y: 0, tangentX: 1, tangentY: 0 };
  const stubs: HandleStub[] = [];
  const toW = (x: number, y: number): Vec2 => mat2d.transformPoint({ x: 0, y: 0 }, matrix, x, y);

  for (let i = 0; i < segCount; i++) {
    const nextIndex = (i + 1) % n;
    const a = points[i] as CurvePoint;
    const b = points[nextIndex] as CurvePoint;
    const dStart = curve.points[i] as number;
    const dEnd = i + 1 < n ? (curve.points[i + 1] as number) : curve.length;
    const segLen = dEnd - dStart;
    const aWorld = toW(a.x, a.y);
    const bWorld = toW(b.x, b.y);
    const worldChord = Math.hypot(bWorld.x - aWorld.x, bWorld.y - aWorld.y);
    if (segLen <= 1e-6 || worldChord < LEAST_STUB_EDGE * pixel) continue;

    if (!a.out) {
      sampleCurve2d(curve, dStart + Math.min(segLen * 0.15, 1), sample);
      const dirWorld = toW(a.x + sample.tangentX, a.y + sample.tangentY);
      const ux = dirWorld.x - aWorld.x;
      const uy = dirWorld.y - aWorld.y;
      const uLen = Math.hypot(ux, uy);
      if (uLen > 1e-6) {
        const reach = Math.min(STUB_LENGTH * pixel, worldChord * 0.25);
        stubs.push({
          index: i,
          side: "out",
          at: { x: aWorld.x + (ux / uLen) * reach, y: aWorld.y + (uy / uLen) * reach },
          tether: aWorld,
        });
      }
    }

    if (!b.in) {
      sampleCurve2d(curve, dEnd - Math.min(segLen * 0.15, 1), sample);
      const dirWorld = toW(b.x - sample.tangentX, b.y - sample.tangentY);
      const ux = dirWorld.x - bWorld.x;
      const uy = dirWorld.y - bWorld.y;
      const uLen = Math.hypot(ux, uy);
      if (uLen > 1e-6) {
        const reach = Math.min(STUB_LENGTH * pixel, worldChord * 0.25);
        stubs.push({
          index: nextIndex,
          side: "in",
          at: { x: bWorld.x + (ux / uLen) * reach, y: bWorld.y + (uy / uLen) * reach },
          tether: bWorld,
        });
      }
    }
  }
  return stubs;
}

/** Generates a free sibling copy path name, e.g. `assets/paths/rail.path.json` -> `assets/paths/rail-2.path.json`. */
export function freeCopyFile(file: string, isTaken: (candidate: string) => boolean): string {
  const stem = file.endsWith(PATH_SUFFIX) ? file.slice(0, -PATH_SUFFIX.length) : file;
  const base = stem.replace(/-\d+$/, "");
  let n = 2;
  while (isTaken(`${base}-${n}${PATH_SUFFIX}`)) n++;
  return `${base}-${n}${PATH_SUFFIX}`;
}

/** Human-readable name of a value inside a `.path.json` file, for the history panel and conflict resolver. */
export function pathValueName(path: readonly string[]): DataValueName {
  const [section, index, field, axis] = path;
  if (section === "terrain") {
    switch (index) {
      case "width":
      case "endWidth":
      case "repeat":
      case "baseY":
        return { title: words[index], unit: "px" };
      case "kind":
      case "joint":
      case "cap":
      case "area":
      case "solid":
        return { title: words[index] };
      default:
        return { title: words.terrain };
    }
  }
  if (section === "closed") return { title: words.history.closed };
  if (section === "points" && index !== undefined) {
    const label = words.history.point(Number(index) + 1);
    if (field === "x" || field === "y")
      return { title: `${label} ${field.toUpperCase()}`, unit: "px" };
    if (field === "in" || field === "out") {
      const side = field === "in" ? words.history.handleIn : words.history.handleOut;
      const suffix = axis === "x" || axis === "y" ? ` ${axis.toUpperCase()}` : "";
      return { title: `${label} ${side}${suffix}`, unit: "px" };
    }
    return { title: label };
  }
  if (section === "markers" && index !== undefined) {
    const label = words.history.marker(Number(index) + 1);
    if (field === "wait")
      return { title: `${label} ${words.history.markerWait}`, unit: words.steps };
    if (field === "name") return { title: `${label} ${words.history.markerName}` };
    if (field === "at") return { title: `${label} ${words.history.markerAt}` };
    return { title: label };
  }
  return { title: words.title };
}

/** Short subject name for whole-file `document.write` commands on a path file. */
export function describePathChange(commands: readonly CommandCall[]): string | null {
  const write = commands.find(
    ({ name, input }) =>
      name === "document.write" &&
      typeof (input as { readonly file?: unknown }).file === "string" &&
      (input as { readonly file: string }).file.endsWith(PATH_SUFFIX),
  );
  if (!write) return null;
  const file = (write.input as { readonly file: string }).file;
  return file.slice(file.lastIndexOf("/") + 1, -PATH_SUFFIX.length);
}

/** Casts a `PathDef` to `DataRoot` for `document.write`. */
export const asDataRoot = (path: PathDef): DataRoot => path as unknown as DataRoot;
