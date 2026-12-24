import { expect, test } from "bun:test";
import {
  createWorld,
  defineRawResource,
  type AnyDataComponentDef,
  type EntityId,
} from "@takten/ecs";
import { Ai, AiAgent, aiPlugin, defineBrain, perceptionPlugin, Senses } from "@takten/ai";
import {
  AnimationPlayer,
  Animations,
  animationPlugin,
  AnimationStateMachine,
  IkChain2D,
  JiggleBone2D,
  spawnBone,
} from "@takten/animation";
import {
  clipBuilder,
  compileClip,
  compileMachine,
  stateMachine,
} from "@takten/animation/documents";
import { authoring as animationAuthoring } from "@takten/animation/authoring";
import {
  addPhysicalBone,
  animationPhysicsPlugin,
  setPhysicalBones,
} from "@takten/animation/physics";
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioListener2D, audioPlugin, AudioSource2D, emitSound } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  button,
  defineActions,
  holdInput,
  inputPlugin,
  inputResource,
  longPress,
  readInput,
  vector,
} from "@takten/input";
import { AmbientLight2D, light2dPlugin, LightOccluder2D, PointLight2D } from "@takten/light2d";
import {
  gridNavigation,
  NavAgent,
  NavAvoidance,
  navigationPlugin,
  setDestination,
} from "@takten/navigation";
import { Particles, particlesPlugin, SimParticles } from "@takten/particles";
import { followPath, PathFollow, pathPlugin, Paths } from "@takten/path";
import {
  addJoint,
  box,
  CharacterController2D,
  Collider2D,
  Joint2D,
  JointKind,
  moveAndSlide,
  physics2dPlugin,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { headlessForTests } from "@takten/platform/testing";
import { ComponentRegistry } from "@takten/scene";
import { Line2D, Polygon2D, Primitive2D, shapesPlugin } from "@takten/shapes";
import { Sprite, SpriteAnimation, spritePlugin } from "@takten/sprite";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { setText, Text2D, textPlugin, Typewriter } from "@takten/text";
import {
  EMPTY,
  feedNavigation,
  parseCell,
  spawnTilemap,
  tilemapNavigationPlugin,
  tilemapPhysics2dPlugin,
  Tilemaps,
  tilemapPlugin,
} from "@takten/tilemap";
import { Lifetime, startTimer, Timer, TimerFired, timerPlugin } from "@takten/timer";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { sequence, tween, Tween, TweenGroup, tweenPlugin } from "@takten/tween";
import { Effect, Schema } from "effect";

import {
  captureWorld,
  defineSave,
  readSave,
  restoreWorld,
  SaveError,
  WORLD_SNAPSHOT_VERSION,
  worldSnapshot,
  writeSave,
  type WorldSnapshot,
} from "./index";

const CELL = 16;
const actions = defineActions({
  jump: button({ keys: ["Space"] }),
  move: vector({ left: ["KeyA"], right: ["KeyD"] }),
  charge: longPress({ steps: 60 }),
});
const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
  transformAuthoring,
  spriteAuthoring,
  animationAuthoring,
);
const writeClip = clipBuilder({ components: [Transform2D, Sprite] });
const clip = (doc: Parameters<typeof writeClip>[0]) =>
  compileClip(writeClip(doc), "test.clip.json", { registry });
const guard = defineBrain({
  name: "guard",
  board: { walked: 0 },
  actions: {
    walk: {
      tick({ board, world, entity }) {
        board.set("walked", board.get("walked") + world.rng.nextFloat());
        world.setField(entity, Transform2D, "rotation", board.get("walked") / 10);
        return "running";
      },
    },
  },
  checks: {},
});

