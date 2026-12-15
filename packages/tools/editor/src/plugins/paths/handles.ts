import { isNullEntity, type EntityId } from "@takten/ecs";
import { mat2d, sampleCurve2d, type Mat2d, type Vec2 } from "@takten/math";
import type { PathDef } from "@takten/path";
import { removePoint, setHandle } from "@takten/path/edit";
import { own } from "@takten/scene";
import { ChildOf, GlobalTransform2D } from "@takten/transform";

import {
  canvasColor,
  canvasHandles,
  onStep,
  pointIn,
  t,
  toWorld,
  type EntityOutline,
  type Handle,
  type ShownWorld,
  type Viewport,
  type ViewportHandles,
} from "../../client/api";
import {
  asDataRoot,
  bakedCurve,
  curveForEntity,
  isPathDef,
  LEAST_MID_EDGE,
  markerAt,
  splitSegmentAt,
  stubHandlesOf,
} from "./model";
import { curveHandleTagFor, pointTagFor } from "./tag";

const sample = { x: 0, y: 0, tangentX: 1, tangentY: 0 };

/** Parent-to-world matrix for an entity in the edit view (identity when the entity has no transformed parent). */
export function parentMatrix(viewport: Viewport, id: string): Mat2d {
  const open = viewport.editor.document;
  if (open.kind !== "ok") return mat2d.identity();
  const entity = open.resolved.entities.get(id);
  if (!entity) return mat2d.identity();
  const inherit = entity.components["Inherit2D"];
  const space = inherit?.["position"] === false ? inherit["within"] : entity.parent;
  const parent = typeof space === "string" ? viewport.matrix(space, id) : null;
  return parent ? { ...parent } : mat2d.identity();
}

/** Parent-to-world matrix from the ECS world, for `EntityOutline` (which receives `ShownWorld`). */
function parentMatrixOf(shown: ShownWorld, entity: EntityId): Mat2d {
  const { world } = shown.app;
  const parent = world.getTarget(entity, ChildOf);
  if (isNullEntity(parent) || !world.has(parent, GlobalTransform2D)) return mat2d.identity();
  const { a, b, c, d, tx, ty } = world.get(parent, GlobalTransform2D);
  return { a, b, c, d, tx, ty };
}

/** Draws the Bezier curve of a selected `PathFollow` entity in its parent's coordinate space. */
export const pathOutline: EntityOutline = {
  component: "PathFollow",
  outlines(shown, entity) {
    const curve = curveForEntity(shown, entity);
    if (!curve) return [];
    const matrix = parentMatrixOf(shown, entity);
    const out: number[] = [];
    const p = { x: 0, y: 0 };
    for (let i = 0; i < curve.polyline.length; i += 2) {
      mat2d.transformPoint(p, matrix, curve.polyline[i] as number, curve.polyline[i + 1] as number);
      out.push(p.x, p.y);
    }
    return [{ points: out, closed: curve.closed }];
  },
};

function readPathFile(
  viewport: Viewport,
  assetPath: string,
): { readonly file: string; readonly path: PathDef } | null {
  if (assetPath === "") return null;
  const file = viewport.editor.assetFileOf(assetPath);
  const raw = viewport.editor.connection.state.data.get(file);
  return isPathDef(raw) ? { file, path: raw } : null;
}

/**
 * Draws the `distance` indicator dot (since the edit view never steps) and marker/stop badges for selected `PathFollow`
 * entities.
 */
