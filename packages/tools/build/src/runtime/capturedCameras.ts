import type { RenderApi, View } from "@takten/render";

/** Keep World identity without sending a World or a live camera object over the wire. */
export function capturedCameras(render: RenderApi) {
  const camera = (view: View, target?: number) => ({
    camera: view.camera,
    world: view.cameraWorld ? ("presentation" as const) : ("game" as const),
    kind: view.kind,
    ...(target !== undefined && { target }),
    viewport: { ...view.viewport },
    layerMask: view.layerMask,
  });
  return [
    ...render.targetViews.map(({ view, texture }) => camera(view, texture)),
    ...render.views.map((view) => camera(view)),
  ];
}

export interface DisplayedFrame {
  readonly step: number;
  readonly hash: string;
  readonly cameras: ReturnType<typeof capturedCameras>;
}
