import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import {
  particleBindings3D,
  sampleParticleMaterial3D,
  Model3D,
  Interior3D,
  Cutaway3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { Camera3D, CameraRig3D } from "@takten/camera";
import { AudioMixer } from "@takten/audio";
import { AudioSource3D, AudioZone3D } from "@takten/audio/spatial3d";
import { LiveInput, readInput } from "@takten/input";
import { Render } from "@takten/render";
import { defineScene, enterScene, registerScene } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { UiApi, type InspectedNode } from "@takten/ui";
import { Effect, Latch, Fiber, Deferred } from "effect";
import { prepared, PreparationFailure } from "@takten/assets";
import { Match, Member, Life, Ring, Squad } from "./match";
import { Action, Motion, Intent, buttons, Aim, OperatorView } from "./control";
import { Transform3D } from "@takten/transform";

test("project start enters the valley, launches from the carrier and hands off to a live motor", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { world } = game.app;
    const stage = game.app.presentation;
    const camera = stage.query(Camera3D, CameraRig3D).first();
    const fov = () => (stage.getField(camera, Camera3D, "fovY") * 180) / Math.PI;
    expect(stage.query(AudioZone3D).count()).toBe(10);
    game.frame();
    expect(stage.getField(camera, Camera3D, "projection")).toBe("perspective");
    expect(fov()).toBeCloseTo(40, 2);
    const match = world.query(Match).first();
    expect(world.getField(match, Match, "phase")).toBe("selecting");
    game.platform.input.emit({ type: "keydown", code: "Enter" });
    game.frame(2);
    expect(world.getField(match, Match, "phase")).toBe("carrier");
    const actors = world.get(match, Match).roster;
    const self = actors[0]!;
    expect(world.getField(self, Member, "controller")).toBe("human");
    game.frame(49);
    expect(fov()).toBeGreaterThan(50);
    game.step(150);
    game.platform.input.emit({ type: "keydown", code: "Space" });
    game.platform.input.emit({ type: "keydown", code: "KeyX" });
    game.frame(3);
    expect(world.getField(self, Motion, "phase")).toBe("descending");
    game.hold("move.right");
    game.frame(24);
    expect(Math.abs(stage.getField(camera, Transform3D, "qz"))).toBeGreaterThan(0.01);
    game.hold("move.right", false);
    game.step(576);
    game.frame();
    expect(world.getField(match, Ring, "phase")).toBe("waiting");
    expect(world.getField(self, Life, "phase")).toBe("alive");
    expect(world.getField(self, Motion, "phase")).toBe("walking");
    expect(world.getField(self, Transform3D, "y")).toBeLessThan(30);
    const { Inventory, Weapon } = await import("./items");
    const gun = world.spawn();
    world.add(gun, Weapon, { gun: "carbine", loaded: 24 });
    world.set(self, Inventory, { guns: [gun, 0 as typeof gun], active: "primary" });
    const pointer = (buttons: number) =>
      game.platform.input.emit({
        type: buttons ? "pointerdown" : "pointerup",
        pointerType: "mouse",
        id: 1,
        x: 360,
        y: 230,
        buttons,
      });
    game.platform.input.emit({ type: "keyup", code: "Space" });
    game.platform.input.emit({ type: "keyup", code: "KeyX" });
    game.hold("move.up");
    game.hold("sprint");
    game.hold("aim.up");
    for (const key of ["Tab", "KeyM"]) {
      game.platform.input.emit({ type: "keydown", code: key });
      game.frame(2);
      game.platform.input.emit({ type: "keyup", code: key });
      game.frame();
      const before = world.getField(self, Transform3D, "z");
      pointer(3);
      game.frame(5);
      const intent = world.get(self, Intent);
      expect(intent.captured).toBe(true);
      expect(intent.levels & buttons.sprint).toBeTruthy();
      expect(world.getField(self, Transform3D, "z")).toBeLessThan(before);
      expect(world.getField(self, Aim, "ads")).toBe(false);
      expect(world.getField(gun, Weapon, "loaded")).toBe(24);
      game.platform.input.emit({ type: "keydown", code: key });
      game.frame();
      game.platform.input.emit({ type: "keyup", code: key });
      game.frame(3);
      expect(world.getField(self, Intent, "captured")).toBe(true);
      pointer(0);
      game.frame(2);
      expect(world.getField(self, Intent, "captured")).toBe(false);
    }
    const pause = () => {
      game.platform.input.emit({ type: "keydown", code: "Escape" });
      game.frame();
      game.platform.input.emit({ type: "keyup", code: "Escape" });
      game.frame();
    };
    pause();
    const heading = world.getField(self, OperatorView, "heading");
    game.hold("aim.left");
    pointer(3);
    game.frame(4);
    expect(world.getField(self, OperatorView, "heading")).toBe(heading);
    expect(world.get(self, Intent)).toMatchObject({ moveX: 0, moveZ: 0, captured: true });
    game.hold("aim.left", false);
    pause();
    game.frame(4);
    expect(world.getField(self, Intent, "captured")).toBe(true);
    expect(world.getField(self, Aim, "ads")).toBe(false);
    expect(world.getField(gun, Weapon, "loaded")).toBe(24);
    pointer(0);
    game.frame(2);
    expect(world.getField(self, Intent, "captured")).toBe(false);
    game.hold("sprint", false);
    game.hold("move.up", false);
    game.frame(15);
    pointer(2);
    game.frame(15);
    expect(world.getField(self, Aim, "ads")).toBe(true);
    expect(fov()).toBeCloseTo(48, 2);
    pointer(3);
    game.frame();
    expect(world.getField(gun, Weapon, "loaded")).toBe(23);
    const { app } = game;
    const { presentation } = app;
    const { peerOrders } = await import("./peer");
    const { ordersWire, panelBit } = await import("./network");
    const encode = peerOrders(app);
    const state = { x: 0, y: 2.836, z: -13, yaw: 0, motion: "walking" as const };
    const cursor = {
      ...world.get(self, Intent),
      aim: "ray" as const,
      originX: 0,
      originY: 50,
      originZ: -32,
      dirX: 0,
      dirY: -1,
      dirZ: 0,
      levels: 0,
      lurch: 2,
    };
    const wire = new Uint8Array(ordersWire.byteLength);
    ordersWire.encode(encode(state, cursor), wire);
    expect(ordersWire.decode(wire)).toMatchObject({ kind: "ok", value: { yaw: 0, lurch: 2 } });
    // Direction aim carries 3D vertical pitch -> tilt and lurch across ordersWire.
    const pitched = {
      ...cursor,
      aim: "direction" as const,
      dirX: 0,
      dirY: Math.sin((15 * Math.PI) / 180),
      dirZ: -Math.cos((15 * Math.PI) / 180),
    };
    ordersWire.encode(encode(state, pitched), wire);
    expect(ordersWire.decode(wire)).toMatchObject({
      kind: "ok",
      value: { tilt: 15, yaw: 0, lurch: 2 },
    });
    ordersWire.encode(
      encode(state, { ...cursor, aim: "none", captured: true, request: "inspect", lurch: 0 }),
      wire,
    );
    expect(ordersWire.decode(wire)).toMatchObject({
      kind: "ok",
      value: { levels: panelBit | buttons.cancel, lurch: 0 },
    });
    const { RING_SHADER } = await import("@project/shaders.gen");
    const { sampleTacticalMap } = await import("./ui/tacticalMap");
    const binding = [...particleBindings3D(app)].find(
      (row) => row.kind === "ribbon" && row.particles.emitter === "storm-wall",
    );
    if (binding?.kind !== "ribbon") throw Error("Missing Valley storm wall");
    expect(binding.material?.shader).toBe(RING_SHADER);
    expect(binding.material?.shader.spatial).toMatchObject({ depth: true, normal: true });
    const rows = binding.particles;
    expect(rows.count).toBe(129);
    expect(rows.worldPosition(0)).toEqual(rows.worldPosition(128));
    expect(sampleParticleMaterial3D(binding, 0)?.values.uniforms.closing).toBe(0);
    world.set(match, Ring, {
      phase: "closing",
      round: 6,
      radius: 33,
      centerX: 17,
      centerZ: -32,
      until: world.tick + 180,
    });
    app.frame(0);
    expect(rows.worldPosition(0)).toEqual({ x: 50, y: -4, z: -32 });
    expect(rows.value("edge", 0)).toEqual({ x: 50, y: 220, z: -32 });
    expect(rows.worldPosition(32).z).toBeCloseTo(1);
    expect(sampleParticleMaterial3D(binding, 0)?.values.uniforms).toMatchObject({
      closing: 1,
      danger: 1,
    });
    const sample = sampleTacticalMap(world, app.get(Tables), match, self, world.tick);
    expect(sample.currentRing).toMatchObject({
      radius: 33,
      centerX: 17,
      centerZ: -32,
      round: 6,
      remainingSec: 3,
    });
    world.set(match, Ring, { phase: "final", radius: 0 });
    app.frame(0);
    expect(rows.count).toBe(0);
    expect(presentation.query(Interior3D).count()).toBe(20);
    // Headless GameRun omits presentation components. Publish the real compiled
    // scene explicitly with null asset handles to exercise its part bindings.
    const { provideScenes, enterScene, prepareScenePresentation } =
      await import("@takten/scene/runtime");
    const { documents, names } = await import("@project/documents");
    provideScenes(app, Object.values(documents), { names, resolveAsset: () => 0 });
    enterScene(app, "scenes/valley.scene");
    prepareScenePresentation(app);
    const groups = new Set<number>();
    presentation.query(Cutaway3D, VisibilityRange3D).each((_, cutaway) => {
      groups.add(cutaway.group);
    });
    expect(groups.size).toBe(20);
    game.frame(2);
    expect(presentation.query(Interior3D).count()).toBe(20);
    expect([...particleBindings3D(app)]).not.toContain(binding);
    const { valleyMap } = await import("./valley");
    const { valleyVariants } = await import("./prepare");
    const { variants, sounds } = valleyVariants(app.get(Tables));
    expect(variants.map((v) => v.path)).toEqual(
      expect.arrayContaining([
        "station-far.voxel",
        "spruce-far.voxel",
        "carrier-far.voxel",
        "ranger.voxel",
        "traverse.voxel",
      ]),
    );
    expect(sounds).toContain("ring-hum.wav");
    const districts = valleyMap(app.get(Tables)).districts;
    const distant = new Set<number>();
    let rooms = 0;
    presentation.query(Model3D, VisibilityRange3D, Transform3D).each((_, _model, range, at) => {
      if (range.near > 0)
        distant.add(districts.findIndex((d) => Math.abs(d.x - at.x) < 0.01 && d.z === at.z));
      if (range.zone) {
        rooms++;
        expect(range.far).toBeLessThanOrEqual(240);
        expect(range.far).toBeGreaterThan(0);
      }
    });
    expect(rooms).toBeGreaterThanOrEqual(20);
    expect([...distant].sort((a, b) => a - b)).toEqual(districts.map((_, i) => i));
    const roster = world.get(world.query(Match).first(), Match).roster;
    for (const [slot, id] of roster.entries()) {
      world.set(id, Motion, { phase: "descending", launchedAt: world.tick });
      world.set(id, Transform3D, {
        x: (slot % 8) * 48 - 168,
        z: Math.floor(slot / 8) * 70 - 105,
        y: 214,
      });
    }
    world.setField(world.query(Match).first(), Match, "phase", "results");
    for (let i = 0; i < 6; i++) {
      for (const id of roster) world.setField(id, Transform3D, "y", 214 - i);
      game.frame();
    }
    const trails = [...particleBindings3D(app)].find(
      (b) => b.kind === "ribbon" && b.particles.emitter === "squad-trails",
    );
    if (trails?.kind !== "ribbon") throw Error("Missing Valley aerial strands");
    const strands = new Set(
      Array.from({ length: trails.particles.count }, (_, i) =>
        trails.particles.value("segment", i),
      ),
    );
    expect(strands.size).toBe(64);
  } finally {
    await game.close();
    expect([...particleBindings3D(game.app)]).toHaveLength(0);
  }
}, 30000);