/** What a game does itself: it reacts to input, timers and the RNG, and keeps nothing outside the World. */
const game: Plugin = {
  name: "game",
  requires: ["timer", "input", "physics2d", "audio"],
  build(b) {
    b.system("update", "game.player", (app) => {
      const input = readInput(app, actions);
      const players = app.world.query(CharacterController2D);
      const hit = app.get(Assets).asset("sound", "hit.mp3");
      return (world, dt) => {
        const ids = Array.from({ length: players.count() }, (_, i) => players.seek(i));
        for (const e of ids) {
          const { vy, grounded } = world.get(e, CharacterController2D);
          const jump = grounded && input.buffered("jump", 20);
          if (jump) input.consume("jump");
          if (input.justPressed("charge")) world.setField(e, Sprite, "tint", 0xff0000);
          world.set(e, CharacterController2D, {
            vx: input.vector("move").x * 20,
            vy: jump ? -200 : vy + 600 * dt,
          });
          moveAndSlide(app, e);
        }
        let fired = 0;
        world.events.peek(TimerFired, () => void fired++);
        for (; fired > 0; fired--) {
          emitSound(world, hit);
          const spark = world.spawn();
          addTransform(world, spark, { x: world.rng.nextFloat() * 100, y: 0 });
          world.add(spark, Lifetime, { remaining: 0.5 });
        }
      };
    });
  },
};

/** Every App defines the same assets in code, as a game does at startup; nothing of them is in the save. */
function createGame() {
  const platform = headlessForTests({ viewport: { width: 800, height: 400 } });
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, seed: 3, maxEntities: 512 })
      .use(inputPlugin(actions, platform.input))
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(timerPlugin())
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 600 } }))
      .use(navigationPlugin({ backend: gridNavigation({ cols: 40, rows: 8, cellSize: CELL }) }))
      .use(tilemapPlugin())
      .use(tilemapPhysics2dPlugin)
      .use(tilemapNavigationPlugin)
      .use(perceptionPlugin())
      .use(aiPlugin({ brains: [guard] }))
      .use(cameraPlugin)
      .use(tweenPlugin({ targets: [Transform2D, AudioSource2D, PointLight2D, Polygon2D] }))
      .use(pathPlugin())
      .use(animationPlugin())
      .use(animationPhysicsPlugin)
      .use(textPlugin())
      .use(shapesPlugin())
      .use(light2dPlugin)
      .use(particlesPlugin())
      .use(audioPlugin({ backend: silentAudio() }))
      .use(game),
  );

  const assets = app.get(Assets);
  assets.setLoader("texture", { load: () => Effect.succeed(null), unload() {} });
  const anim = app.get(Animations);
  const tilemaps = app.get(Tilemaps);
  const wall = { collision: { walls: true }, area: "blocked" } as const;
  const tileset = tilemaps.defineTileSet({
    grid: { shape: "square", width: CELL, height: CELL },
    collision: { walls: {} },
    sources: { 1: { columns: 1, rows: 1, tiles: { "0,0": wall } } },
  });
  const floor = ["", "", "", "", "", "", "32*1:0,0"];
  return {
    app,
    platform,
    spin: anim.defineClip(
      "spin",
      clip({
        loop: "loop",
        length: 4,
        tracks: { "Transform2D.rotation": { keys: { 0: 0, 4: 6 } } },
      }),
    ),
    swing: anim.defineClip(
      "swing",
      clip({
        loop: "pingPong",
        length: 1.3,
        tracks: { "upper:Transform2D.rotation": { keys: { 0: 0, 1.3: 2 } } },
      }),
    ),
    machine: anim.defineMachine(
      "machine",
      compileMachine(
        stateMachine({
          parameters: {},
          start: "a",
          states: { a: { clip: "spin" }, b: { clip: "spin", speed: 2 } },
          transitions: { go: { from: "a", to: "b", atEnd: true, duration: 0.5 } },
        }),
        "machine.machine.json",
      ),
    ),
    walk: assets.defineSequence("walk", ["f0.png", "f1.png", "f2.png"]),
    wind: assets.asset("sound", "wind.mp3"),
    embers: app.get(Particles).effects.inline({
      max: 40,
      lifetime: [0.3, 0.9],
      rate: 30,
      speed: [20, 90],
      spread: 3,
    }),
    curve: app.get(Paths).define({
      points: [
        { x: 0, y: 0, out: { x: 50, y: -80 } },
        { x: 300, y: 0, in: { x: -20, y: 90 } },
      ],
    }),
    tree: app.get(Ai).define("patrol", guard, guard.act("walk")),
    map: tilemaps.define({ layers: [{ name: "walls", tileset, chunks: { "0,0": floor } }] }),
  };
}
type Game = ReturnType<typeof createGame>;