export const pathExtras: ViewportHandles = {
  component: "PathFollow",
  create(viewport) {
    return {
      draw(draw) {
        const open = viewport.editor.document;
        if (open.kind !== "ok") return;
        const px = viewport.pixel;
        for (const id of viewport.selection) {
          const follow = own(open.resolved.entities.get(id)?.components ?? {}, "PathFollow");
          const assetPath = typeof follow?.["path"] === "string" ? follow["path"] : "";
          const loaded = readPathFile(viewport, assetPath);
          if (!loaded) continue;
          const { path } = loaded;
          const curve = bakedCurve(path);
          const matrix = parentMatrix(viewport, id);
          if (matrix.a * matrix.d === matrix.b * matrix.c) continue;

          // Separate dot where `distance` (and sideways `offset`) currently sits.
          const distance = typeof follow?.["distance"] === "number" ? follow["distance"] : 0;
          const offset = typeof follow?.["offset"] === "number" ? follow["offset"] : 0;
          const backwards = follow?.["backwards"] === true;
          sampleCurve2d(curve, distance, sample);
          const onCurve = toWorld(matrix, sample.x, sample.y);
          const localX = sample.x - sample.tangentY * offset;
          const localY = sample.y + sample.tangentX * offset;
          const at = toWorld(matrix, localX, localY);
          if (Math.abs(offset) > 1e-4) {
            draw.line(onCurve.x, onCurve.y, at.x, at.y, {
              color: canvasColor.accent,
              alpha: 0.6,
              width: 1.5,
            });
          }
          // Direction tick along tangent in world space.
          const sign = backwards ? -1 : 1;
          const ahead = toWorld(
            matrix,
            localX + sign * sample.tangentX,
            localY + sign * sample.tangentY,
          );
          const dx = ahead.x - at.x;
          const dy = ahead.y - at.y;
          const len = Math.hypot(dx, dy);
          if (len > 1e-6) {
            const tip = { x: at.x + (dx / len) * 12 * px, y: at.y + (dy / len) * 12 * px };
            draw.line(at.x, at.y, tip.x, tip.y, { color: canvasColor.accent, width: 2 });
          }
          draw.circle(at.x, at.y, 6 * px, { color: 0xffffff, fill: true });
          draw.circle(at.x, at.y, 4.5 * px, { color: canvasColor.accent, fill: true });

          // Stop / marker indicators on points.
          for (let i = 0; i < path.points.length; i++) {
            const marker = markerAt(path, i);
            if (!marker) continue;
            const pt = path.points[i] as Vec2;
            const worldPt = toWorld(matrix, pt.x, pt.y);
            draw.circle(worldPt.x, worldPt.y, 8 * px, {
              color: canvasColor.accent,
              alpha: 0.85,
              width: 1.5,
            });
            const badge =
              marker.wait && marker.wait > 0
                ? `${marker.name} · ${marker.wait} ${t.paths.steps}`
                : marker.name;
            draw.text(worldPt.x + 10 * px, worldPt.y - 16 * px, badge, {
              color: canvasColor.accent,
              size: 11,
            });
          }
        }
      },
    };
  },
};

/**
 * Interactive handles for `PathFollow` points, curve handles (`in`/`out` with Shift symmetry), pull-out stubs and
 * mid-edge add-point handles (`splitPath`). Built on the shared `canvasHandles`.
 */