test("mounted Valley menu and settled Duos support touch rematches and a clean return to No-Fill", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { world } = game.app,
      ui = game.app.get(UiApi);
    function find(node: InspectedNode, label: string): InspectedNode | undefined {
      if (node.label === label) return node;
      for (const child of node.children) {
        const found = find(child, label);
        if (found) return found;
      }
      return undefined;
    }
    function click(label: string) {
      game.frame(18);
      const button = find(ui.inspect(), label);
      if (!button) throw Error("Missing mounted action " + label);
      const { rect } = button,
        { scale } = ui.viewport();
      for (const type of ["pointerdown", "pointerup"] as const) {
        game.platform.input.emit({
          type,
          id: 17,
          pointerType: "touch",
          x: (rect.x + rect.width / 2) * scale,
          y: (rect.y + rect.height / 2) * scale,
          buttons: Number(type === "pointerdown"),
        });
        game.frame();
      }
      game.frame(3);
    }
    const match = () => world.query(Match).first();
    click("Duos");
    for (const status of ["eliminated", "champion"] as const) {
      const previous = match();
      const { mode, phase, roster } = world.get(previous, Match);
      expect(mode).toBe("duos");
      expect(phase).toBe("carrier");
      expect(world.query(Member).count()).toBe(32);
      expect(world.query(Squad).count()).toBe(16);
      const squad = world.getField(roster[0]!, Member, "squad");
      expect(world.getField(roster[1]!, Member, "squad")).toBe(squad);
      world.set(squad, Squad, { status, placement: status === "champion" ? 1 : 4 });
      world.setField(previous, Match, "phase", "results");
      click(status === "champion" ? "Return to Lobby" : "Play Again");
      expect(match()).not.toBe(previous);
      const stage = game.app.presentation;
      expect(stage.query(AudioZone3D).count()).toBe(10);
      expect(stage.query(Camera3D, CameraRig3D).count()).toBe(1);
      if (status === "eliminated") {
        const camera = stage.query(Camera3D, CameraRig3D).first();
        expect(stage.getField(camera, Camera3D, "projection")).toBe("perspective");
        expect(world.getField(match(), Match, "phase")).toBe("carrier");
        game.frame(11);
        expect((stage.getField(camera, Camera3D, "fovY") * 180) / Math.PI).toBeGreaterThan(52);
      }
    }
    expect(world.getField(match(), Match, "phase")).toBe("selecting");
    click("No-Fill");
    const self = world.get(match(), Match).roster[0]!;
    expect(world.getField(self, Member, "entry")).toBe("duos_no_fill");
    expect(world.query(Squad).count()).toBe(17);
  } finally {
    await game.close();
  }
}, 30000);

