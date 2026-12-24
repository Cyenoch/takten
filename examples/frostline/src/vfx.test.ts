import { expect, test } from "bun:test";
import { visualEffectsPlugin } from "@takten/animation/vfx";
import { Assets, assetsPlugin, memoryPlugin } from "@takten/assets";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Billboard3D, Model3D, Surface3D } from "@takten/graphics3d";
import { detHypot } from "@takten/math";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import {
  currentSceneContext,
  defineScene,
  enterScene,
  provideScenes,
  scenesPlugin,
} from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { Collected, Eliminated, relayEntity, Soldier } from "./state";
import { createEffects } from "./vfx";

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
      const relay = defineScene({ id: "relay" });
      const menu = defineScene({ id: "menu" });
      provideScenes(app, [relay, menu]);
      enterScene(app, relay);
      const fx = createEffects(app, currentSceneContext(app)!);
      const ice = assets.texture("fx/ice.png");
      const plate = assets.asset("model3d", "fx/plate.glb");
      const unrelated = assets.texture("boot.png");
      yield* assets.whenLoaded();
      app.frame(0);
      app.frame(0);
      platform.pressMemory("critical");
      expect(assets.status(unrelated).state).toBe("released");
      const at = { x: 0, y: 0, z: 0 };
      fx.pickup(at, 1);
      fx.eliminate(at, 2);
      fx.blast(at, 3);
      enterScene(app, menu);
      app.frame(0);
      app.frame(0);
      expect(assets.status(ice).state).toBe("released");
      expect(assets.status(plate).state).toBe("released");
      enterScene(app, relay);
      const replay = createEffects(app, currentSceneContext(app)!);
      yield* assets.whenLoaded();
      replay.pickup(at, 3);
      replay.eliminate(at, 4);
      replay.blast(at, 5);
    }),
    headlessPlatform({
      readFile: (file) => Bun.file(import.meta.dir + "/../assets/" + file).bytes(),
    }),
  ));

test("a visible elimination scatters masked armor and collecting a supply draws ice at its location", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app, platform } = game;
    const { world, presentation } = app;
    const player = relayEntity(world, "player");
    const assets = app.get(Assets);
    const plate = assets.asset("model3d", "fx/plate.glb");
    const ice = assets.asset("texture", "fx/ice.png");
    for (const handle of [
      assets.asset("vfx", "fx/elimination.vfx.json"),
      assets.asset("vfx", "fx/pickup.vfx.json"),
      assets.asset("vfx", "fx/blast.vfx.json"),
      plate,
      ice,
    ]) {
      expect(assets.status(handle).state).toBe("loaded");
    }

    function press(frames: number, ...codes: string[]) {
      for (const code of codes) platform.input.emit({ type: "keydown", code });
      game.frame(frames);
      for (const code of codes) platform.input.emit({ type: "keyup", code });
    }

    const impacts: { x: number; z: number }[] = [];
    const supplies: { x: number; z: number }[] = [];
    app.onStepEvent(Eliminated, ({ x, z }) => impacts.push({ x, z }));
    app.onStepEvent(Collected, ({ x, z }) => supplies.push({ x, z }));

    function fragments() {
      const pieces: { distance: number; cutoff: number; mode: string }[] = [];
      presentation.query(Model3D, Surface3D, Transform3D).each((_, model, surface, pose) => {
        if (model.source !== plate || !model.visible) return;
        pieces.push({
          distance: detHypot(pose.x - impact.x, pose.z - impact.z),
          cutoff: surface.alphaCutoff,
          mode: surface.alphaMode,
        });
      });
      return pieces;
    }

    press(15, "KeyS");
    press(43, "KeyA", "ArrowLeft");
    expect(world.get(player, Soldier).kills).toBe(1);
    expect(impacts).toHaveLength(1);
    const impact = impacts[0]!;
    const opening = fragments();
    expect(opening.length).toBeGreaterThan(1);
    expect(opening.every((piece) => piece.mode === "mask")).toBe(true);
    expect(opening.every((piece) => piece.distance < 1)).toBe(true);

    const pause = app.time.hold(0);
    const hash = game.stateHash;
    game.frame(60);
    pause.release();
    expect(game.stateHash).toBe(hash);
    expect(fragments()).toEqual(opening);
    game.frame(10);
    const spread = fragments();
    expect(spread.some((piece) => piece.distance > 1)).toBe(true);
    expect(Math.max(...spread.map((piece) => piece.cutoff))).toBeLessThan(
      Math.max(...opening.map((piece) => piece.cutoff)),
    );
    game.frame(50);
    expect(fragments()).toHaveLength(0);

    function crystals() {
      const distances: number[] = [];
      presentation.query(Billboard3D, Transform3D).each((_, sprite, pose) => {
        if (sprite.texture === ice && sprite.visible)
          distances.push(detHypot(pose.x - supply.x, pose.z - supply.z));
      });
      return distances;
    }

    expect(world.get(player, Soldier).armor).toBe(50);
    press(19, "KeyW");
    press(124, "KeyD");
    press(58, "KeyW");
    expect(world.get(player, Soldier).armor).toBe(75);
    expect(supplies).toHaveLength(1);
    const supply = supplies[0]!;
    const pickup = crystals();
    expect(pickup.length).toBeGreaterThan(1);
    expect(pickup.every((distance) => distance < 1.5)).toBe(true);
    game.frame(32);
    expect(crystals()).toHaveLength(0);
  } finally {
    await game.close();
  }
});