export const pathHandles: ViewportHandles = canvasHandles(
  "PathFollow",
  ({ viewport, id, value }): readonly Handle[] => {
    const assetPath = typeof value("path") === "string" ? String(value("path")) : "";
    const loaded = readPathFile(viewport, assetPath);
    if (!loaded) return [];
    const { file, path } = loaded;
    const matrix = parentMatrix(viewport, id);
    if (matrix.a * matrix.d === matrix.b * matrix.c) return [];
    const curve = bakedCurve(path);
    const { points, closed = false } = path;
    const handles: Handle[] = [];

    // 1. Existing vertex points.
    for (let i = 0; i < points.length; i++) {
      const point = points[i]!;
      const at = toWorld(matrix, point.x, point.y);
      handles.push({
        at,
        cursor: "move",
        label: "paths.movePoint",
        tag: { content: pointTagFor(viewport, id, i) },
        commandsAt(pointer) {
          const to = pointIn(viewport, matrix, pointer);
          return [
            { name: "data.set", input: { file, path: ["points", String(i), "x"], value: to.x } },
            { name: "data.set", input: { file, path: ["points", String(i), "y"], value: to.y } },
          ];
        },
        ...(points.length > 2 && {
          remove: () => [
            {
              name: "document.write",
              input: { file, document: asDataRoot(removePoint(path, i)) },
            },
          ],
        }),
      });

      // 2. Existing curve handles (`in` and `out`), tethered to their vertex.
      for (const side of ["in", "out"] as const) {
        const offset = point[side];
        if (!offset) continue;
        handles.push({
          at: toWorld(matrix, point.x + offset.x, point.y + offset.y),
          tether: at,
          cursor: "move",
          label: "paths.setHandle",
          tag: { content: curveHandleTagFor(viewport, id, i, side) },
          commandsAt(pointer) {
            const to = pointIn(viewport, matrix, pointer);
            const rel = {
              x: onStep(to.x - point.x, 0.001),
              y: onStep(to.y - point.y, 0.001),
            };
            const next = Math.hypot(rel.x, rel.y) < 1e-3 ? undefined : rel;
            return [
              {
                name: "document.write",
                input: {
                  file,
                  document: asDataRoot(setHandle(path, i, side, next, pointer.shift)),
                },
              },
            ];
          },
          remove: () => [
            {
              name: "document.write",
              input: {
                file,
                document: asDataRoot(setHandle(path, i, side, undefined, false)),
              },
            },
          ],
        });
      }
    }

    // 3. Fainter pull-out curve-handle stubs on corner points with enough room.
    for (const stub of stubHandlesOf(path, curve, matrix, viewport.pixel)) {
      const point = points[stub.index]!;
      handles.push({
        at: stub.at,
        tether: stub.tether,
        adds: true,
        cursor: "move",
        label: "paths.setHandle",
        tag: { content: curveHandleTagFor(viewport, id, stub.index, stub.side) },
        commandsAt(pointer) {
          const to = pointIn(viewport, matrix, pointer);
          const rel = {
            x: onStep(to.x - point.x, 0.001),
            y: onStep(to.y - point.y, 0.001),
          };
          const next = Math.hypot(rel.x, rel.y) < 1e-3 ? undefined : rel;
          return [
            {
              name: "document.write",
              input: {
                file,
                document: asDataRoot(setHandle(path, stub.index, stub.side, next, pointer.shift)),
              },
            },
          ];
        },
      });
    }

    // 4. Fainter mid-edge add-point handles using De Casteljau `splitPath`.
    const segCount = closed ? points.length : points.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = points[i]!;
      const b = points[(i + 1) % points.length]!;
      const aWorld = toWorld(matrix, a.x, a.y);
      const bWorld = toWorld(matrix, b.x, b.y);
      if (Math.hypot(bWorld.x - aWorld.x, bWorld.y - aWorld.y) < LEAST_MID_EDGE * viewport.pixel) {
        continue;
      }
      const dStart = curve.points[i] as number;
      const dEnd = i + 1 < points.length ? (curve.points[i + 1] as number) : curve.length;
      const midDist = (dStart + dEnd) / 2;
      sampleCurve2d(curve, midDist, sample);
      const midWorld = toWorld(matrix, sample.x, sample.y);
      handles.push({
        at: midWorld,
        adds: true,
        cursor: "copy",
        label: "paths.addPoint",
        tag: { content: pointTagFor(viewport, id, i + 1) },
        commandsAt(pointer) {
          const nearMid =
            Math.hypot(pointer.x - midWorld.x, pointer.y - midWorld.y) <= 2 * viewport.pixel;
          const { path: next } = splitSegmentAt(
            path,
            midDist,
            nearMid ? undefined : pointIn(viewport, matrix, pointer),
          );
          return [{ name: "document.write", input: { file, document: asDataRoot(next) } }];
        },
      });
    }

    return handles;
  },
);
