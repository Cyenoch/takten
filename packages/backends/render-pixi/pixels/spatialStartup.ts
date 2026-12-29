import { assetsPlugin } from "@takten/assets";
import { createGameApp, type GameModule } from "@takten/build/runtime";
import { cameraPlugin } from "@takten/camera";
import { authoring as cameras } from "@takten/camera/authoring";
import { createApp, FRAME_ORDER } from "@takten/core";
import { graphics3D, Surface3D } from "@takten/graphics3d";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { Platform } from "@takten/platform";
import { webPlatform } from "@takten/platform/web";
import { Render, surfaceHandle, type SurfaceProgram } from "@takten/render";
import {
  buildScene,
  ComponentRegistry,
  currentSceneContext,
  parseDocument,
  presentationPart,
} from "@takten/scene";
import { spritePlugin } from "@takten/sprite";
import { authoring as sprite } from "@takten/sprite/authoring";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";
import { Effect } from "effect";

import { pixiRender, pixiText, PixiText } from "../src/index";
import { check, close, shots } from "./report";
import { BACKEND, deviceChecks, LAYERS, trackDevices } from "./scene";

declare const TEST_SHADOW_RECEIVER: SurfaceProgram;

export async function startup() {
  const file = "start.scene";
  const names = { layer: ["ground", "actors", "offscreen", "ui"] };
  const registry = new ComponentRegistry({ names }).use(transform, cameras, graphics, sprite);
  const entities = {
    camera: {
      domain: "presentation",
      Transform3D: { z: 3 },
      Camera3D: { projection: "orthographic", height: 2 },
    },
    box: {
      domain: "presentation",
      Transform3D: {},
      Primitive3D: { kind: "box" },
      Surface3D: { kind: "basic", color: "#0088ff", shader: surfaceHandle(TEST_SHADOW_RECEIVER) },
    },
    sky: { domain: "presentation", Transform3D: {}, Light3D: { kind: "ambient", intensity: 2 } },
  };
  const source = parseDocument(JSON.stringify({ entities }), file, registry);
  const room = buildScene(file, { registry, documents: new Map([[file, source]]) });
  let warmed = false;
  let publications = 0,
    frames = 0;
  let release: () => void;
  const game: GameModule = {
    inputs: [],
    configure(options) {
      const builder = createApp(options)
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(cameraPlugin)
        .use(graphics3D({ storage: "presentation" }))
        .use(pixiRender({ layers: LAYERS, backend: BACKEND, antialias: false }))
        .use(textPlugin())
        .use(pixiText());
      builder.startup((app) => {
        app.presentation.onAdd(Surface3D, () => publications++);
        app.fork(
          app
            .get(PixiText)
            .warmUp("Arrival", { font: 0, size: 16 })
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  warmed = true;
                }),
              ),
            ),
        );
      });
      builder.presentationFrame(
        "surface inputs",
        (app) => () => {
          if (++frames !== 1) return;
          const entity = presentationPart(app, currentSceneContext(app)!.instance!, "box")!;
          const spatial = app.get(Render).spatial;
          if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
          const writer = spatial.bindUniforms(
            { world: "presentation", entity },
            TEST_SHADOW_RECEIVER,
          );
          writer.commit({ uniforms: {} });
          release = () => writer.release();
        },
        FRAME_ORDER.poseInput,
      );
      return Effect.succeed(builder);
    },
  };
  const container = document.createElement("div");
  container.style.cssText = "position:fixed;inset:0;width:96px;height:64px";
  document.body.appendChild(container);
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const web = yield* Platform;
          const { devices, gpu } = trackDevices();
          const { app, scene } = yield* createGameApp(game, {
            app: { maxEntities: 64, presentationEntities: 64 },
            documents: { [file]: room },
            startScene: file,
            names,
          }).pipe(
            Effect.provideService(Platform, {
              ...web,
              webGPU: web.webGPU && { ...web.webGPU, gpu },
            }),
          );
          const render = app.get(Render);
          check(
            "queued glyphs are ready before the first pose",
            warmed && !render.pending && frames === 0,
            { warmed, pending: render.pending, frames },
          );
          render.setMaxPixelRatio(1);
          const capture = deviceChecks(app, () => web.getCanvas(), devices, 96, 64);
          const box = presentationPart(app, scene, "box");
          const missing = "entity " + box + " Surface3D.shader requires committed inputs";
          const early = yield* Effect.flip(render.prepare());
          check(
            "only automatic preparation waits for first-frame surface inputs",
            box !== undefined &&
              publications === 1 &&
              frames === 0 &&
              early.detail.includes(missing),
            early.detail,
          );
          app.frame(0);
          const { at, png } = yield* Effect.promise(() => capture.pixels());
          shots["spatial-startup"] = png;
          const pixel = at(48, 32);
          check(
            "first-frame pose input commits the authored surface on the published entity",
            frames === 1 &&
              publications === 1 &&
              box === presentationPart(app, scene, "box") &&
              close([pixel], [[24, 102, 189]]),
            { pixel, frames, publications },
          );
          const generation = render.deviceGeneration;
          release();
          yield* Effect.promise(() => capture.loseGpu());
          const restored = yield* Effect.flip(render.prepare());
          check(
            "preparation on a replacement device still requires committed inputs",
            render.deviceGeneration !== generation && restored.detail.includes(missing),
            restored.detail,
          );
          const draw = yield* Effect.flip(Effect.try(() => app.frame(0)));
          check(
            "draws report the entity whose inputs are missing",
            String(draw.cause).includes(missing),
            String(draw.cause),
          );
        }).pipe(Effect.provide(webPlatform({ container }))),
      ),
    );
  } finally {
    container.remove();
  }
}
