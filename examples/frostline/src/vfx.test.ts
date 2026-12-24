import { expect, test } from "bun:test";
import { readVfx, visualEffectsPlugin } from "@takten/animation/vfx";
import { Assets, assetsPlugin, memoryPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { effectLimits } from "@takten/render";
import {
  currentSceneContext,
  defineScene,
  enterScene,
  provideScenes,
  scenesPlugin,
} from "@takten/scene/runtime";
import { Effect } from "effect";
import { VisualEffects } from "@takten/animation/vfx";
test("critical memory pressure keeps idle effects playable until leaving the scene", () =>
  runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const app = yield* buildApp(
        createApp()
          .use(scenesPlugin)
          .use(assetsPlugin)
          .use(memoryPlugin(platform.lifecycle))
          .use(
            visualEffectsPlugin({
              platform,
              spatial: () => ({
                quality: "high",
                captureModels: () => () => true,
                sampleAnchor: () => undefined,
                validate() {},
                validateLayer() {},
                create: () => undefined,
              }),
            }),
          ),
      );
      const assets = app.get(Assets);
      // Headless rendering normally keeps every texture and model resident.
      for (const kind of ["texture", "model3d"])
        assets.setLoader(kind, { load: platform.fetchBytes, unload() {}, inUse: () => false });
      const valley = defineScene({ id: "valley" });
      const menu = defineScene({ id: "menu" });
      provideScenes(app, [valley, menu]);
      enterScene(app, valley);
      const fx = app.get(VisualEffects);
      const blast = assets.asset("vfx", "frag-blast.vfx.json");
      const crack = assets.asset("vfx", "shield-crack.vfx.json");
      currentSceneContext(app)!.onCleanup(assets.retain([blast, crack]));
      const ice = assets.texture("fx/fracture.png");
      const flare = assets.texture("flare.png");
      const unrelated = assets.texture("contact.png");
      yield* assets.whenLoaded();
      app.frame(0);
      app.frame(0);
      platform.pressMemory("critical");
      expect(assets.status(unrelated).state).toBe("released");
      const at = { x: 0, y: 0, z: 0, seed: 42 };
      fx.play(blast, at);
      fx.play(crack, at);
      enterScene(app, menu);
      app.frame(0);
      app.frame(0);
      expect(assets.status(ice).state).toBe("released");
      expect(assets.status(flare).state).toBe("released");
      enterScene(app, valley);
      currentSceneContext(app)!.onCleanup(assets.retain([blast, crack]));
      yield* assets.whenLoaded();
      fx.play(blast, at);
      fx.play(crack, at);
    }),
    headlessPlatform({
      readFile: (file) => Bun.file(import.meta.dir + "/../assets/" + file).bytes(),
    }),
  ));

test("blast and shield compositions fit together inside mobile low-tier drawable limits", async () => {
  const blast = readVfx(
    await Bun.file(import.meta.dir + "/../assets/frag-blast.vfx.json").json(),
    "frag-blast.vfx.json",
  );
  const shield = readVfx(
    await Bun.file(import.meta.dir + "/../assets/shield-crack.vfx.json").json(),
    "shield-crack.vfx.json",
  );
  const copies = (doc: ReturnType<typeof readVfx>) =>
    doc.layers.reduce((sum, layer) => sum + (layer.placement?.count ?? 1), 0);
  expect(copies(blast) + copies(shield)).toBeLessThanOrEqual(effectLimits.low.drawables);
  const embers = blast.layers.find((layer) => layer.id === "frag-blast");
  const heights = Object.values(embers?.keys?.y ?? {}).map((stop) =>
    typeof stop === "object" ? Number(stop.value) : Number(stop),
  );
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(0);
});
