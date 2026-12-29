import { Camera2D } from "@takten/camera";
import type { SpatialAA } from "@takten/render";
import { Effect } from "effect";
import { check, shots } from "./report";
import { BACKEND, makeApp } from "./scene";
import { parityScene } from "./spatialParity";

declare const TEST_PARITY_SIZE: [number, number];

export async function spatialParity() {
  const [width, height] = TEST_PARITY_SIZE;
  const aa: { mode: SpatialAA } = { mode: "off" };
  const s = await makeApp(width, height, {
    graphics3D: "presentation",
    aa: () => aa.mode,
    maxEntities: 128,
    presentationEntities: 128,
  });
  try {
    s.world.remove(s.camera, Camera2D);
    const report = await Effect.runPromise(
      parityScene(s.app, aa, () => s.canvas.toDataURL("image/png"))(shots),
    );
    check(
      "the requested backend submitted every matching camera frame",
      report.frames.length > 0 &&
        report.frames.every(
          (frame) => frame.backend === BACKEND && frame.view.quality?.tier === frame.tier,
        ),
      { backend: BACKEND, frames: report.frames.length },
    );
    return report;
  } finally {
    s.dispose();
  }
}