test("the live camera follows the downed operator, rescue action, partner and settlement", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { world, presentation } = game.app;
    const { localLaunch } = await import("./play");
    const match = world.query(Match).first();
    world.setField(match, Match, "phase", "loading");
    localLaunch(game.app, match, "duos");
    game.app.setSystemEnabled("update", "royale.advance", false);
    const [player, partner] = world.get(match, Match).roster;
    const camera = presentation.query(CameraRig3D).first();
    function expectCamera(fovDeg: number, dist: number) {
      game.frame(25);
      expect((presentation.getField(camera, Camera3D, "fovY") * 180) / Math.PI).toBeCloseTo(
        fovDeg,
        1,
      );
      expect(presentation.getField(camera, CameraRig3D, "distance")).toBeCloseTo(dist, 1);
    }
    world.setField(match, Match, "phase", "active");
    world.setField(player!, Motion, "phase", "braking");
    world.set(player!, Transform3D, { x: 0, y: 12, z: 22 });
    game.frame(16);
    expect((presentation.getField(camera, Camera3D, "fovY") * 180) / Math.PI).toBeGreaterThan(61);
    world.setField(player!, Motion, "phase", "touchdown");
    expectCamera(61, 4.0);
    world.setField(player!, Motion, "phase", "walking");
    world.setField(player!, Life, "phase", "downed");
    expectCamera(58, 3.1);
    world.setField(player!, Life, "phase", "alive");
    world.setField(player!, Action, "kind", "reviving");
    expectCamera(52, 2.75);
    world.setField(player!, Action, "kind", "idle");
    world.setField(player!, Life, "phase", "eliminated");
    world.set(partner!, Motion, { phase: "walking", yaw: 0 });
    world.set(partner!, Transform3D, { x: 40, y: 6, z: 22 });
    expectCamera(60, 3.9);
    const pivot = presentation.getField(camera, CameraRig3D, "subject");
    expect(presentation.getField(pivot, Transform3D, "x")).toBeCloseTo(40.62, 2);
    world.setField(match, Match, "phase", "results");
    expectCamera(50, 6.8);
  } finally {
    await game.close();
  }
}, 30000);

