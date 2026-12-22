import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { graphics3D } from "@takten/graphics3d";
import { headlessRender, Render } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { pixiRender } from "./index";

const base = () =>
  createApp({ maxEntities: 8 })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin);

test("offline render selection discloses spatial capability before device acquisition", () => {
  const planar = base().use(pixiRender());
  expect(planar.serviceCapabilities(Render)?.extra?.graphics3D).toBeUndefined();
  const spatial = base().use(graphics3D()).use(pixiRender());
  expect(spatial.serviceCapabilities(Render)?.extra?.graphics3D).toBe(true);
});

test("headless model inspection reads only the published descriptor", () =>
  runTest(
    Effect.gen(function* () {
      const reads: string[] = [];
      const metadata = {
        version: 1,
        scenes: ["Main"],
        defaultScene: "Main",
        clips: [],
        materials: [],
        nodeNames: [],
        bounds: null,
        gltf: {
          asset: { version: "2.0" },
          scenes: [{ name: "Main" }],
          buffers: [{ uri: "0.bin", byteLength: 8 }],
        },
        resources: [{ uri: "0.bin", path: "fox.glb.parts/abc/0.bin" }],
      };
      const platform = {
        fetchText: (path: string) => {
          reads.push(path);
          return Effect.succeed(JSON.stringify(metadata));
        },
        fetchBytes: () => {
          throw new Error("metadata must not load geometry");
        },
      };
      const builder = base().use(graphics3D()).use(headlessRender({ platform }));
      expect(builder.serviceCapabilities(Render)?.extra?.graphics3DInspection).toBe(true);
      expect(reads).toEqual([]);
      const app = yield* buildApp(builder);
      const { spatial } = app.get(Render);
      if (spatial.kind !== "inspection") throw new Error("expected headless inspection");
      const assets = app.get(Assets);
      const handle = assets.byPath("model3d", "fox.glb");
      yield* assets.whenLoaded([handle]);
      expect(spatial.model(handle)?.scenes).toEqual(["Main"]);
      expect(reads).toEqual(["fox.glb"]);
    }),
  ));
