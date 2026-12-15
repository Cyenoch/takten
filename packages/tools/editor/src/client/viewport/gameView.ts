import { Camera2D, cameraView } from "@takten/camera";
import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { View2D } from "@takten/render";
import { GlobalTransform2D } from "@takten/transform";

/** What the game's camera `entity` shows on a screen of `size`: its frame in the edit view, as in Play. */
export function gameCameraView(
  { world }: App,
  entity: EntityId,
  size: { readonly width: number; readonly height: number },
): View2D {
  const cam = world.get(entity, Camera2D);
  const { tx: x, ty: y } = world.get(entity, GlobalTransform2D);
  const { bounded, minX, minY, maxX, maxY } = cam;
  const bounds = bounded && maxX > minX && maxY > minY ? { minX, minY, maxX, maxY } : undefined;
  return cameraView(cam, { x, y, zoom: cam.zoom, rotation: cam.rotation }, size, { bounds });
}