/** Spawns something of every package that has state; `moving` is what must go on changing after a load. */
function populate(g: Game) {
  const { app } = g;
  const { world } = app;
  const moving: [EntityId, AnyDataComponentDef][] = [];
  const spawn = (x: number, y: number): EntityId => {
    const e = world.spawn();
    addTransform(world, e, { x, y });
    return e;
  };
  const body = (x: number, y: number): EntityId => {
    const e = spawn(x, y);
    world.add(e, Collider2D, box(5, 5));
    world.add(e, RigidBody2D, {});
    world.add(e, Velocity2D, {});
    return e;
  };

  const walls = spawnTilemap(app, { map: g.map }).layers[0] as EntityId;
  app.get(Tilemaps).setCell(walls, 20, 6, EMPTY);
  // In the way of the walker, which has to go round below.
  for (let y = 0; y < 5; y++) app.get(Tilemaps).setCell(walls, 6, y, parseCell("1:0,0"));
  feedNavigation(app, [walls], { empty: 1 });

  const player = spawn(60, 80);
  world.add(player, Collider2D, { ...box(6, 8), layer: 2 });
  world.add(player, RigidBody2D, { type: 1 });
  world.add(player, Velocity2D, {});
  world.add(player, CharacterController2D, {});
  world.add(player, Sprite, {});
  world.add(player, SpriteAnimation, { sequence: g.walk, fps: 7 });
  world.add(player, AudioListener2D, {});
  moving.push([player, CharacterController2D], [player, SpriteAnimation]);

  const weight = body(220, 20);
  moving.push([
    addJoint(world, weight, null, { kind: JointKind.Revolute, x: 260, y: 20 }),
    Joint2D,
  ]);
  moving.push([weight, Velocity2D]);

  const walker = spawn(40, 40);
  world.add(walker, NavAgent, { speed: 30 });
  world.add(walker, NavAvoidance, {});
  setDestination(world, walker, 300, 56);
  moving.push([walker, NavAgent]);

  const sentry = spawn(20, 80);
  world.add(sentry, Collider2D, { ...box(5, 5), layer: 4 });
  world.add(sentry, Senses, { every: 5, sightRange: 400 });
  world.add(sentry, AiAgent, { tree: g.tree, every: 7 });
  moving.push([sentry, Senses], [sentry, AiAgent]);

  const camera = spawn(0, 0);
  world.add(camera, Camera2D, { follow: walker, smoothing: 0.4 });
  startTimer(app, camera, 0.7, { repeat: -1 });
  moving.push([camera, Transform2D], [camera, Timer]);

  const lamp = spawn(100, 20);
  world.add(lamp, PointLight2D, {});
  world.add(lamp, AmbientLight2D, {});
  world.add(lamp, LightOccluder2D, { pointCount: 2 });
  world.add(lamp, AudioSource2D, { sound: g.wind });
  world.add(lamp, Polygon2D, { pointCount: 3 });
  world.add(lamp, Line2D, { pointCount: 2 });
  world.add(lamp, Primitive2D, {});
  const loop = { duration: 2.3, repeat: -1, yoyo: true } as const;
  moving.push([tween(app, lamp, PointLight2D, "energy", { to: 4, ...loop }), Tween]);
  tween(app, lamp, AudioSource2D, "volume", { to: 0, ...loop });
  tween(app, lamp, Polygon2D, "alpha", { to: 0, ...loop });
  moving.push([lamp, PointLight2D], [lamp, AudioSource2D], [lamp, Polygon2D]);
  const steps = sequence(
    app,
    [
      tween(app, lamp, Transform2D, "x", { by: 30, duration: 0.9 }),
      tween(app, lamp, Transform2D, "x", { by: -20, duration: 0.8 }),
    ],
    { repeat: -1 },
  );
  moving.push([steps, TweenGroup], [lamp, Transform2D]);

  const rider = spawn(0, 0);
  followPath(app, rider, g.curve, { speed: 60 });
  moving.push([rider, PathFollow]);

  const spinner = spawn(0, 0);
  world.add(spinner, AnimationPlayer, { clip: g.spin });
  const actor = spawn(0, 0);
  world.add(actor, AnimationStateMachine, { machine: g.machine });
  moving.push([spinner, AnimationPlayer], [actor, AnimationStateMachine]);

  const doll = spawn(150, 30);
  const upper = spawnBone(world, { name: "upper", parent: doll, length: 20 });
  const lower = spawnBone(world, { name: "lower", parent: upper, x: 20, length: 20 });
  const tail = spawnBone(world, { name: "tail", parent: lower, x: 20, length: 10 });
  world.add(tail, JiggleBone2D, { damping: 0.02 });
  world.add(doll, AnimationPlayer, { clip: g.swing });
  const arm = spawn(90, 30);
  const shoulder = spawnBone(world, { name: "shoulder", parent: arm, length: 20 });
  const hand = spawnBone(world, { name: "hand", parent: shoulder, x: 20, length: 20 });
  world.add(hand, IkChain2D, { target: walker });
  moving.push([tail, JiggleBone2D], [shoulder, Transform2D]);
  const puppet = spawn(180, 20);
  world.add(puppet, AnimationPlayer, { clip: g.swing });
  const held = spawnBone(world, { name: "upper", parent: puppet, length: 20 });
  addPhysicalBone(world, held, { radius: 3 });
  const fallen = spawn(120, -3000);
  const bone = spawnBone(world, { name: "upper", parent: fallen, length: 20 });
  const shin = spawnBone(world, { name: "shin", parent: bone, x: 20, length: 20 });
  for (const e of [bone, shin]) addPhysicalBone(world, e, { radius: 3 });
  setPhysicalBones(world, fallen, true);
  world.setField(shin, Velocity2D, "angular", 3);
  moving.push([held, Transform2D], [shin, Transform2D]);

  const label = spawn(0, 0);
  world.add(label, Text2D, { visibleCharacters: 0 });
  setText(world, label, "蛋蛋 says “hi” 👋 and goes on talking for a good while");
  world.add(label, Typewriter, { speed: 10 });
  moving.push([label, Text2D]);

  const fire = spawn(50, 50);
  world.add(fire, SimParticles, { effect: g.embers });
  moving.push([fire, SimParticles]);
  return { player, moving };
}