test("Valley preparation retires invalid generations before reacquisition and cancels a pending scene load", async () => {
  const { retainGeneration } = await import("./prepare");
  const log: string[] = [];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const wake = Latch.makeUnsafe();
        const ready = yield* Deferred.make<void>(),
          unavailable = yield* Deferred.make<void>(),
          replaced = yield* Deferred.make<void>(),
          pending = yield* Deferred.make<void>();
        let generation = 1;
        const task = Effect.gen(function* () {
          const id = generation;
          log.push("start " + id);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              log.push("release " + id);
            }),
          );
          if (id === 2) {
            yield* Deferred.succeed(unavailable, undefined);
            return yield* new PreparationFailure({
              subject: "render",
              reason: "capability",
              detail: "Device reconnecting",
            });
          }
          if (id === 3) yield* Deferred.succeed(replaced, undefined);
          if (id === 4) {
            yield* Deferred.succeed(pending, undefined);
            yield* Effect.never;
          }
          yield* Deferred.succeed(ready, undefined);
          return prepared(id, () => (generation === id ? undefined : "device replaced"));
        });
        const worker = yield* Effect.forkScoped(retainGeneration(task, wake, "rendered"));
        yield* Deferred.await(ready);
        generation++;
        wake.openUnsafe();
        yield* Deferred.await(unavailable);
        generation++;
        wake.openUnsafe();
        yield* Deferred.await(replaced);
        generation++;
        wake.openUnsafe();
        yield* Deferred.await(pending);
        yield* Fiber.interrupt(worker);
      }),
    ),
  );
  expect(log).toEqual([
    "start 1",
    "release 1",
    "start 2",
    "release 2",
    "start 3",
    "release 3",
    "start 4",
    "release 4",
  ]);
});

