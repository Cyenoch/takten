import type { EntityId } from "@takten/ecs";
import { Collider2D, frame, Frames } from "@takten/physics2d";
import { mat2d, type Mat2d } from "@takten/math";
import type { EditView } from "./editView";

export const sourceColor = 0x73b6ff;
export const partColor = (active: boolean) => (active ? 0x4fffe6 : 0xb684fa);

// Physics scales child positions and mirrors their rotations, never their shapes.
export function collisionMatrix(frames: Frames, entity: EntityId) {
  const pose = frame();
  frames.of(entity, pose);
  return mat2d.fromTRS(mat2d.identity(), pose.x, pose.y, pose.rotation, 1, 1);
}

export function planarOverlay(
  view: Pick<EditView, "app" | "entity" | "reviewCollision">,
  body: string,
  result: {
    readonly loops?: readonly (readonly number[])[];
    readonly parts: readonly {
      readonly name: string;
      readonly child?: string;
      readonly vertices: readonly number[];
    }[];
  },
  selected: string,
  source: boolean,
) {
  const { world } = view.app;
  const frames = new Frames(world);
  return view.reviewCollision((draw) => {
    const owner = view.entity(body);
    if (owner === undefined) return;
    const origin = collisionMatrix(frames, owner);
    function path(
      vertices: readonly number[],
      color: number,
      width: number,
      matrix: Mat2d,
      x = 0,
      y = 0,
    ) {
      const points: number[] = [];
      const point = { x: 0, y: 0 };
      for (let i = 0; i < vertices.length; i += 2) {
        mat2d.transformPoint(point, matrix, vertices[i]! + x, vertices[i + 1]! + y);
        points.push(point.x, point.y);
      }
      draw.path(points, true, { color, width, alpha: 0.9 });
    }
    if (source) for (const loop of result.loops ?? []) path(loop, sourceColor, 5, origin);
    for (const part of result.parts) {
      const child = part.child ? view.entity(part.child) : undefined;
      const color = partColor(selected === part.name);
      if (child === undefined || !world.has(child, Collider2D)) {
        path(part.vertices, color, 2, origin);
      } else {
        const { offsetX, offsetY } = world.get(child, Collider2D);
        path(part.vertices, color, 2, collisionMatrix(frames, child), offsetX, offsetY);
      }
    }
  });
}