/** The controls stay as they are, read from the World alone: a held key, a long press under way, a buffered jump. */
function trace(app: App, steps: number): number[] {
  const input = app.world.rawResource(inputResource(actions));
  app.setStepHookEnabled("input.sample", false);
  return Array.from({ length: steps }, () => {
    holdInput(actions, input, input);
    app.step();
    return app.world.stateHash();
  });
}

const saved = (app: App): WorldSnapshot => JSON.parse(JSON.stringify(captureWorld(app.world)));

test.each(["a new App", "an App in the middle of another game"])(
  "a world with every package that has state goes on in %s as if it had never been saved",
  (where) => {
    const first = createGame();
    const { player, moving } = populate(first);
    const { emit } = first.platform.input;
    first.app.stepN(61);
    emit({ type: "keydown", code: "Space" });
    first.app.stepN(19);
    emit({ type: "keyup", code: "Space" });
    emit({ type: "keydown", code: "KeyD" });
    emit({ type: "pointerdown", id: 1, x: 9, y: 9, pointerType: "touch", buttons: 1 });
    first.app.stepN(19);
    // Still in the air: only the saved press makes it jump again when it lands.
    emit({ type: "keydown", code: "Space" });
    first.app.step();
    expect(first.app.world.getField(player, CharacterController2D, "grounded")).toBe(false);

    const second = createGame();
    if (where !== "a new App") {
      populate(second);
      second.app.stepN(37);
    }
    const save = saved(first.app);
    restoreWorld(second.app.world, save);
    expect(second.app.world.stateHash()).toBe(first.app.world.stateHash());

    const state = () =>
      moving.map(([e, def]) => `${def.name} ${JSON.stringify(first.app.world.get(e, def))}`);
    const before = state();
    const expected = trace(first.app, 120);
    // Without this a package that stands still would pass whatever it keeps outside the World.
    expect(state().filter((s, i) => s === before[i])).toEqual([]);
    expect(trace(second.app, 120)).toEqual(expected);
  },
);

