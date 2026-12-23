import { mat2d, type Mat2d, type Vec2 } from "@takten/math";
import { colliderVertices } from "@takten/physics2d/authoring";
import type { ComponentType } from "@takten/scene";
import { Effect, Layer } from "effect";

import {
  definePlugin,
  EditorServiceKey,
  fieldHandles,
  onStep,
  pointIn,
  toWorld,
  type FieldHandle,
  type HandlePlace,
} from "../../client/api";
import { pointHandles } from "./points";

const CIRCLE_POINTS = 128;
const TURN = 2 * Math.PI;
/** A cone is as wide as a person would write it. */
const CONE_STEP = { free: Math.PI / 180, snapping: Math.PI / 12 };

const SIDES = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
] as const;
const CORNERS = [
  { x: 1, y: 1 },
  { x: -1, y: 1 },
  { x: -1, y: -1 },
  { x: 1, y: -1 },
] as const;

const placeOf = ({ viewport, id }: HandlePlace): Mat2d => viewport.matrix(id) ?? mat2d.identity();

/** Of what ignores the scale of its entity. */
function unscaled(place: HandlePlace): Mat2d {
  const { a, b, tx, ty } = placeOf(place);
  return mat2d.fromTRS(mat2d.identity(), tx, ty, Math.atan2(b, a), 1, 1);
}

/** Which way a handle on this side goes on the screen. */
function cursorOf(matrix: Readonly<Mat2d>, { x, y }: Vec2): string {
  const angle = Math.atan2(matrix.b * x + matrix.d * y, matrix.a * x + matrix.c * y);
  const eighth = Math.round(angle / (Math.PI / 4)) & 3;
  return (["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"] as const)[eighth] ?? "move";
}

const lengthAt = ({ viewport }: HandlePlace, length: number) =>
  Math.max(viewport.step, onStep(length, viewport.step));

/** A circle can be taken anywhere on its line. The handle says so. */
function circleHandle(
  place: HandlePlace,
  field: string,
  matrix: Readonly<Mat2d>,
  center: Vec2,
): FieldHandle {
  const radius = place.number(field);
  const { x, y } = toWorld(matrix, center.x, center.y);
  const points = Array.from({ length: CIRCLE_POINTS }, (_, i) => {
    const angle = (i * TURN) / CIRCLE_POINTS;
    return [x + Math.cos(angle) * radius, y + Math.sin(angle) * radius];
  }).flat();
  return {
    at: { x: x + radius, y },
    cursor: "ew-resize",
    line: { points, closed: true },
    shows: { fields: [field] },
    fieldsAt: (p) => ({ [field]: lengthAt(place, Math.hypot(p.x - x, p.y - y)) }),
  };
}

/** How far a handle is from the entity along one of the axes of `matrix`. */
function along(matrix: Readonly<Mat2d>, axis: "x" | "y", p: Vec2): number {
  const inverse = mat2d.invert(mat2d.identity(), matrix);
  return mat2d.transformPoint({ x: 0, y: 0 }, inverse, p.x, p.y)[axis];
}

/** Sides and corners of a rectangle around the entity that keeps its middle. */
function centeredHandles(
  place: HandlePlace,
  [width, height]: readonly [string, string],
  matrix: Readonly<Mat2d>,
): FieldHandle[] {
  const [w, h] = [place.number(width) / 2, place.number(height) / 2];
  return [...SIDES, ...CORNERS].map((side) => ({
    at: toWorld(matrix, side.x * w, side.y * h),
    cursor: cursorOf(matrix, side),
    shows: { fields: [width, height] },
    fieldsAt: (p) => ({
      ...(side.x !== 0 && { [width]: lengthAt(place, 2 * Math.abs(along(matrix, "x", p))) }),
      ...(side.y !== 0 && { [height]: lengthAt(place, 2 * Math.abs(along(matrix, "y", p))) }),
    }),
  }));
}

/** A side moves alone: the opposite one stays where it is, so the middle moves along. With Alt the middle stays. */
function boxHandles(place: HandlePlace, matrix: Readonly<Mat2d>): FieldHandle[] {
  const { viewport } = place;
  const before = {
    x: { middle: place.number("offsetX"), half: place.number("halfWidth") },
    y: { middle: place.number("offsetY"), half: place.number("halfHeight") },
  };
  const moved = (axis: "x" | "y", side: number, p: Vec2, keepsMiddle: boolean) => {
    const { middle, half } = before[axis];
    const to = along(matrix, axis, p);
    if (keepsMiddle) return { middle, half: lengthAt(place, Math.abs(to - middle)) };
    const fixed = middle - side * half;
    const size = Math.max(viewport.step, onStep(side * (to - fixed), viewport.step));
    return { middle: onStep(fixed + (side * size) / 2, 0.001), half: size / 2 };
  };
  return [...SIDES, ...CORNERS].map((side) => ({
    at: toWorld(
      matrix,
      before.x.middle + side.x * before.x.half,
      before.y.middle + side.y * before.y.half,
    ),
    cursor: cursorOf(matrix, side),
    shows: { fields: ["halfWidth", "halfHeight"] },
    fieldsAt(p) {
      const x = side.x === 0 ? before.x : moved("x", side.x, p, p.alt);
      const y = side.y === 0 ? before.y : moved("y", side.y, p, p.alt);
      return { offsetX: x.middle, halfWidth: x.half, offsetY: y.middle, halfHeight: y.half };
    },
  }));
}