test("50 consecutive rematches and final scene disposal retain zero stale actors, zero leaked audio voices, and bounded entities", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app } = game;
    const { world, presentation } = app;
    const audio = app.get(AudioMixer);
    const { replayMatch, Selection } = await import("./play");

    world.resource(Selection).mode = "duos";
    replayMatch(world, false);
    game.frame(6);

    const baselineWorldEntities = world.aliveCount;
    const baselinePresentationEntities = presentation.aliveCount;
    const baselineParticleBindings = [...particleBindings3D(app)].length;
    let peakWorldEntities = baselineWorldEntities;
    let peakPresentationEntities = baselinePresentationEntities;
    let peakAudioSources = audio.inspectSources().length;

    for (let rematch = 1; rematch <= 50; rematch++) {
      world.resource(Selection).mode = rematch % 2 === 0 ? "duos" : "solo";
      replayMatch(world, false);
      game.frame(4);

      expect(world.query(Member).count()).toBe(32);
      expect(world.query(Squad).count()).toBe(rematch % 2 === 0 ? 16 : 32);
      expect(presentation.query(AudioZone3D).count()).toBe(10);
      expect(presentation.query(Camera3D, CameraRig3D).count()).toBe(1);
      expect([...particleBindings3D(app)].length).toBe(baselineParticleBindings);

      peakWorldEntities = Math.max(peakWorldEntities, world.aliveCount);
      peakPresentationEntities = Math.max(peakPresentationEntities, presentation.aliveCount);
      peakAudioSources = Math.max(peakAudioSources, audio.inspectSources().length);
    }

    // Entity counts and audio sources remain strictly bounded with exact 0 delta on Duos parity
    expect(world.aliveCount).toBe(baselineWorldEntities);
    expect(presentation.aliveCount).toBe(baselinePresentationEntities);
    expect(peakWorldEntities - baselineWorldEntities).toBeLessThanOrEqual(16);
    expect(peakPresentationEntities).toBe(baselinePresentationEntities);
    expect(peakAudioSources).toBeLessThanOrEqual(32);

    // Exit valley scene cleanly -> zero retained actors, audio sources/voices, or particle drawables
    const empty = defineScene({ id: "audit-exit" });
    registerScene(app, empty);
    enterScene(app, empty);
    game.frame(2);

    expect(world.query(Member).count()).toBe(0);
    expect(world.query(Squad).count()).toBe(0);
    expect(presentation.query(AudioZone3D).count()).toBe(0);
    expect(presentation.query(AudioSource3D).count()).toBe(0);
    expect(audio.inspectSources().length).toBe(0);
    expect([...particleBindings3D(app)]).toHaveLength(0);
    expect(app.get(Render).effectUsage.drawables).toBe(0);
  } finally {
    await game.close();
  }
}, 60000);