test("restoreWorld distinguishes rejected raw data from an incompatible layout", () => {
  const image = defineRawResource("Solver", 8, { resizable: true });
  const world = createWorld({ maxEntities: 2, resources: [image] });
  world.resizeRawResource(image, 1)[0] = 13;
  const damaged = captureWorld(world);
  world.rawResource(image)[0] = 1;
  const before = world.snapshot();
  world.prepareRawRestore(image, (bytes) => {
    if (bytes[0] === 13) throw new Error("invalid mapping");
    return { publish() {}, discard() {} };
  });
  expect(() => restoreWorld(world, damaged)).toThrow(/save:CORRUPT.*Solver.*invalid mapping/);
  expect(world.snapshot()).toEqual(before);
  expect(world.restoreCount).toBe(0);
  const incompatible = createWorld({
    maxEntities: 2,
    resources: [defineRawResource("Solver", 9, { resizable: true })],
  });
  const initial = incompatible.snapshot();
  try {
    restoreWorld(incompatible, damaged);
    throw new Error("expected layout mismatch");
  } catch (error) {
    expect(error).toMatchObject({ code: "WORLD_LAYOUT", cause: { code: "SNAPSHOT_MISMATCH" } });
    expect((error as SaveError).detail).toContain(
      `received ${world.layoutHash}, expected ${incompatible.layoutHash}`,
    );
    expect((error as SaveError).detail).toMatch(/Arena v\d+.*Regenerate/);
  }
  const oversized = { ...damaged, byteLength: incompatible.arenaByteLength + 1 };
  expect(() => restoreWorld(incompatible, oversized)).toThrow(
    new RegExp(
      `WORLD_LAYOUT.*expected layout ${incompatible.layoutHash}.*Arena v[0-9]+.*Regenerate`,
    ),
  );
  expect(incompatible.snapshot()).toEqual(initial);
  expect(incompatible.restoreCount).toBe(0);
});

