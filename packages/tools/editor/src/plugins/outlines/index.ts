import type { EntityId } from "@takten/ecs";
import { AudioSource2D } from "@takten/audio";
import { CameraZone } from "@takten/camera";
import { LightOccluder2D, PointLight2D } from "@takten/light2d";
import { mat2d, type Mat2d, type Vec2 } from "@takten/math";
import { NavLink, NavObstacle } from "@takten/navigation";
import { Collider2D, RayCast2D, ShapeKind } from "@takten/physics2d";
import { screenToWorld } from "@takten/render";
import { GlobalTransform2D } from "@takten/transform";
import { Effect, Layer } from "effect";

import {
  definePlugin,
  EditorServiceKey,
  gameCameraView,
  type EntityOutline,
  type Outline,
  type ShownWorld,
} from "../../client/api";
import { entityIcons } from "./icons";

const CIRCLE_POINTS = 128;
/** Pixels from the corner of a camera's view to each side. */
const BRACKET = 18;

const placeOf = ({ app }: ShownWorld, entity: EntityId): Mat2d => {
  const { a, b, c, d, tx, ty } = app.world.get(entity, GlobalTransform2D);
  return { a, b, c, d, tx, ty };
};

/** What ignores the scale of its entity. */
function unscaled({ a, b, tx, ty }: Mat2d): Mat2d {
  return mat2d.fromTRS(mat2d.identity(), tx, ty, Math.atan2(b, a), 1, 1);
}

function placed(matrix: Readonly<Mat2d>, points: readonly number[], closed: boolean): Outline {
  const out: number[] = [];
  const p = { x: 0, y: 0 };
  for (let i = 0; i < points.length; i += 2) {
    mat2d.transformPoint(p, matrix, points[i] as number, points[i + 1] as number);
    out.push(p.x, p.y);
  }
  return { points: out, closed };
}

/** From the positive x axis, clockwise on screen. */
function arc(x: number, y: number, radius: number, from: number, to: number): number[] {
  const pieces = Math.max(2, Math.ceil((CIRCLE_POINTS * (to - from)) / (2 * Math.PI)));
  return Array.from({ length: pieces + 1 }, (_, i) => {
    const angle = from + ((to - from) * i) / pieces;
    return [x + Math.cos(angle) * radius, y + Math.sin(angle) * radius];
  }).flat();
}

const circle = (x: number, y: number, radius: number) => arc(x, y, radius, 0, 2 * Math.PI);

function boxAround(x: number, y: number, halfWidth: number, halfHeight: number): number[] {
  const [left, right] = [x - halfWidth, x + halfWidth];
  const [top, bottom] = [y - halfHeight, y + halfHeight];
  return [left, top, right, top, right, bottom, left, bottom];
}

/** The points in use of a fixed array. */
const take = (points: readonly number[], count: number) => points.slice(0, 2 * count);

const pointLight: EntityOutline = {
  component: "PointLight2D",
  outlines(viewport, entity) {
    const { range, cone } = viewport.app.world.get(entity, PointLight2D);
    const { a, b, tx, ty } = placeOf(viewport, entity);
    if (cone >= 2 * Math.PI) return [{ points: circle(tx, ty, range), closed: true }];
    const axis = Math.atan2(b, a);
    const edge = arc(tx, ty, range, axis - cone / 2, axis + cone / 2);
    return [{ points: [tx, ty, ...edge], closed: true }];
  },
};

const camera: EntityOutline = {
  component: "Camera2D",
  always: true,
  outlines(viewport, entity) {
    const view = gameCameraView(viewport.app, entity, viewport.editor.project.viewSize);
    const { x: left, y: top, width, height } = view.viewport;
    const corners = boxAround(left + width / 2, top + height / 2, width / 2, height / 2);
    const frame = Array.from({ length: 4 }, (_, i) =>
      screenToWorld(view, corners[2 * i] as number, corners[2 * i + 1] as number),
    );
    return frame.map((corner, i) => {
      const arm = (to: { readonly x: number; readonly y: number }) => {
        const length = Math.hypot(to.x - corner.x, to.y - corner.y);
        const part = Math.min(BRACKET * viewport.pixel, length / 4) / length;
        return [corner.x + (to.x - corner.x) * part, corner.y + (to.y - corner.y) * part];
      };
      const [before, after] = [frame[(i + 3) % 4] as Vec2, frame[(i + 1) % 4] as Vec2];
      return { points: [...arm(before), corner.x, corner.y, ...arm(after)], closed: false };
    });
  },
};

