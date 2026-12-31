import type { App } from "@takten/core";
import { mat2d, rectContains, type Rect } from "@takten/math";
import {
  showsLayer,
  viewAt,
  type RenderApi,
  type FrameDiagnosticHandle,
  type View,
} from "@takten/render";
import { sceneEntity } from "@takten/scene/runtime";
import { Transform2D } from "@takten/transform";

export function displayedCameras(render: RenderApi): { view: View; target?: number }[] {
  return [
    ...render.targetViews.flatMap(({ texture }) => {
      const view = render.displayedTarget(texture);
      return view ? [{ view, target: texture }] : [];
    }),
    ...render.displayedViews.map((view) => ({ view })),
  ];
}

/** Keep World identity without sending a World or a live camera object over the wire. */
export function capturedCameras(render: RenderApi, game: App["world"]) {
  return displayedCameras(render).map(({ view, target }) => ({
    camera: view.camera,
    world:
      view.cameraWorld && view.cameraWorld !== game ? ("presentation" as const) : ("game" as const),
    ...(view.seat !== undefined && { seat: view.seat }),
    kind: view.kind,
    ...(target !== undefined && { target }),
    viewport: { ...view.viewport },
    ...(view.kind === "2d" && { matrix: { ...view.matrix } }),
    layerMask: view.layerMask,
  }));
}

/** Read one observer's submitted frame before a later frame can replace the displayed cameras. */
export function collectDisplayedFrame(app: App, render: RenderApi, capture: FrameDiagnosticHandle) {
  const diagnostic = capture.consume();
  if (!diagnostic)
    throw new Error(
      `[render] active Render service (${render.backend}) did not produce a frame diagnostic at step ${app.stepIndex}`,
    );
  return {
    step: app.stepIndex,
    cameras: capturedCameras(render, app.world),
    backend: render.diagnosticBackend,
    deviceGeneration: render.deviceGeneration,
    pending: render.pending,
    diagnostic,
  };
}

export interface DisplayedFrame {
  readonly presentationRevision?: string;
  readonly step: number;
  readonly hash: string;
  readonly cameras: ReturnType<typeof capturedCameras>;
}

/** Associate the centre pixel with the frontmost submitted part in the displayed camera. */
export function markerSamples(
  render: RenderApi,
  world: App["world"],
  canvas: Rect,
  camera: string,
  ids: readonly string[],
) {
  const cameraEntity = sceneEntity(world, camera);
  const view = render.displayedViews.find(
    (candidate) => candidate.camera === cameraEntity && (candidate.cameraWorld ?? world) === world,
  );
  if (view?.kind !== "2d") return [];
  const parts = render.drawnParts();
  return ids.flatMap((id) => {
    const entity = sceneEntity(world, id);
    if (entity === undefined || !world.has(entity, Transform2D)) return [];
    const primitive = world.inspect(entity)?.components.Primitive2D;
    if (
      !primitive?.visible ||
      primitive.alpha !== 1 ||
      typeof primitive.fill !== "number" ||
      (primitive.fill & 255) !== 255
    )
      return [];
    const { x, y } = world.get(entity, Transform2D);
    const at = render.worldToScreen(x, y, view);
    if (viewAt(render.displayedViews, at.x, at.y) !== view) return [];
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i]!;
      const screen = render.layers.defs[part.layer]?.space === "screen";
      if ((!screen && !showsLayer(view, part.layer)) || mat2d.isFlat(part.matrix)) continue;
      const inverse = mat2d.invert(mat2d.identity(), part.matrix);
      const point = mat2d.transformPoint(
        { x: 0, y: 0 },
        inverse,
        screen ? at.x : x,
        screen ? at.y : y,
      );
      if (!rectContains(part.bounds, point.x, point.y) || (part.hit && !part.hit(point.x, point.y)))
        continue;
      if (screen || part.entity !== entity || part.layer !== primitive.layer) return [];
      return [
        {
          id,
          entity,
          rgb: primitive.fill >>> 8,
          x: Math.floor(canvas.x + (at.x * canvas.width) / render.size.width),
          y: Math.floor(canvas.y + (at.y * canvas.height) / render.size.height),
        },
      ];
    }
    return [];
  });
}
