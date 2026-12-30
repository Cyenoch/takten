import { DataReader } from "@takten/assets";
import { bakeCurve2d, locateOnCurve2d, type CurvePoint, type Vec2 } from "@takten/math";
import { readPath, type PathDef, type PathMarker } from "./paths";

/** The editor and loaded path use the same geometry and validation. */
export function previewTerrain(path: PathDef) {
  if (!path.terrain) return undefined;
  return readPath(new DataReader(path, "path")).terrain;
}

/*
 * The edits of a path tool. Each returns a new definition and leaves the old one alone, which is the undo. Markers stay
 * on their points.
 */

function withPoints(
  path: PathDef,
  points: readonly CurvePoint[],
  moved: (at: number) => number | undefined,
): PathDef {
  const { markers, ...rest } = path;
  if (!markers) return { ...rest, points };
  const kept = markers.flatMap((marker): PathMarker[] => {
    const at = moved(marker.at);
    return at === undefined ? [] : [{ ...marker, at }];
  });
  return kept.length === 0 ? { ...rest, points } : { ...rest, points, markers: kept };
}

function checkIndex(index: number, last: number): void {
  if (!Number.isInteger(index) || index < 0 || index > last) {
    throw new Error(`[path] there is no point ${index}; expected 0 to ${last}`);
  }
}

/** Adds a point before point `index`, or at the end when `index` is the number of points. */
export function insertPoint(path: PathDef, index: number, point: CurvePoint): PathDef {
  checkIndex(index, path.points.length);
  return withPoints(
    path,
    [...path.points.slice(0, index), point, ...path.points.slice(index)],
    (at) => (at >= index ? at + 1 : at),
  );
}

/** Removes a point and its markers. */
export function removePoint(path: PathDef, index: number): PathDef {
  checkIndex(index, path.points.length - 1);
  return withPoints(
    path,
    path.points.filter((_, i) => i !== index),
    (at) => (at === index ? undefined : at > index ? at - 1 : at),
  );
}

/**
 * Sets the handle of a point, or removes it with undefined. `symmetric` gives the other side the opposite handle, which
 * makes the path smooth there.
 */
export function setHandle(
  path: PathDef,
  index: number,
  side: "in" | "out",
  handle: Readonly<Vec2> | undefined,
  symmetric = false,
): PathDef {
  checkIndex(index, path.points.length - 1);
  const { in: into, out, ...position } = path.points[index] as CurvePoint;
  const opposite = handle && { x: 0 - handle.x, y: 0 - handle.y };
  const handles = { in: into, out, [side]: handle };
  if (symmetric) handles[side === "in" ? "out" : "in"] = opposite;
  const point: CurvePoint = {
    ...position,
    ...(handles.in && { in: handles.in }),
    ...(handles.out && { out: handles.out }),
  };
  return { ...path, points: path.points.map((old, i) => (i === index ? point : old)) };
}

const lerp = (a: Vec2, b: Vec2, t: number): Vec2 => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
});

/**
 * Adds a point at a distance along the path, e.g. from `closestDistanceOnCurve2d`, without changing the shape. Also says
 * which point it is. Where the path has a point already, that one is returned.
 */
export function splitPath(
  path: PathDef,
  distance: number,
): { readonly path: PathDef; readonly index: number } {
  const { points } = path;
  const curve = bakeCurve2d(points, path.closed);
  const at = curve.closed
    ? distance - curve.length * Math.floor(distance / curve.length)
    : Math.min(Math.max(distance, 0), curve.length);
  const existing = curve.points.indexOf(at);
  if (existing !== -1) return { path, index: existing };

  let before = curve.points.length - 1;
  while (before >= 0 && (curve.points[before] as number) >= at) before--;
  const after = (before + 1) % points.length;
  const a = points[before] as CurvePoint;
  const b = points[after] as CurvePoint;
  const place = { offset: 0, parameter: 0 };
  locateOnCurve2d(curve, at, place);
  const { parameter: t } = place;
  if (!a.out && !b.in) {
    return { path: insertPoint(path, before + 1, lerp(a, b, t)), index: before + 1 };
  }

  // De Casteljau: both halves of a cubic Bezier curve are cubic Bezier curves.
  const control = (i: number): Vec2 => ({
    x: curve.segments[place.offset + i * 2] as number,
    y: curve.segments[place.offset + i * 2 + 1] as number,
  });
  const ab = lerp(control(0), control(1), t);
  const bc = lerp(control(1), control(2), t);
  const cd = lerp(control(2), control(3), t);
  const left = lerp(ab, bc, t);
  const right = lerp(bc, cd, t);
  const { x, y } = lerp(left, right, t);
  const split = insertPoint(path, before + 1, {
    x,
    y,
    in: { x: left.x - x, y: left.y - y },
    out: { x: right.x - x, y: right.y - y },
  });
  const next = after === 0 ? 0 : before + 2;
  const shortened = split.points.map((point, i) => ({
    ...point,
    ...(i === before && a.out && { out: { x: a.out.x * t, y: a.out.y * t } }),
    ...(i === next && b.in && { in: { x: b.in.x * (1 - t), y: b.in.y * (1 - t) } }),
  }));
  return { path: { ...split, points: shortened }, index: before + 1 };
}