test("restoreWorld rejects malformed or truncated varint zero-runs with CORRUPT", () => {
  const first = createGame();
  const snap = saved(first.app);
  const second = createGame();
  const expectCorrupt = (bad: WorldSnapshot) => {
    try {
      restoreWorld(second.app.world, bad);
      throw new Error("expected restoreWorld to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(SaveError);
      expect((error as SaveError).code).toBe("CORRUPT");
    }
  };
  // 5-byte varint with overflow bits (0x80*4 + 0x10).
  expectCorrupt({
    ...snap,
    bytes: Buffer.from([0x00, 0x80, 0x80, 0x80, 0x80, 0x10]).toString("base64"),
  });
  // Empty snapshot with truncated varint byte (0x80) must not fall through to normal return.
  expectCorrupt({ ...snap, byteLength: 0, bytes: Buffer.from([0x80]).toString("base64") });
  // Valid snapshot bytes with an extra trailing truncated varint byte (0x80).
  const raw = Buffer.from(snap.bytes, "base64");
  expectCorrupt({
    ...snap,
    bytes: Buffer.concat([raw, Buffer.from([0x80])]).toString("base64"),
  });
});

test("restoreWorld refuses data appended after Base64 padding and preserves the running world", () => {
  const world = createWorld({ maxEntities: 1 });
  const snapshot = captureWorld(world);
  expect(snapshot.bytes).toEndWith("=");
  const entity = world.spawn();

  expect(() => restoreWorld(world, { ...snapshot, bytes: `${snapshot.bytes}AAAA` })).toThrow(
    /\[save:CORRUPT\] world snapshot/,
  );
  expect(world.isAlive(entity)).toBe(true);
});

test("worldSnapshot version gate rejects pre-bit-31 legacy handle snapshots before restore and round-trips v2 bit-31 handles", () => {
  const Quick = defineSave("quick", 1, Schema.Struct({ world: worldSnapshot }));

  // Simulate a pre-v2 world where AudioSource2D held legacy unmasked handle 2671286911 for "intro.ogg".
  const legacyGame = createGame();
  const speaker = legacyGame.app.world.spawn();
  addTransform(legacyGame.app.world, speaker, { x: 0, y: 0 });
  legacyGame.app.world.add(speaker, AudioSource2D, { sound: 2671286911 });
  const rawCaptured = captureWorld(legacyGame.app.world);
  const unversionedLegacy = { byteLength: rawCaptured.byteLength, bytes: rawCaptured.bytes };
  const v1Legacy = { version: 1, byteLength: rawCaptured.byteLength, bytes: rawCaptured.bytes };

  const target = createGame();
  const intro = target.app.get(Assets).asset("sound", "intro.ogg");
  expect(intro).toBe(523803263);
  const targetHashBefore = target.app.world.stateHash();
  expect(target.app.world.restoreCount).toBe(0);

  // (a) Rejected at restoreWorld entry with explicit version incompatibility error; restoreCount stays 0.
  for (const legacy of [unversionedLegacy, v1Legacy]) {
    try {
      restoreWorld(target.app.world, legacy as unknown as WorldSnapshot);
      throw new Error("expected restoreWorld to reject legacy snapshot version");
    } catch (error) {
      expect(error).toBeInstanceOf(SaveError);
      expect((error as SaveError).code).toBe("WORLD_LAYOUT");
      expect((error as SaveError).message).toMatch(/unsupported snapshot version/);
    }
    expect(target.app.world.restoreCount).toBe(0);
    expect(target.app.world.stateHash()).toBe(targetHashBefore);
  }

  // (b) Rejected at serialized save boundary (`readSave` / `worldSnapshot` schema) when loading pre-v2 JSON.
  const LegacyQuick = defineSave(
    "quick",
    1,
    Schema.Struct({
      world: Schema.Struct({ byteLength: Schema.Int, bytes: Schema.String }),
    }),
  );
  const sealedUnversioned = writeSave(LegacyQuick, { world: unversionedLegacy }, { time: 0 });
  const rejectedBySchema = readSave(Quick, sealedUnversioned);
  expect(rejectedBySchema.status).toBe("unreadable");
  if (rejectedBySchema.status === "unreadable") {
    expect(rejectedBySchema.error.code).toBe("INVALID");
    expect(rejectedBySchema.error.message).toMatch(/world\.version/);
  }

  // (c) Current v2 world snapshot with 31-bit masked handle (523803263) saves and restores cleanly.
  const modernSource = createGame();
  const modernIntro = modernSource.app.get(Assets).asset("sound", "intro.ogg");
  expect(modernIntro).toBe(523803263);
  const modernSpeaker = modernSource.app.world.spawn();
  addTransform(modernSource.app.world, modernSpeaker, { x: 10, y: 20 });
  modernSource.app.world.add(modernSpeaker, AudioSource2D, { sound: modernIntro });

  const exported = writeSave(Quick, { world: captureWorld(modernSource.app.world) }, { time: 0 });
  const loaded = readSave(Quick, exported);
  expect(loaded.status).toBe("ok");
  if (loaded.status !== "ok") throw new Error(loaded.status);
  expect(loaded.value.world.version).toBe(WORLD_SNAPSHOT_VERSION);

  restoreWorld(target.app.world, loaded.value.world);
  expect(target.app.world.restoreCount).toBe(1);
  const restoredSound = target.app.world.getField(modernSpeaker, AudioSource2D, "sound");
  expect(restoredSound).toBe(523803263);
  expect(target.app.get(Assets).nameOf(restoredSound)).toBe("intro.ogg");
});
