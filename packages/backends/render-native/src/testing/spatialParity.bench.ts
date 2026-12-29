import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { nativePlatform } from "@takten/platform/native";
import { Render, type SpatialAA } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { encodePng } from "../../../../tools/media/src/models/evidence/image";
import { nativePrimitives } from "../../../../tools/build/src/nativeModel";
import { imageAt } from "../../../render-pixi/pixels/images";
import { parityImages, parityScene } from "../../../render-pixi/pixels/spatialParity";
import { NativeRender, nativeRender } from "../index";

const output = Bun.argv[2];
if (!output) throw new Error("Usage: bun spatialParity.bench.ts <output-directory>");
await mkdir(output, { recursive: true });
const assetRoot = await mkdtemp(join(output, "assets-"));
const shots: Record<string, string> = {};
const run = Effect.gen(function* () {
  const aa: { mode: SpatialAA } = { mode: "off" };
  const app = yield* buildApp(
    createApp({ maxEntities: 128, presentationEntities: 128 })
      .layer(
        nativePlatform({
          assetRoot,
          storageDir: assetRoot,
          width: 384,
          height: 256,
          title: "Spatial camera parity",
          presentMode: "immediate",
        }),
      )
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage: "presentation" }))
      .use(nativeRender({ aa: () => aa.mode })),
  );
  const render = app.get(Render);
  assert(render instanceof NativeRender && render.host);
  const { pixelWidth, pixelHeight } = render.host.windowInfo();
  render.resize(pixelWidth, pixelHeight, 1);
  return yield* parityScene(app, aa)(shots);
});

try {
  const primitives = nativePrimitives();
  await Bun.write(join(assetRoot, primitives.name), primitives.content);
  for (const name of parityImages) {
    const { width, height, data } = imageAt(name)!;
    await Bun.write(
      join(assetRoot, name + ".png"),
      await encodePng(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width, height),
    );
  }
  const report = await Effect.runPromise(Effect.scoped(run));
  await Bun.write(join(output, "parity.json"), JSON.stringify(report, null, 2));
  assert(report.frames.every((frame) => frame.backend === "native"));
} finally {
  await rm(assetRoot, { recursive: true, force: true });
  for (const [name, png] of Object.entries(shots))
    await Bun.write(join(output, name + ".png"), Uint8Array.fromBase64(png.split(",")[1]!));
}