const collider: EntityOutline = {
  component: "Collider2D",
  kind: "collision",
  outlines(viewport, entity) {
    const c = viewport.app.world.get(entity, Collider2D);
    const matrix = unscaled(placeOf(viewport, entity));
    const { offsetX: x, offsetY: y, radius, halfHeight } = c;
    const vertices = () => take(c.vertices, c.vertexCount).map((v, i) => v + (i % 2 ? y : x));
    switch (c.shape) {
      case ShapeKind.Circle:
        return [placed(matrix, circle(x, y, radius), true)];
      case ShapeKind.Box:
        return [placed(matrix, boxAround(x, y, c.halfWidth, halfHeight), true)];
      case ShapeKind.Capsule: {
        const top = arc(x, y - halfHeight, radius, Math.PI, 2 * Math.PI);
        return [placed(matrix, [...top, ...arc(x, y + halfHeight, radius, 0, Math.PI)], true)];
      }
      case ShapeKind.Polygon:
      case ShapeKind.Loop:
        return [placed(matrix, vertices(), true)];
      default:
        return [placed(matrix, vertices(), false)];
    }
  },
};

const occluder: EntityOutline = {
  component: "LightOccluder2D",
  outlines(viewport, entity) {
    const { points, pointCount, closed } = viewport.app.world.get(entity, LightOccluder2D);
    return [placed(placeOf(viewport, entity), take(points, pointCount), closed)];
  },
};

const cameraZone: EntityOutline = {
  component: "CameraZone",
  outlines(viewport, entity) {
    const { width, height } = viewport.app.world.get(entity, CameraZone);
    const { tx, ty } = placeOf(viewport, entity);
    return [{ points: boxAround(tx, ty, width / 2, height / 2), closed: true }];
  },
};

const rayCast: EntityOutline = {
  component: "RayCast2D",
  kind: "collision",
  outlines(viewport, entity) {
    const { targetX, targetY } = viewport.app.world.get(entity, RayCast2D);
    return [placed(placeOf(viewport, entity), [0, 0, targetX, targetY], false)];
  },
};

const obstacle: EntityOutline = {
  component: "NavObstacle",
  outlines(viewport, entity) {
    const { points, pointCount, radius } = viewport.app.world.get(entity, NavObstacle);
    const matrix = placeOf(viewport, entity);
    if (pointCount > 0) return [placed(matrix, take(points, pointCount), true)];
    return [{ points: circle(matrix.tx, matrix.ty, radius), closed: true }];
  },
};

const link: EntityOutline = {
  component: "NavLink",
  outlines(viewport, entity) {
    const { startX, startY, endX, endY } = viewport.app.world.get(entity, NavLink);
    return [placed(placeOf(viewport, entity), [startX, startY, endX, endY], false)];
  },
};

const sound: EntityOutline = {
  component: "AudioSource2D",
  outlines(viewport, entity) {
    const { minDistance, maxDistance } = viewport.app.world.get(entity, AudioSource2D);
    const { tx, ty } = placeOf(viewport, entity);
    return [minDistance, maxDistance].map((r) => ({ points: circle(tx, ty, r), closed: true }));
  },
};

/** What the game does not draw but the author has to see: lights, cameras, colliders, sounds, navigation. */
export const outlinesPlugin = definePlugin({
  name: "editor-outlines",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-outlines";
        const outlines: readonly EntityOutline[] = [
          camera,
          pointLight,
          sound,
          cameraZone,
          link,
          obstacle,
          rayCast,
          collider,
          occluder,
        ];
        for (const outline of outlines) yield* editor.entityOutline(outline, owner);
        for (const icon of entityIcons) yield* editor.entityIcon(icon, owner);
      }),
    ),
});