test("touch virtual fire/ADS/detach buttons stay clear of combat HUD and desktop HUD clicks never leak fire or ADS", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app } = game;
    const { world } = app;
    const ui = app.get(UiApi);
    const live = app.get(LiveInput);
    const { controls } = await import("../input");
    const { Inventory, Weapon } = await import("./items");
    const { localLaunch } = await import("./play");

    const match = world.query(Match).first();
    world.setField(match, Match, "phase", "loading");
    localLaunch(app, match, "duos");
    app.setSystemEnabled("update", "royale.advance", false);
    const self = world.get(match, Match).roster[0]!;
    world.setField(match, Match, "phase", "active");
    world.set(self, Motion, { phase: "walking", yaw: 0 });
    world.set(self, Transform3D, { x: 0, y: 2.836, z: -12 });
    world.setField(self, Life, "health", 60);

    const gun1 = world.spawn();
    world.add(gun1, Weapon, { gun: "carbine", loaded: 24, optic: "optic-2x" });
    const gun2 = world.spawn();
    world.add(gun2, Weapon, { gun: "breacher", loaded: 5, optic: "optic-1x" });
    world.mutate(self, Inventory, (kit) => {
      kit.guns.set(0, gun1);
      kit.guns.set(1, gun2);
      kit.active = "primary";
      kit.items.set(0, "medkit");
      kit.quantities.set(0, 1);
    });
    game.frame(6);

    function find(
      node: InspectedNode,
      predicate: (n: InspectedNode) => boolean,
    ): InspectedNode | undefined {
      if (predicate(node)) return node;
      for (const child of node.children) {
        const found = find(child, predicate);
        if (found) return found;
      }
      return undefined;
    }

    // 1. Desktop mouse clicks on secondary weapon card and Quick Heal must NOT leak fire or ADS
    const input = readInput(app, controls);
    for (const labelPrefix of ["secondary: Breacher", "Quick Heal"]) {
      const target = find(ui.inspect(), (n) => n.label?.startsWith(labelPrefix) === true);
      expect(target, `Expected HUD button starting with "${labelPrefix}"`).toBeDefined();
      const { rect } = target!;
      const { scale } = ui.viewport();
      const cx = (rect.x + rect.width / 2) * scale;
      const cy = (rect.y + rect.height / 2) * scale;
      game.platform.input.emit({
        type: "pointerdown",
        id: 1,
        pointerType: "mouse",
        x: cx,
        y: cy,
        buttons: 1,
      });
      game.frame(2);
      expect(input.pressed("fire")).toBe(false);
      expect(input.pressed("ads")).toBe(false);
      expect(world.getField(self, Intent, "levels") & (buttons.fire | buttons.ads)).toBe(0);
      game.platform.input.emit({
        type: "pointerup",
        id: 1,
        pointerType: "mouse",
        x: cx,
        y: cy,
        buttons: 0,
      });
      game.frame(2);
    }

    // 2. Switch to touch device and verify fire, ads, and detach virtual buttons receive touch input unblocked
    game.platform.input.emit({
      type: "pointerdown",
      id: 90,
      pointerType: "touch",
      x: 10,
      y: 10,
      buttons: 1,
    });
    game.platform.input.emit({
      type: "pointerup",
      id: 90,
      pointerType: "touch",
      x: 10,
      y: 10,
      buttons: 0,
    });
    game.frame(6);

    for (const [idx, action] of (["fire", "ads", "detach"] as const).entries()) {
      const vc = live.virtualControls.find((c) => c.kind === "button" && c.action === action);
      if (vc?.kind !== "button") throw Error(`Missing virtual button for ${action}`);
      const btn = live.virtualButton(vc.def);
      const pointerId = 100 + idx;
      game.platform.input.emit({
        type: "pointerdown",
        id: pointerId,
        pointerType: "touch",
        x: btn.x,
        y: btn.y,
        buttons: 1,
      });
      game.frame(2);
      expect(
        input.pressed(action),
        `Touch virtual button "${action}" must not be swallowed by HUD`,
      ).toBe(true);
      game.platform.input.emit({
        type: "pointerup",
        id: pointerId,
        pointerType: "touch",
        x: btn.x,
        y: btn.y,
        buttons: 0,
      });
      game.frame(2);
    }
  } finally {
    await game.close();
  }
}, 30000);

