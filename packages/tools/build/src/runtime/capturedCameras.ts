import type { App } from "@takten/core";
import type { RenderApi, View } from "@takten/render";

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
    layerMask: view.layerMask,
  }));
}

export interface DisplayedFrame {
  readonly presentationRevision?: string;
  readonly step: number;
  readonly hash: string;
  readonly cameras: ReturnType<typeof capturedCameras>;
}