/** Its round ends, and how far they are apart. */
function capsuleHandles(place: HandlePlace, matrix: Readonly<Mat2d>): FieldHandle[] {
  const [x, y] = [place.number("offsetX"), place.number("offsetY")];
  const [radius, half] = [place.number("radius"), place.number("halfHeight")];
  return SIDES.map((side) => ({
    at: toWorld(matrix, x + side.x * radius, y + side.y * (half + radius)),
    cursor: cursorOf(matrix, side),
    shows: { fields: side.x === 0 ? ["halfHeight"] : ["radius"] },
    fieldsAt: (p): Readonly<Record<string, number>> =>
      side.x === 0
        ? { halfHeight: Math.max(0, lengthAt(place, Math.abs(along(matrix, "y", p) - y) - radius)) }
        : { radius: lengthAt(place, Math.abs(along(matrix, "x", p) - x)) },
  }));
}

/** An end of a line from or to the entity. */
function endHandle(place: HandlePlace, fields: readonly [string, string]): FieldHandle {
  const matrix = placeOf(place);
  return {
    at: toWorld(matrix, place.number(fields[0]), place.number(fields[1])),
    cursor: "move",
    shows: { fields },
    fieldsAt(p) {
      const to = pointIn(place.viewport, matrix, p);
      return { [fields[0]]: to.x, [fields[1]]: to.y };
    },
  };
}

function lightHandles(place: HandlePlace): FieldHandle[] {
  const matrix = unscaled(place);
  const cone = place.number("cone");
  if (cone >= TURN) return [circleHandle(place, "range", matrix, { x: 0, y: 0 })];
  const range = place.number("range");
  const step = place.viewport.snapping ? CONE_STEP.snapping : CONE_STEP.free;
  const edge = (side: 1 | -1): FieldHandle => ({
    at: toWorld(matrix, Math.cos(cone / 2) * range, side * Math.sin(cone / 2) * range),
    cursor: "move",
    shows: { fields: ["cone"] },
    fieldsAt(p) {
      const angle = Math.atan2(along(matrix, "y", p), along(matrix, "x", p));
      const half = side * angle < 0 ? side * angle + TURN : side * angle;
      return { cone: Math.min(TURN, Math.max(step, Math.round((2 * half) / step) * step)) };
    },
  });
  return [
    {
      at: toWorld(matrix, range, 0),
      cursor: cursorOf(matrix, { x: 1, y: 0 }),
      shows: { fields: ["range"] },
      fieldsAt: (p) => ({ range: lengthAt(place, Math.hypot(p.x - matrix.tx, p.y - matrix.ty)) }),
    },
    edge(1),
    edge(-1),
  ];
}

const capacityOf = (component: ComponentType, field: string): number => {
  const type = component.fields.get(field);
  return type?.kind === "list" ? type.capacity / 2 : 0;
};

function colliderHandles(place: HandlePlace): readonly FieldHandle[] {
  const matrix = unscaled(place);
  const [x, y] = [place.number("offsetX"), place.number("offsetY")];
  const shape = place.value("shape");
  if (shape === "circle") return [circleHandle(place, "radius", matrix, { x, y })];
  if (shape === "box") return boxHandles(place, matrix);
  if (shape === "capsule") return capsuleHandles(place, matrix);
  const closed = shape === "polygon" || shape === "loop";
  const offset = toWorld(matrix, x, y);
  const component = place.viewport.editor.registry.get("Collider2D");
  const limits = colliderVertices(shape);
  if (!component || !limits) return [];
  return pointHandles(place, {
    component,
    field: "vertices",
    closed,
    least: limits.min,
    capacity: limits.max,
    matrix: { ...matrix, tx: offset.x, ty: offset.y },
  });
}

const pointsOf =
  (name: string, isClosed: (place: HandlePlace) => boolean) => (place: HandlePlace) => {
    // With a file, the component's own points mean nothing.
    if (place.value("outline")) return [];
    const component = place.viewport.editor.registry.get(name);
    if (!component) return [];
    const closed = isClosed(place);
    return pointHandles(place, {
      component,
      field: "points",
      closed,
      least: closed ? 3 : 2,
      capacity: capacityOf(component, "points"),
      matrix: placeOf(place),
    });
  };

const obstaclePoints = pointsOf("NavObstacle", () => true);

const handles: Readonly<Record<string, (place: HandlePlace) => readonly FieldHandle[]>> = {
  PointLight2D: lightHandles,
  Collider2D: colliderHandles,
  NavObstacle: (place) =>
    place.number("pointCount") > 0
      ? obstaclePoints(place)
      : [circleHandle(place, "radius", placeOf(place), { x: 0, y: 0 })],
  LightOccluder2D: pointsOf("LightOccluder2D", (place) => place.value("closed") === true),
  Polygon2D: pointsOf("Polygon2D", () => true),
  Line2D: pointsOf("Line2D", (place) => place.value("closed") === true),
  NavLink: (place) => [endHandle(place, ["startX", "startY"]), endHandle(place, ["endX", "endY"])],
  RayCast2D: (place) => [endHandle(place, ["targetX", "targetY"])],
  ShapeCast2D: (place) => [endHandle(place, ["targetX", "targetY"])],
  CameraZone: (place) => {
    const { tx, ty } = placeOf(place);
    return centeredHandles(place, ["width", "height"], { ...mat2d.identity(), tx, ty });
  },
  AudioSource2D: (place) =>
    ["minDistance", "maxDistance"].map((field) =>
      circleHandle(place, field, placeOf(place), { x: 0, y: 0 }),
    ),
};

/** What has a size or a shape can be changed where it is seen. */
export const handlesPlugin = definePlugin({
  name: "editor-handles",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        for (const [component, handlesOf] of Object.entries(handles)) {
          yield* editor.viewportHandles(fieldHandles(component, handlesOf), "editor-handles");
        }
      }),
    ),
});
