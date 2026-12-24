import { expect, test } from "bun:test";
import { readVfx, visualEffectsPlugin } from "@takten/animation/vfx";
import { Assets, assetsPlugin, memoryPlugin } from "@takten/assets";
import { createTestGame } from "@takten/build/testing";
import { cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import {
  Billboard3D,
  Decal3D,
  graphics3D,
  Model3D,
  particleBindings3D,
  Surface3D,
} from "@takten/graphics3d";
import { detHypot } from "@takten/math";
import { CharacterMotor3D } from "@takten/physics3d";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { effectLimits, headlessRender } from "@takten/render";
import {
  currentSceneContext,
  defineScene,
  enterScene,
  provideScenes,
  scenesPlugin,
} from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transform3D, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { effects, flight } from "./effects";
import { layers } from "./layers";
import { models } from "./models";
import type { Team } from "./operators";
import { Collected, Eliminated, Frag, relayEntity, Shot, Soldier } from "./state";
import { footfall, snowTracks, Tracks } from "./tracks";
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
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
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

test("blast and elimination compositions fit together inside mobile low-tier drawable limits", async () => {
  const blast = readVfx(
    await Bun.file(import.meta.dir + "/../assets/fx/blast.vfx.json").json(),
    "fx/blast.vfx.json",
  );
  const elimination = readVfx(
    await Bun.file(import.meta.dir + "/../assets/fx/elimination.vfx.json").json(),
    "fx/elimination.vfx.json",
  );
  const copies = (doc: ReturnType<typeof readVfx>) =>
    doc.layers.reduce((sum, layer) => sum + (layer.placement?.count ?? 1), 0);
  expect(copies(blast) + copies(elimination)).toBeLessThanOrEqual(effectLimits.low.drawables);
  const embers = blast.layers.find((layer) => layer.id === "embers");
  const heights = Object.values(embers?.keys?.y ?? {}).map((stop) =>
    typeof stop === "object" ? Number(stop.value) : Number(stop),
  );
  expect(Math.min(...heights)).toBeGreaterThanOrEqual(0);
});

test("effects flush impacts on slow frames, grow flight pool past three grenades, and clear on rollback", () =>
  runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const app = yield* buildApp(
        createApp({ presentationEntities: 512, deterministic: true, rollback: true })
          .use(scenesPlugin)
          .use(transformPlugin)
          .use(transform3D())
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(cameraPlugin)
          .use(graphics3D({ storage: "presentation" }))
          .use(headlessRender({ platform, layers }))
          .component(Soldier, Frag, CharacterMotor3D),
      );
      const relay = defineScene({ id: "relay" });
      provideScenes(app, [relay]);
      enterScene(app, relay);
      const view = models(app, currentSceneContext(app)!);
      const player = app.world.spawn();
      addTransform3D(app.world, player);
      app.world.add(player, Soldier, { slot: 0, health: 100 });
      app.world.add(player, CharacterMotor3D);
      const dummyTeam = {
        socket: () => undefined,
      } as unknown as Team;
      const fire = effects(app, view, player, dummyTeam);
      const flying = flight(app, view);

      // Slow frame (dt = 0.25s > tracer life) must still flush wall impact billboards & chips.
      const shot = Shot.factory();
      shot.owner = player;
      shot.victim = player;
      shot.x = 0;
      shot.z = 0;
      shot.endX = 4;
      shot.endZ = 0;
      shot.distance = 4;
      shot.wall = true;
      shot.precision = true;
      fire.draw(0.25, [shot], false);
      fire.draw(0.016, [], false);
      let visibleBillboards = 0;
      app.presentation.query(Billboard3D).each((_, sprite) => {
        if (sprite.visible) visibleBillboards++;
      });
      expect(visibleBillboards).toBeGreaterThan(0);

      // More than three live grenades must grow the visual pool safely without throwing.
      const frags = Array.from({ length: 5 }, (_, i) => {
        const id = app.world.spawn();
        addTransform3D(app.world, id, { x: i, y: 1, z: 0 });
        app.world.add(id, Frag, { vx: 1, vy: 0, vz: 0, fuse: 60 });
        return id;
      });
      flying(0.5, false, 1 / 60);
      let visibleFrags = 0;
      app.presentation.query(Model3D).each((_, m) => {
        if (m.visible) visibleFrags++;
      });
      expect(visibleFrags).toBe(5);
      // Advance grenade position once, then hold dt === 0 for 30 frames (paused): ribbons must stay intact.
      for (const id of frags)
        app.world.setField(id, Transform3D, "x", app.world.getField(id, Transform3D, "x") + 0.3);
      flying(0.5, false, 1 / 60);
      const ribbonPoints = () =>
        Array.from(particleBindings3D(app)).reduce(
          (sum, b) => sum + (b.kind === "strip" ? b.points.length : 0),
          0,
        );
      const beforePause = ribbonPoints();
      expect(beforePause).toBeGreaterThanOrEqual(10);
      for (let i = 0; i < 30; i++) flying(0.5, false, 0);
      expect(ribbonPoints()).toBe(beforePause);
      for (const id of frags) app.world.destroyImmediate(id);
      flying(0.5, false, 1 / 60);

      // Timeline seek/rewind clears active transient FX cleanly.
      app.notifyTimelineSeek(-10);
      visibleBillboards = 0;
      app.presentation.query(Billboard3D).each((_, sprite) => {
        if (sprite.visible) visibleBillboards++;
      });
      expect(visibleBillboards).toBe(0);
    }),
    headlessPlatform({
      readFile: (file) => Bun.file(import.meta.dir + "/../assets/" + file).bytes(),
    }),
  ));