test("equipment, heal-cancel, auto-draw from holster, and ordnance return stay snappy without input deadlocks", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app } = game;
    const { world } = app;
    const { Tables } = await import("@takten/tables");
    const tables = app.get(Tables);
    const { draw } = await import("./arsenal");
    const { Inventory, Ordnance, Weapon } = await import("./items");
    const { localLaunch } = await import("./play");

    const match = world.query(Match).first();
    world.setField(match, Match, "phase", "loading");
    localLaunch(app, match, "solo");
    const self = world.get(match, Match).roster[0]!;
    world.setField(match, Match, "phase", "active");

    // Put player grounded in play, then drive Intent directly without localPlayer overwriting it
    app.step();
    world.set(self, Motion, { phase: "walking", landedAt: 1, launchedAt: 1 });
    world.set(self, Transform3D, { x: 100, y: 0.84, z: 32 });
    app.step();
    app.setSystemEnabled("input", "royale.local", false);

    const smg = world.spawn();
    world.add(smg, Weapon, { gun: "flurry", loaded: 10, stock: "stock-2" });
    const rifle = world.spawn();
    world.add(rifle, Weapon, { gun: "carbine", loaded: 24 });
    world.mutate(self, Inventory, (kit) => {
      kit.guns.set(0, smg);
      kit.guns.set(1, 0 as typeof smg);
      kit.active = "primary";
      kit.items.set(0, "light");
      kit.quantities.set(0, 30);
      kit.items.set(1, "medkit");
      kit.quantities.set(1, 2);
      kit.items.set(2, "frag");
      kit.quantities.set(2, 2);
    });
    const ctx = { world, tables };

    // 1. Drawing an empty secondary slot fails cleanly WITHOUT mutating kit.active
    expect(draw(ctx, self, "secondary", world.tick + 1)).toBe(false);
    expect(world.getField(self, Inventory, "active")).toBe("primary");

    // Equip secondary rifle & verify rapid swap + reload cancel + snappy stock-scaled timing
    world.mutate(self, Inventory, (kit) => kit.guns.set(1, rifle));
    world.set(self, Intent, { levels: buttons.reload });
    app.step();
    expect(world.getField(self, Action, "kind")).toBe("reloading");
    world.set(self, Intent, { levels: 0, request: "draw", to: 1 });
    app.step();
    expect(world.getField(self, Inventory, "active")).toBe("secondary");
    expect(world.getField(self, Action, "kind")).toBe("idle");
    expect(world.getField(self, Action, "weaponReadyAt")).toBeLessThanOrEqual(world.tick + 10);

    // Swap back to SMG with stock-2 -> brisk <= 6-tick ready time
    world.set(self, Intent, { levels: 0, request: "draw", to: 0 });
    app.step();
    expect(world.getField(self, Inventory, "active")).toBe("primary");
    expect(world.getField(self, Action, "weaponReadyAt")).toBeLessThanOrEqual(world.tick + 6);
    for (let i = 0; i < 6; i++) app.step();

    // 2. Auto-cancel heal on ambush fire & auto-draw from holster
    world.setField(self, Life, "health", 50);
    world.set(self, Intent, { levels: 0, request: "use", from: 1 });
    app.step();
    expect(world.getField(self, Action, "kind")).toBe("using");

    // Ambush fire while healing immediately cancels heal and fires (once ready)
    world.set(self, Intent, {
      levels: buttons.fire,
      request: "none",
      aim: "direction",
      dirX: 0,
      dirY: 0,
      dirZ: -1,
    });
    app.step();
    expect(world.getField(self, Action, "kind")).toBe("idle");
    expect(world.getField(smg, Weapon, "loaded")).toBe(9);

    // Holster, then click fire while holstered -> auto-draws primary and fires cleanly
    world.set(self, Intent, { levels: 0, request: "holster" });
    app.step();
    expect(world.getField(self, Inventory, "active")).toBe("holstered");
    world.set(self, Intent, {
      levels: buttons.fire,
      request: "none",
      aim: "direction",
      dirX: 0,
      dirY: 0,
      dirZ: -1,
    });
    app.step();
    expect(world.getField(self, Inventory, "active")).toBe("primary");
    for (let i = 0; i < 8; i++) {
      world.set(self, Intent, {
        levels: buttons.fire,
        request: "none",
        aim: "direction",
        dirX: 0,
        dirY: 0,
        dirZ: -1,
      });
      app.step();
    }
    expect(world.getField(smg, Weapon, "loaded")).toBeLessThan(9);

    // 3. Throwing ordnance auto-returns cleanly to held primary gun
    world.set(self, Intent, {
      levels: buttons.throw,
      request: "none",
      aim: "direction",
      dirX: 0,
      dirY: 0.2,
      dirZ: -1,
    });
    app.step();
    expect(world.getField(self, Action, "kind")).toBe("throwing");
    world.set(self, Intent, {
      levels: 0,
      request: "none",
      aim: "direction",
      dirX: 0,
      dirY: 0.2,
      dirZ: -1,
    });
    app.step();
    expect(world.query(Ordnance).count()).toBe(1);
    expect(world.getField(self, Action, "kind")).toBe("idle");
    expect(world.getField(self, Inventory, "active")).toBe("primary");
  } finally {
    await game.close();
  }
}, 30000);