test("tracks differentiate left/right stride splay, slide trenches, and cache cell raycasts", () =>
  runTest(
    Effect.gen(function* () {
      const platform = yield* Headless;
      const app = yield* buildApp(
        createApp({ presentationEntities: 256 })
          .use(scenesPlugin)
          .use(transformPlugin)
          .use(transform3D())
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(cameraPlugin)
          .use(graphics3D({ storage: "presentation" }))
          .use(headlessRender({ platform, layers }))
          .resource(Tracks),
      );
      const relay = defineScene({ id: "relay" });
      provideScenes(app, [relay]);
      enterScene(app, relay);
      const view = models(app, currentSceneContext(app)!);
      const trail = app.world.resource(Tracks);
      footfall(trail, 10, 0, { x: 0, y: 0, z: 0 }, 0, -1, -0.14, false);
      footfall(trail, 12, 0, { x: 0.05, y: 0, z: -0.05 }, 0, -1, 0.14, false);
      footfall(trail, 14, 1, { x: 2, y: 0, z: 0 }, 1, 0, 0.14, true);

      let raycasts = 0;
      const drawTracks = snowTracks(app, view);
      drawTracks(20, 0, 0, () => {
        raycasts++;
        return true;
      });
      // First two prints sit inside the same 0.75 m cell and share one visibility query.
      expect(raycasts).toBe(2);

      const prints: { scaleX: number; scaleY: number; qy: number }[] = [];
      app.presentation.query(Decal3D, Transform3D).each((_, prim, pose) => {
        if (!prim.visible) return;
        prints.push({ scaleX: pose.scaleX, scaleY: pose.scaleY, qy: pose.qy });
      });
      expect(prints).toHaveLength(3);
      // Every print keeps positive scaleX for GPU instancing & front-face winding.
      expect(prints.every((p) => p.scaleX > 0)).toBe(true);
      // Slide trench is elongated along travel direction.
      expect(prints.some((p) => p.scaleY > 0.9)).toBe(true);
      // Left and right normal prints have distinct outward toe-splay angles.
      const normalPrints = prints.filter((p) => p.scaleY < 0.7);
      expect(normalPrints).toHaveLength(2);
      expect(normalPrints[0]!.qy).not.toBeCloseTo(normalPrints[1]!.qy, 3);
    }),
    headlessPlatform({
      readFile: (file) => Bun.file(import.meta.dir + "/../assets/" + file).bytes(),
    }),
  ));
