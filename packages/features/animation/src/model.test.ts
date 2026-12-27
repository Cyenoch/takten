import { expect, test } from "bun:test";
import {
  ModelPose,
  validateModelDrivers,
  compileAnimations,
  compileClip,
  type ModelAnimationData,
} from "./documents";
import { CharacterRoot, characterAnimationPlugin } from "./physics";
import { inspectAnimation } from "./debug";
import { Hit, schema, setup, record, machine } from "./testing";
import {
  defineMachine,
  presentationAnimation,
  AnimationPlayer,
  AnimationStateMachine,
  modelPoseOf,
  modelSocketOf,
  modelAttachmentOf,
  bindModelSocket,
  stopAnimation,
  queueClip,
  resetPose,
  SocketAttachment3D,
  RootMotion3D,
  play,
  playOneShot,
  stopOneShot,
  seek,
  machineParameters,
  enterState,
  animationPlugin,
  Animations,
  solveModelControls,
} from "./index";
import {
  transformPlugin,
  transform3D,
  addTransform3D,
  Transform3D,
  ChildOf,
} from "@takten/transform";
import { buildApp, createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import {
  CharacterController3D,
  CharacterMotor3D,
  driveMotor3D,
  Collider3D,
  Physics3D,
  RigidBody3D,
  physics3dPlugin,
} from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { Effect } from "effect";
import { assetsPlugin } from "@takten/assets";
import {
  ModelAnimation3D,
  Model3D,
  modelPoseTargets3D,
  sampleDrawable3D,
  sampleModelPose3D,
} from "@takten/graphics3d";
import { headlessRender } from "@takten/render";
import { VisualEffects, visualEffectsPlugin } from "./vfx";
import { spatialEffects } from "./vfx/spatial";

const source = "models/hero.glb";
const rest = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const model: ModelAnimationData = {
  defaultScene: "Hero",
  scenes: [
    {
      name: "Hero",
      nodes: [
        { ...rest, id: "root", index: 2, parent: -1 },
        { ...rest, id: "shoulder", index: 1, parent: 2 },
        { ...rest, id: "elbow", index: 0, parent: 1, translation: [1, 0, 0] },
        { ...rest, id: "hand", index: 3, parent: 0, translation: [1, 0, 0], weights: [0] },
      ],
      sockets: [{ ...rest, id: "tip", node: 3, translation: [0, 0, 1] }],
    },
  ],
  clips: [
    {
      name: "Run",
      duration: 1,
      channels: [
        {
          node: 2,
          path: "translation",
          interpolation: "LINEAR",
          times: [0, 1],
          values: [0, 0, 0, 4, 0, 0],
        },
        { node: 3, path: "weights", interpolation: "STEP", times: [0, 0.5, 1], values: [0, 1, 0] },
      ],
    },
  ],
};
const models = new Map([[source, model]]);
const binding = { source, clip: "Run" };

test("attached plays sample the active bone and socket and retire before a reused slot can bind", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 4 })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(animationPlugin())
      .use(headlessRender())
      .use(visualEffectsPlugin({ spatial: spatialEffects })),
  );
  const { world } = app;
  const clip = app
    .get(Animations)
    .defineClip("run", compileClip({ model: binding }, "run", schema, models));
  const spawn = (x: number) => {
    const id = world.spawn();
    addTransform3D(world, id, { x });
    world.add(id, AnimationPlayer, { clip });
    app.step();
    return id;
  };
  const entity = spawn(5);
  const fx = app.get(VisualEffects);
  const handle = Effect.runSync(
    fx.prepare(
      {
        formatVersion: 2,
        space: "spatial",
        layers: [],
        lifetime: { kind: "sustained", tail: 1 },
      },
      "sword.vfx.json",
    ),
  );
  const hand = fx.start(handle, { seed: 1, anchor: { world, entity, bone: "hand" } });
  const tip = fx.start(handle, { seed: 2, anchor: { world, entity, socket: "tip" } });
  app.frame(0);
  expect(tip.sample.anchor).toEqual(modelSocketOf(app, entity, "tip", 0));
  expect(hand.sample.anchor.m03).toBeCloseTo(tip.sample.anchor.m03);
  expect(hand.sample.anchor.m23).toBe(0);
  expect(tip.sample.anchor.m23).toBe(1);
  world.destroyImmediate(entity);
  spawn(45);
  app.frame(0);
  expect([hand.state, tip.state]).toEqual(["retired", "retired"]);
});

test("a moving presentation socket and its attached item drive the current effect sample", () =>
  runTest(
    Effect.gen(function* () {
      let tipX: number | undefined;
      let itemX: number | undefined;
      const app = yield* buildApp(
        createApp({ maxEntities: 4, presentationEntities: 8 })
          .presentationFrame(
            "tool",
            () =>
              ({ alpha }) => {
                tipX = modelSocketOf(target, actor, "tip", alpha).m03;
                itemX = modelAttachmentOf(target, item, alpha)?.m03;
              },
            FRAME_ORDER.sockets,
          )
          .use(transformPlugin)
          .use(transform3D({ storage: "presentation" }))
          .use(assetsPlugin)
          .use(headlessRender())
          .use(visualEffectsPlugin({ spatial: spatialEffects }))
          .use(animationPlugin()),
      );
      const world = app.presentation;
      const target = presentationAnimation(app);
      const clip = app
        .get(Animations)
        .defineClip("run", compileClip({ model: binding }, "run", schema, models));
      const root = world.spawn();
      const actor = world.spawn();
      const item = world.spawn();
      addTransform3D(world, root);
      addTransform3D(world, actor, { x: 1 });
      world.relate(actor, ChildOf, root);
      world.add(actor, AnimationPlayer, { clip });
      addTransform3D(world, item, { x: 2 });
      world.add(item, SocketAttachment3D, { actor, socket: "tip" });
      app.frame(0);
      const fx = app.get(VisualEffects);
      const handle = yield* fx.prepare(
        {
          formatVersion: 2,
          space: "spatial",
          layers: [],
          lifetime: { kind: "sustained", tail: 1 },
        },
        "tool.vfx.json",
      );
      const tip = fx.start(handle, { seed: 1, anchor: { world, entity: actor, socket: "tip" } });
      const held = fx.start(handle, { seed: 2, anchor: { world, entity: item } });
      app.frame(0);
      expect(tip.sample.anchor.m03).toBe(3);
      expect(held.sample.anchor.m03).toBe(5);
      world.set(root, Transform3D, { x: 10 });
      world.set(item, Transform3D, { x: 4 });
      app.frame(0.125);
      expect(tip.sample.anchor.m03).toBeCloseTo(13.5);
      expect(held.sample.anchor.m03).toBeCloseTo(17.5);
      expect(tipX).toBe(tip.sample.anchor.m03);
      expect(itemX).toBe(held.sample.anchor.m03);
      app.setExecutionPhase("paused_idle");
      app.frame(1);
      expect(tip.age).toBeCloseTo(0.125);
      app.setExecutionPhase("stepping_once");
      app.step();
      app.notifyTimelineSeek(1);
      app.frame(0);
      expect(tip.age).toBeCloseTo(0.125 + app.stepDt);
      app.setExecutionPhase("playing");
      app.frame(app.stepDt);
      expect(tip.age).toBeCloseTo(0.125 + 2 * app.stepDt);
    }),
  ));

function constantClip(x: number, loop: "none" | "loop" = "loop") {
  const take = model.clips[0]!;
  const channel = { ...take.channels[0]!, values: [x, 0, 0, x, 0, 0] };
  return compileClip(
    { model: binding, loop },
    "pose",
    schema,
    new Map([[source, { ...model, clips: [{ ...take, channels: [channel] }] }]]),
  );
}

test("game clips link a single selected take, resolve stable masks and locate missing assets", async () => {
  const path = "hero.clip.json";
  const read = async () =>
    JSON.stringify({ model: { ...binding, mask: ["shoulder"], includeDescendants: true } });
  const data = await compileAnimations(schema, read, [path], models);
  const actor = {
    id: "hero",
    parent: null,
    inherited: null,
    components: { AnimationPlayer: { clip: path }, ModelAnimation3D: { clip: "Run" } },
  };
  expect(() => validateModelDrivers("arena.scene.json", new Map([["hero", actor]]), data)).toThrow(
    /hero.*AnimationPlayer.*ModelAnimation3D/,
  );
  expect(data[path]).toMatchObject({
    length: 1,
    model: { mask: [1, 0, 3], take: { name: "Run" } },
  });
  expect(() => compileClip({ model: binding }, path, schema)).toThrow(
    /hero\.clip\.json.*hero\.glb/,
  );
  expect(() =>
    compileClip({ model: { ...binding, mask: ["missing"] } }, path, schema, models),
  ).toThrow(/missing/);
});

test("fixed and display samples preserve STEP keys, actor phases and silent restore", () => {
  const { anim, app, world } = setup();
  const clip = anim.defineClip(
    "run",
    compileClip({ model: binding, length: 2 }, "run", schema, models),
  );
  const a = world.spawn();
  const b = world.spawn();
  world.add(a, AnimationPlayer, { clip, speed: 60 });
  world.add(b, AnimationPlayer, { clip, speed: 30 });
  app.step();
  app.step();
  expect(modelSocketOf(app, a, "tip")).toMatchObject({ m03: 4, m23: 1 });
  expect(modelSocketOf(app, b, "tip").m03).toBe(3);
  expect(modelPoseOf(app, a)?.byId.get("hand")?.weights).toEqual([1]);
  expect(modelPoseOf(app, a, 0.99)?.byId.get("hand")?.weights).toEqual([0]);
  expect(modelSocketOf(app, a, "tip", 0.5).m03).toBe(3);
  const snapshot = world.snapshot();
  app.step();
  world.restore(snapshot);
  expect(modelSocketOf(app, a, "tip", 0).m03).toBe(4);
  seek(app, a, 0.25, { sampleNow: true });
  expect(modelSocketOf(app, a, "tip", 0).m03).toBe(2.5);
});

test("direction follows each ping-pong leg and interrupts silence the entire outgoing fade", () => {
  const { app, world, anim } = setup();
  const clip = anim.defineClip(
    "ping",
    compileClip(
      {
        model: binding,
        loop: "pingPong",
        events: {
          entry: { event: "Hit", keys: { 0: { damage: 0 } } },
          outward: {
            event: "Hit",
            direction: "forward",
            keys: { 0.5: { damage: 1 }, 1: { damage: 2 } },
          },
          returning: { event: "Hit", direction: "reverse", keys: { 0.5: { damage: 3 } } },
        },
      },
      "ping",
      schema,
      models,
    ),
  );
  const actor = world.spawn();
  world.add(actor, AnimationPlayer, { clip, speed: 150 });
  expect(record(app, 2)).toEqual([
    "1:hit 0",
    "2:hit 1",
    "2:hit 2",
    "2:hit 3",
    "2:hit 0",
    "2:hit 1",
  ]);
  world.set(actor, AnimationPlayer, { playing: false });
  playOneShot(app, actor, clip, { speed: 60, fadeOut: 0.2 });
  expect(record(app, 1)).toEqual(["1:hit 0"]);
  stopOneShot(app, actor);
  const checkpoint = world.snapshot();
  expect(record(app, 4)).toEqual([]);
  world.restore(checkpoint);
  expect(record(app, 4)).toEqual([]);
});

test("movement consumes only this step's request, before physics and pose publication", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, stepRate: 60, rollback: true })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(animationPlugin())
      .system("update", "move", ({ world }) => () => {
        const delta = world.get(e, RootMotion3D);
        world.mutate(e, Transform3D, (t) => {
          t.x = Math.min(6, t.x + delta.x);
          // The platform carries the actor independently of the stride.
          t.y += 0.25;
        });
      }),
  );
  const { world } = app;
  const anim = app.get(Animations);
  const e = world.spawn();
  addTransform3D(world, e);
  const run = anim.defineClip(
    "run",
    compileClip(
      { model: { ...binding, rootMotion: { node: "root", x: true } }, loop: "loop" },
      "run",
      schema,
      models,
    ),
  );
  world.add(e, AnimationPlayer, { clip: run, speed: 45 });
  app.step();
  const checkpoint = world.snapshot();
  const history = () =>
    Array.from({ length: 3 }, () => {
      app.step();
      const tip = modelSocketOf(app, e, "tip");
      return [world.get(e, RootMotion3D).x, tip.m03, tip.m13, world.stateHash()];
    });
  const steps = history();
  expect(steps.map((step) => step.slice(0, 3))).toEqual([
    [3, 5, 0.5],
    [3, 8, 0.75],
    [3, 8, 1],
  ]);
  world.set(e, AnimationPlayer, { playing: false });
  app.step();
  expect(world.get(e, RootMotion3D).x).toBe(0);
  expect(modelSocketOf(app, e, "tip")).toMatchObject({ m03: 8, m13: 1.25 });
  world.set(e, AnimationPlayer, { playing: true, speed: -45 });
  app.step();
  expect(world.get(e, RootMotion3D).x).toBe(-3);
  expect(modelSocketOf(app, e, "tip").m03).toBe(5);
  world.restore(checkpoint);
  expect(history()).toEqual(steps);
});

test.each([false, true])(
  "a modeled stride (layered=%s) survives placement once, rides a platform and stops at a Rapier wall across restore",
  (layered) => {
    const builder = createApp({
      maxEntities: 16,
      stepRate: 60,
      deterministic: true,
      rollback: true,
    })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin())
      .use(
        physics3dPlugin({
          motors: true,
          backend: rapierPhysics3d(),
          settings: { gravityY: 0, substeps: 4 },
        }),
      )
      .use(characterAnimationPlugin());
    return runTest(
      Effect.map(buildApp(builder), (app) => {
        const { world } = app;
        const physics = app.get(Physics3D);
        const body = world.spawn();
        addTransform3D(world, body, { y: 0.81 });
        world.add(body, RigidBody3D, { type: "kinematic" });
        world.add(body, Collider3D, { shape: "capsule", radius: 0.3, halfHeight: 0.5 });
        world.add(body, CharacterController3D);
        world.add(body, CharacterMotor3D);
        const generation = world.getField(body, CharacterMotor3D, "generation");
        const platform = world.spawn();
        addTransform3D(world, platform, { y: -0.2 });
        world.add(platform, RigidBody3D, { type: "kinematic" });
        world.add(platform, Collider3D, { shape: "box", hx: 2, hy: 0.2, hz: 2 });
        const wall = world.spawn();
        addTransform3D(world, wall, { x: 1.45 });
        world.add(wall, RigidBody3D, { type: "fixed" });
        world.add(wall, Collider3D, { shape: "box", hx: 0.5, hy: 3, hz: 3 });
        const actor = world.spawn();
        world.relate(actor, ChildOf, body);
        addTransform3D(world, actor, { scaleX: 0.1, scaleY: 0.1, scaleZ: 0.1 });
        const clip = app
          .get(Animations)
          .defineClip(
            "stride",
            compileClip(
              { model: { ...binding, rootMotion: { node: "root", x: true } }, loop: "loop" },
              "stride",
              schema,
              models,
            ),
          );
        if (layered) {
          const library = app.get(Animations);
          library.defineClip(
            "gesture",
            compileClip(
              { model: { ...binding, mask: ["hand"] }, loop: "loop" },
              "gesture",
              schema,
              models,
            ),
          );
          library.defineMachine(
            "gestureMachine",
            defineMachine({ initial: "gesture", states: { gesture: { clip: "gesture" } } }),
          );
          const machine = library.defineMachine(
            "locomotion",
            defineMachine({
              initial: "walk",
              states: { walk: { clip: "stride" } },
              layers: [
                {
                  id: "upper",
                  machine: "gestureMachine",
                  mode: "override",
                  mask: { include: ["shoulder"], descendants: true },
                  weight: 0.5,
                  speed: 1,
                  events: "active",
                },
              ],
            }),
          );
          world.add(actor, AnimationStateMachine, { machine, speed: 45 });
        } else world.add(actor, AnimationPlayer, { clip, speed: 45 });
        const setPlaying = (playing: boolean) => {
          if (layered) world.set(actor, AnimationStateMachine, { playing });
          else world.set(actor, AnimationPlayer, { playing });
        };
        world.add(actor, CharacterRoot, { blend: "replacePlanar" });
        app.step();
        expect(physics.character(body)!.support).toBe(platform);
        physics.target(platform, { x: 0, y: -0.2, z: 0.1 });
        driveMotor3D(world, body, generation, { x: 6, z: 0 });
        app.step();
        expect(physics.character(body)!.velocityDelta.x).toBe(0);
        expect(physics.character(body)!.carry.z).toBeCloseTo(0.1, 5);
        expect(modelSocketOf(app, actor, "tip").m03).toBeCloseTo(0.5, 5);
        physics.teleport(body, { x: 0, y: 0.81, z: 0 }, "clear");
        app.step();
        expect(physics.character(body)!.pending.x).toBeCloseTo(0.3, 5);
        const checkpoint = world.snapshot();
        const resume = () => {
          setPlaying(false);
          driveMotor3D(world, body, generation, { x: 0, z: 6 });
          app.step();
          const motion = physics.character(body)!;
          expect(motion.achieved.x).toBeCloseTo(0.3, 3);
          expect(motion.achieved.z).toBeCloseTo(0.1, 3);
          expect(motion.pending.x).toBe(0);
          app.step();
          expect(physics.character(body)!.achieved.x).toBe(0);
          setPlaying(true);
          app.stepN(2);
          expect(physics.character(body)!.displacement.x).toBeCloseTo(0.3, 5);
          expect(physics.character(body)!.achieved.x).toBeCloseTo(0.04, 3);
          expect(modelSocketOf(app, actor, "tip").m03).toBeCloseTo(0.84, 3);
          if (layered) setPlaying(false);
          else stopAnimation(app, actor);
          driveMotor3D(world, body, generation, { x: 0, z: 6 });
          app.step();
          expect(physics.character(body)!.achieved.x).toBe(0);
          expect(physics.character(body)!.achieved.z).toBeCloseTo(0.1, 3);
          return [world.stateHash(), modelSocketOf(app, actor, "tip")];
        };
        const result = resume();
        world.restore(checkpoint);
        expect(resume()).toEqual(result);
      }),
      headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
    );
  },
);

test("a masked swing and additive recoil ride above a gait and interrupted machine fades", () => {
  const { app, anim, world } = setup();
  const clip = (name: string, node: number, x: number, y: number, mask?: string[]) => {
    const take = {
      name,
      duration: 1,
      channels: [
        {
          path: "translation" as const,
          node,
          interpolation: "LINEAR" as const,
          times: [0, 1],
          values: [x, y, 0, x, y, 0],
        },
      ],
    };
    return anim.defineClip(
      name,
      compileClip(
        { model: { source, clip: name, ...(mask && { mask }) }, loop: "loop" },
        name,
        schema,
        new Map([[source, { ...model, clips: [take] }]]),
      ),
    );
  };
  clip("walk", 2, 1, 0);
  clip("run", 2, 5, 0);
  clip("idle", 2, 0, 0);
  clip("stun", 2, 8, 0);
  const swing = clip("swing", 1, 0, 1, ["shoulder"]);
  const recoil = clip("recoil", 1, 0, 2, ["shoulder"]);
  const handle = anim.defineMachine(
    "hero",
    machine({
      start: "move",
      parameters: { speed: 0 },
      states: {
        move: {
          blend: {
            x: "speed",
            points: { slow: { clip: "walk", x: 0 }, fast: { clip: "run", x: 1 } },
          },
        },
        idle: { clip: "idle" },
        stun: { clip: "stun" },
      },
    }),
  );
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine: handle });
  machineParameters(app, handle).set(actor, "speed", 0.5);
  app.step();
  const point = () => modelSocketOf(app, actor, "tip");
  expect(point().m03).toBeCloseTo(5);
  playOneShot(app, actor, swing);
  playOneShot(app, actor, recoil, { additive: true });
  enterState(app, actor, "idle", { fade: 4 / 60 });
  app.step();
  expect(point().m13).toBeCloseTo(3);
  expect(point().m03).toBeCloseTo(4.25);
  expect(modelSocketOf(app, actor, "tip", 0.5).m03).toBeCloseTo(4.625);
  enterState(app, actor, "stun", { fade: 4 / 60 });
  app.step();
  expect(point().m03).toBeCloseTo(5.125);
  stopOneShot(app, actor);
  app.step();
  expect(point().m13).toBeCloseTo(0);
  const captured = point().m03;
  enterState(app, actor, "idle", { capture: true, fade: 4 / 60 });
  app.step();
  expect(point().m03).toBeCloseTo(2 + (captured - 2) * 0.75);
  expect(modelSocketOf(app, actor, "tip", 0.5).m03).toBeCloseTo(2 + (captured - 2) * 0.875);
  const snapshot = world.snapshot();
  app.stepN(5);
  world.restore(snapshot);
  expect(point().m03).toBeCloseTo(2 + (captured - 2) * 0.75);
});

test("the last frame of a canceled gesture interpolates into a held base pose", () => {
  const { app, world, anim } = setup();
  const clip = anim.defineClip(
    "run",
    compileClip({ model: binding, loop: "loop" }, "run", schema, models),
  );
  const actor = world.spawn();
  world.add(actor, AnimationPlayer, { clip });
  app.step();
  world.set(actor, AnimationPlayer, { playing: false });
  playOneShot(app, actor, clip, { fadeOut: 2 / 60, speed: 15 });
  app.step();
  stopOneShot(app, actor);
  app.step();
  expect(modelSocketOf(app, actor, "tip").m03).toBeCloseTo(2.5);
  app.step();
  expect(modelSocketOf(app, actor, "tip", 0.5).m03).toBeCloseTo(2.375);
  expect(modelSocketOf(app, actor, "tip").m03).toBeCloseTo(2);
});

test("pose targets follow driver edits, restored attachments and recycled entities before sampling", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 4, rollback: true })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(animationPlugin()),
  );
  const { world } = app;
  const library = app.get(Animations);
  const clip = library.defineClip("run", compileClip({ model: binding }, "run", schema, models));
  const machine = library.defineMachine(
    "move",
    defineMachine({ initial: "run", states: { run: { clip: "run" } } }),
  );
  const actor = world.spawn();
  const item = world.spawn();
  const gesture = world.spawn();
  const runner = world.spawn();
  addTransform3D(world, actor, { x: 8 });
  addTransform3D(world, item);
  app.step();
  const targets = () => modelPoseTargets3D(world);
  expect(targets()?.size).toBe(0);
  world.add(actor, AnimationPlayer, { clip });
  world.add(item, SocketAttachment3D, { actor, socket: "tip" });
  world.add(runner, AnimationStateMachine, { machine });
  playOneShot(app, gesture, clip);
  expect(targets()).toEqual(new Set([actor, item, gesture, runner]));
  app.step();
  const checkpoint = world.snapshot();
  const tip = modelSocketOf(app, actor, "tip").m03;
  expect(sampleDrawable3D(world, item, 1)?.m03).toBe(tip);
  world.remove(item, SocketAttachment3D);
  world.remove(actor, AnimationPlayer);
  expect(targets()).toEqual(new Set([gesture, runner]));
  expect(sampleDrawable3D(world, item, 1)?.m03).toBe(0);
  world.destroyImmediate(runner);
  const replacement = world.spawn();
  expect(targets()).toEqual(new Set([gesture]));
  world.add(replacement, AnimationPlayer, { clip });
  expect(targets()).toEqual(new Set([replacement, gesture]));
  world.restore(checkpoint);
  expect(targets()).toEqual(new Set([actor, item, gesture, runner]));
  expect(sampleDrawable3D(world, item, 1)?.m03).toBe(tip);
  expect(sampleModelPose3D(world, runner, 1)?.source).toBe(source);
});

test("headless IK and held items use the same current and interpolated joint sample", () => {
  const reach = {
    kind: "reach" as const,
    start: "shoulder",
    middle: "elbow",
    end: "hand",
    target: { x: 1, y: 1, z: 0 },
    pole: { x: 0, y: 1, z: 0 },
  };
  const app = buildTestApp(
    createApp({ maxEntities: 16, stepRate: 60, rollback: true })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(animationPlugin({ modelControls: () => [reach] })),
  );
  const { world } = app;
  const actor = world.spawn();
  const item = world.spawn();
  addTransform3D(world, actor, { x: 7 });
  addTransform3D(world, item, { z: 2 });
  const handle = app
    .get(Animations)
    .defineClip("run", compileClip({ model: binding }, "run", schema, models));
  world.add(actor, AnimationPlayer, { clip: handle });
  world.add(item, SocketAttachment3D, { actor, socket: "tip" });
  app.step();
  const pose = modelPoseOf(app, actor)!;
  expect(pose.results[0]!.residual).toBeLessThan(1e-8);
  expect(pose.byId.get("elbow")!.global.m13).toBeCloseTo(1);
  expect(modelSocketOf(app, actor, "tip").m03).toBeCloseTo(8);
  expect(modelAttachmentOf(app, item)?.m23).toBeCloseTo(3);
  expect(sampleDrawable3D(world, item, 0.5)?.m13).toBeCloseTo(1);
  expect(sampleModelPose3D(world, actor, 1)).toBe(pose);
  const locals = pose.nodes.map((node) => ({ ...node.rest }));
  const [far, aim] = solveModelControls(model.scenes[0]!, locals, [
    { ...reach, target: { x: 3, y: 0, z: 0 }, pole: { x: 1, y: 0, z: 0 } },
    {
      kind: "aim",
      node: "hand",
      target: { x: 2, y: 0, z: 0 },
      forward: { x: 1, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
    },
  ]);
  expect(far).toMatchObject({ reachable: false, fallback: true, residual: 1 });
  expect(aim?.fallback).toBe(true);
  const [limited] = solveModelControls(model.scenes[0]!, locals, [
    {
      kind: "aim",
      node: "hand",
      target: { x: 2, y: 0, z: 1 },
      forward: { x: 1, y: 0, z: 0 },
      up: { x: 0, y: 1, z: 0 },
      limit: Math.PI / 4,
    },
  ]);
  expect(limited!.residual).toBeCloseTo(Math.PI / 4);
  const nonUniform = pose.nodes.map((node) => ({ ...node.rest }));
  nonUniform[0]!.scaleY = 2;
  expect(() => solveModelControls(model.scenes[0]!, nonUniform, [reach])).toThrow(/root.*uniform/);
  world.destroyImmediate(actor);
  const recycled = world.spawn();
  addTransform3D(world, recycled);
  world.add(recycled, AnimationPlayer, { clip: handle });
  app.step();
  expect(modelAttachmentOf(app, item)).toBeNull();
  expect(sampleDrawable3D(world, item, 0.5)).toBeNull();
  expect(() => bindModelSocket(app, item, { world, entity: actor }, "tip")).toThrow(/inactive/);
  bindModelSocket(app, item, { world, entity: recycled }, "tip");
  expect(modelAttachmentOf(app, item)?.m23).toBeCloseTo(3);
  world.add(recycled, SocketAttachment3D, { actor: item, socket: "tip" });
  expect(() => modelAttachmentOf(app, item)).toThrow(/cyclic socket/);
});

test("a held hand follows another actor's current socket, including after rollback", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, rollback: true, stepRate: 60 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        animationPlugin({
          modelControls(world, entity) {
            if (entity === target && world.getField(target, AnimationPlayer, "playing")) return [];
            const goal = modelSocketOf(app, entity === target ? hand : target, "tip");
            return [
              {
                kind: "reach",
                start: "shoulder",
                middle: "elbow",
                end: "hand",
                target: { x: goal.m03 - 2, y: 1, z: 0 },
                pole: { x: 0, y: 1, z: 0 },
              },
            ];
          },
        }),
      ),
  );
  const { world } = app;
  const hand = world.spawn();
  const target = world.spawn();
  const clip = app
    .get(Animations)
    .defineClip("run", compileClip({ model: binding }, "run", schema, models));
  world.add(hand, AnimationPlayer, { clip });
  world.add(target, AnimationPlayer, { clip, speed: 15 });
  app.step();
  world.set(hand, AnimationPlayer, { playing: false });
  const snapshot = world.snapshot();
  const step = () => {
    app.step();
    expect(modelSocketOf(app, hand, "tip").m03).toBeCloseTo(1);
    return [world.stateHash(), modelSocketOf(app, hand, "tip")];
  };
  const moved = step();
  world.restore(snapshot);
  expect(step()).toEqual(moved);
  world.set(target, AnimationPlayer, { playing: false });
  expect(() => app.step()).toThrow(/cyclic model control/);
});

test("an entity cannot advance two model drivers", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .component(ModelAnimation3D, Model3D)
      .use(animationPlugin()),
  );
  const { world } = app;
  const actor = world.spawn();
  const clip = app
    .get(Animations)
    .defineClip("run", compileClip({ model: binding }, "run", schema, models));
  world.add(actor, AnimationPlayer, { clip });
  world.add(actor, ModelAnimation3D, { clip: "Run" });
  expect(() => app.step()).toThrow(/entity .*ModelAnimation3D.*AnimationPlayer/);
  expect(world.getField(actor, AnimationPlayer, "depth")).toBe(0);
});

test("looped yaw preserves complete turns, reverse retraces and seek requests no travel", () => {
  const { app, world, anim } = setup();
  const turn = {
    ...model.clips[0]!,
    channels: [
      {
        node: 2,
        path: "rotation" as const,
        interpolation: "LINEAR" as const,
        times: [0, 0.25, 0.5, 0.75, 1],
        values: [
          0,
          0,
          0,
          1,
          0,
          Math.SQRT1_2,
          0,
          Math.SQRT1_2,
          0,
          1,
          0,
          0,
          0,
          Math.SQRT1_2,
          0,
          -Math.SQRT1_2,
          0,
          0,
          0,
          -1,
        ],
      },
    ],
  };
  const handle = anim.defineClip(
    "spin",
    compileClip(
      { model: { ...binding, rootMotion: { node: "root", yaw: true } }, loop: "loop" },
      "spin",
      schema,
      new Map([[source, { ...model, clips: [turn] }]]),
    ),
  );
  const actor = world.spawn();
  world.add(actor, AnimationPlayer);
  play(app, actor, handle, { speed: 75 });
  app.stepN(2);
  expect(world.get(actor, RootMotion3D).yaw).toBeCloseTo(Math.PI * 2.5);
  expect(modelSocketOf(app, actor, "tip").m03).toBeCloseTo(2);
  world.set(actor, AnimationPlayer, { speed: -1 });
  app.step();
  expect(world.get(actor, RootMotion3D).yaw).toBeCloseTo(-Math.PI * 2.5);
  seek(app, actor, 0.75);
  app.step();
  expect(world.get(actor, RootMotion3D).yaw).toBe(0);
});

test("the editor and the game agree on cubic tangents and additive rotation and scale", () => {
  const { app, world, anim } = setup();
  const data = compileClip(
    { model: binding },
    "cubic",
    schema,
    new Map([
      [
        source,
        {
          ...model,
          clips: [
            {
              name: "Run",
              duration: 2,
              channels: [
                {
                  node: 2,
                  path: "translation",
                  interpolation: "CUBICSPLINE",
                  times: [0, 2],
                  values: [0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0],
                },
                {
                  node: 1,
                  path: "rotation",
                  interpolation: "LINEAR",
                  times: [0, 2],
                  values: [0, 0, 0, 1, 0, 0, 1, 0],
                },
                {
                  node: 1,
                  path: "scale",
                  interpolation: "LINEAR",
                  times: [0, 2],
                  values: [1, 1, 1, 3, 3, 3],
                },
              ],
            },
          ],
        },
      ],
    ]),
  );
  const actor = world.spawn();
  const handle = anim.defineClip("cubic", data);
  playOneShot(app, actor, handle, { speed: 60, additive: true, fadeIn: 4 / 60 });
  app.stepN(2);
  const preview = new ModelPose(source, data.model!.scene);
  preview.preview([{ binding: data.model!, phase: 0.5, weight: 0.5, mode: "add" }]);
  const socket = preview.sockets.get("tip")!;
  expect(socket.m03).toBeCloseTo(1.25 + 3 * Math.SQRT1_2);
  expect(socket.m13).toBeCloseTo(3 * Math.SQRT1_2);
  expect(modelSocketOf(app, actor, "tip")).toEqual(socket);
  preview.preview([{ binding: data.model!, phase: 0.25, weight: 0.375, mode: "add" }]);
  expect(modelSocketOf(app, actor, "tip", 0.5)).toEqual(preview.sockets.get("tip")!);
});

test("a typed machine reports cue ownership and restores an interrupted swing across display schedules", () => {
  const { app, world, anim } = setup();
  const walk = compileClip({ model: binding, loop: "loop" }, "run", schema, models);
  anim.defineClip("idle", walk);
  anim.defineClip("run", JSON.parse(JSON.stringify(walk)));
  const swing = compileClip(
    {
      model: binding,
      events: { hit: { event: "Hit", direction: "forward", keys: { 0.05: { damage: 7 } } } },
    },
    "swing",
    schema,
    models,
  );
  anim.defineClip("swing", swing);
  const handle = anim.defineMachine(
    defineMachine("hero", {
      params: { moving: false, attack: "trigger", cancel: "trigger" },
      initial: "idle",
      states: {
        idle: {
          clip: "idle",
          transitions: [{ id: "start", to: "run", when: ({ params }) => params.moving }],
        },
        run: {
          clip: "run",
          transitions: [
            { id: "swing", to: "swing", when: ({ params }) => params.attack, fade: 0.1 },
          ],
        },
        swing: { clip: "swing", transitions: [{ id: "finish", to: "idle", atEnd: true }] },
      },
      anyState: [
        {
          id: "interrupt",
          to: "run",
          when: ({ params }) => params.cancel,
          priority: 10,
          fade: 0.1,
        },
      ],
    }),
  );
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine: handle });
  app.step();
  const params = machineParameters(app, handle);
  params.set(actor, "moving", true);
  app.step();
  params.trigger(actor, "attack");
  app.step();
  const before = world.stateHash();
  expect(inspectAnimation(app, actor)).toMatchObject({
    tick: 0,
    transition: "swing",
    eventOwners: ["swing"],
    nextTransitions: ["interrupt", "finish"],
    model: { scene: "Hero", sampledChannels: 4 },
  });
  expect(world.stateHash()).toBe(before);
  const saved = world.snapshot();
  const contacts: number[] = [];
  app.onStepEvent(Hit, (event) => contacts.push(event.damage));
  const replay = (display: boolean) => {
    params.trigger(actor, "cancel");
    return Array.from({ length: 7 }, () => {
      app.step();
      if (display) {
        modelPoseOf(app, actor, 0.25);
        modelPoseOf(app, actor, 0.75);
        app.setExecutionPhase("paused_idle");
        expect(modelSocketOf(app, actor, "tip", 0)).toEqual(modelSocketOf(app, actor, "tip"));
        app.setExecutionPhase("playing");
      }
      return [
        world.stateHash(),
        modelSocketOf(app, actor, "tip"),
        inspectAnimation(app, actor)?.eventOwners,
      ];
    });
  };
  const headless = replay(false);
  world.restore(saved);
  expect(replay(true)).toEqual(headless);
  expect(contacts).toEqual([]);
  world.restore(saved);
  app.stepN(4);
  expect(contacts).toEqual([7]);
  const incompatible = { ...walk, model: { ...walk.model!, source: "models/other.glb" } };
  expect(() => anim.replaceClip("swing", incompatible)).toThrow(/hero.*swing.*incompatible/);
  expect(anim.clipOf(anim.clip("swing")).model?.source).toBe(source);
  app.step();
  expect(modelPoseOf(app, actor)?.scene).toBe("Hero");
});

test("negative rates own reverse entry keys on a machine and an independent one-shot", () => {
  const { app, world, anim } = setup();
  const clip = anim.defineClip(
    "back",
    compileClip(
      {
        model: binding,
        events: {
          hit: {
            event: "Hit",
            direction: "reverse",
            keys: { 1: { damage: 8 }, 0.5: { damage: 4 }, 0: { damage: 2 } },
          },
          miss: {
            event: "Hit",
            direction: "forward",
            keys: { 1: { damage: 99 }, 0.5: { damage: 99 } },
          },
        },
      },
      "back",
      schema,
      models,
    ),
  );
  const actor = world.spawn();
  const handle = anim.defineMachine(
    "reverse",
    machine({ start: "back", states: { back: { clip: "back", speed: -30 } } }),
  );
  world.add(actor, AnimationStateMachine, { machine: handle });
  expect(record(app, 2)).toEqual(["1:hit 8", "2:hit 4"]);
  expect(modelSocketOf(app, actor, "tip").m03).toBe(4);
  world.set(actor, AnimationStateMachine, { playing: false });
  playOneShot(app, actor, clip, { speed: -30 });
  expect(record(app, 2)).toEqual(["1:hit 8", "2:hit 4"]);
});

test("linked replacements validate the complete new generation before changing either World", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8, stepRate: 60 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin()),
  );
  const anim = app.get(Animations);
  const data = compileClip({ model: binding, loop: "loop" }, "walk", schema, models);
  const walk = anim.defineClip("walk", data);
  anim.defineClip("run", data);
  const machineHandle = anim.defineMachine(
    "gait",
    machine({
      parameters: { speed: 0.5 },
      start: "move",
      states: {
        move: {
          blend: {
            x: "speed",
            points: { low: { x: 0, clip: "walk" }, high: { x: 1, clip: "run" } },
          },
        },
      },
    }),
  );
  const actor = app.world.spawn();
  app.world.add(actor, AnimationStateMachine, { machine: machineHandle });
  const portrait = app.presentation.spawn();
  app.presentation.add(portrait, AnimationPlayer, { clip: walk });
  app.stepN(5);
  app.frame(0);
  app.frame(0.15);
  const held = app.world.spawn();
  const shot = app.presentation.spawn();
  const old = anim.defineClip("still", data);
  app.world.add(held, AnimationPlayer, { clip: walk });
  playOneShot(presentationAnimation(app), shot, old);
  app.step();
  app.frame(0.1);
  stopAnimation(app, held);
  const checkpoint = [app.world.stateHash(), app.presentation.stateHash(), anim.revision];
  const rig = data.model!.scene;
  const changed = {
    ...data,
    length: 0.1,
    model: {
      ...data.model!,
      scene: { ...rig, sockets: [{ ...rest, node: 3, id: "grip", translation: [0, 0, 3] }] },
    },
  };
  const candidates = new Map([
    ["walk", changed],
    ["run", changed],
  ]);
  const inspected: string[] = [];
  anim.proposedModels(candidates, (w, e, binding) => {
    inspected.push(
      [w === app.world ? "game" : "portrait", e, binding.scene.sockets![0]!.id].join("/"),
    );
  });
  expect(inspected.sort()).toEqual(
    [
      `game/${actor}/grip`,
      `game/${held}/grip`,
      `portrait/${portrait}/grip`,
      `portrait/${shot}/tip`,
    ].sort(),
  );
  expect(() =>
    anim.proposedModels(candidates, () => {
      throw new Error("invalid new model");
    }),
  ).toThrow(/invalid new model/);
  expect([app.world.stateHash(), app.presentation.stateHash(), anim.revision]).toEqual(checkpoint);
  const invalid = { ...changed, length: 1e-8 };
  expect(() =>
    anim.replaceClips(
      new Map([
        ["walk", changed],
        ["run", invalid],
      ]),
    ),
  ).toThrow(/run.*zero ticks/);
  expect(() => anim.replaceClips(new Map([["walk", changed]]))).toThrow(/incompatible model/);
  expect([app.world.stateHash(), app.presentation.stateHash(), anim.revision]).toEqual(checkpoint);
  expect(modelSocketOf(app, actor, "tip").m23).toBe(1);
  const target = presentationAnimation(app);
  expect(modelSocketOf(target, portrait, "tip").m23).toBe(1);
  anim.replaceClips(candidates);
  expect(anim.revision).toBe(checkpoint[2]! + 1);
  expect(modelSocketOf(app, actor, "grip").m23).toBe(3);
  expect(modelSocketOf(target, portrait, "grip")).toMatchObject({ m03: 6, m23: 3 });
  expect(anim.clip("walk")).toBe(walk);
  const gesture = anim.defineClip("gesture", changed);
  playOneShot(target, portrait, gesture);
  app.frame(0);
  const revision = anim.revision;
  expect(() => anim.replaceClip("gesture", data)).toThrow(/incompatible model layers/);
  expect(anim.revision).toBe(revision);
  expect(modelSocketOf(target, portrait, "grip").m23).toBe(3);
  play(target, portrait, walk, { capture: true, fade: 0.15, restart: true });
  const before = app.presentation.stateHash();
  expect(() =>
    anim.replaceClips(
      new Map([
        ["walk", data],
        ["run", data],
        ["gesture", data],
      ]),
    ),
  ).toThrow(/captured another rig/);
  expect(app.presentation.stateHash()).toBe(before);
  expect(anim.revision).toBe(revision);
});

test("model presentation markers use the owning clock and scrub policy", () => {
  const markers: string[] = [];
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8, stepRate: 60 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        animationPlugin({ events: [Hit], onPresentationMarker: ({ name }) => markers.push(name) }),
      ),
  );
  const clip = app.get(Animations).defineClip(
    "swing",
    compileClip(
      {
        model: binding,
        markers: { sound: { keys: { 0: "draw", 0.125: "whoosh", 0.25: "hit" } } },
        events: { contact: { event: "Hit", keys: { 0.125: { damage: 4 } } } },
      },
      "swing",
      schema,
      models,
    ),
  );
  const actor = app.presentation.spawn();
  app.presentation.add(actor, AnimationPlayer, { clip });
  const target = presentationAnimation(app);
  app.time.hold(0);
  const before = app.world.stateHash();
  app.frame(0);
  app.frame(0.125);
  expect(markers).toEqual(["draw", "whoosh"]);
  seek(target, actor, 0.5, { sampleNow: true });
  expect(modelSocketOf(target, actor, "tip").m03).toBe(4);
  expect(markers).toEqual(["draw", "whoosh"]);
  seek(target, actor, 0.125, { sampleNow: true });
  seek(target, actor, 0.5, { emitMarkers: true, sampleNow: true });
  app.frame(0);
  expect(markers).toEqual(["draw", "whoosh", "hit"]);
  expect(app.world.stateHash()).toBe(before);
});

test("ended poses solve current ECS controls once, even through interrupted captures and restore", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, rollback: true, stepRate: 60 })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(
        animationPlugin({
          modelControls: (w, e) => [
            {
              kind: "aim",
              node: "shoulder",
              forward: { x: 1, y: 0, z: 0 },
              up: { x: 0, y: 1, z: 0 },
              target: { x: 5, y: w.getField(e, Transform3D, "y"), z: 0 },
              weight: 0.5,
            },
          ],
        }),
      ),
  );
  const { world } = app;
  const actor = world.spawn();
  addTransform3D(world, actor);
  const clip = app.get(Animations).defineClip("held", constantClip(4, "none"));
  world.add(actor, AnimationPlayer, { clip, speed: 60 });
  app.stepN(2);
  const direction = () => modelSocketOf(app, actor, "tip").m10;
  expect(direction()).toBe(0);
  world.set(actor, Transform3D, { y: 1 });
  app.step();
  const expected = 0.3826834323650898;
  expect(direction()).toBeCloseTo(expected, 10);
  const restore = () => {
    const saved = world.snapshot();
    const before = direction();
    world.restore(saved);
    expect(direction()).toBe(before);
  };
  restore();
  for (let i = 0; i < 2; i++) {
    play(app, actor, clip, { restart: true, capture: true, fade: 4 / 60 });
    app.step();
    expect(direction()).toBeCloseTo(expected, 10);
    restore();
  }
  app.stepN(3);
  expect(direction()).toBeCloseTo(expected, 10);
});

test("stopped fades and resets retain their sockets through restore and clip replacement", () => {
  const { app, world, anim } = setup();
  const clip = anim.defineClip("a", constantClip(4));
  const reset = anim.defineClip("b", constantClip(8));
  const actor = world.spawn();
  world.add(actor, AnimationPlayer, { clip, reset });
  const socket = () => modelSocketOf(app, actor, "tip").m03;
  const check = (x: number) => {
    expect(socket()).toBe(x);
    const saved = world.snapshot();
    app.step();
    expect(socket()).toBe(x);
    world.restore(saved);
    expect(socket()).toBe(x);
  };
  app.step();
  stopAnimation(app, actor);
  check(6);
  play(app, actor, clip);
  app.step();
  play(app, actor, reset, { fade: 4 / 60 });
  app.step();
  stopAnimation(app, actor);
  check(7);
  anim.replaceClip("a", constantClip(0));
  check(4);
  stopAnimation(app, actor, { reset: true });
  check(10);
  anim.replaceClip("b", constantClip(6));
  check(8);
  play(app, actor, clip);
  app.step();
  expect(socket()).toBe(2);
  resetPose(app, actor);
  world.restore(world.snapshot());
  expect(socket()).toBe(8);
  app.step();
  expect(socket()).toBe(2);
  playOneShot(app, actor, clip);
  app.step();
  stopAnimation(app, actor, { reset: true });
  check(2);
  stopOneShot(app, actor);
  app.step();
  check(8);
  world.remove(actor, AnimationPlayer);
  expect(modelPoseOf(app, actor)).toBeUndefined();
});

test("display interpolation retains both edges of a player fade and a new shot", () => {
  const { app, world, anim } = setup();
  const clip = anim.defineClip("a", constantClip(4));
  const next = anim.defineClip("b", constantClip(8));
  const actor = world.spawn();
  const item = world.spawn();
  world.add(actor, AnimationPlayer, { clip });
  world.add(item, AnimationPlayer, { clip });
  app.step();
  play(app, actor, next, { fade: 4 / 60 });
  app.stepN(3);
  playOneShot(app, item, next, { fadeIn: 4 / 60 });
  app.step();
  const samples = (entity: typeof actor) =>
    [0, 0.5, 1].map((alpha) => modelPoseOf(app, entity, alpha)!.byId.get("root")!.local.x);
  expect(samples(actor)).toEqual([7, 7.5, 8]);
  expect(samples(item)).toEqual([4, 4.5, 5]);
  app.step();
  expect(samples(actor)).toEqual([8, 8, 8]);
});

test("past root motion has no bearing on cancellation in game update", () => {
  let cancel = false;
  const { app, world, anim } = setup({}, () => {
    if (cancel) for (const actor of actors) stopOneShot(app, actor);
  });
  const actors = [world.spawn(), world.spawn()];
  const base = anim.defineClip("base", constantClip(4));
  const stride = anim.defineClip(
    "stride",
    compileClip(
      { model: { ...binding, rootMotion: { node: "root", x: true } } },
      "stride",
      schema,
      models,
    ),
  );
  const shot = anim.defineClip(
    "swing",
    compileClip(
      { model: binding, events: { hit: { event: "Hit", keys: { 0.5: { damage: 7 } } } } },
      "swing",
      schema,
      models,
    ),
  );
  for (const actor of actors) world.add(actor, AnimationPlayer, { clip: base });
  playOneShot(app, actors[0]!, stride, { speed: 60 });
  app.stepN(7);
  expect(world.get(actors[0]!, RootMotion3D).x).toBe(0);
  for (const actor of actors) playOneShot(app, actor, shot, { speed: 30 });
  app.step();
  cancel = true;
  expect(record(app, 1)).toEqual([]);
});

test("machine replacement checks active shots and migrates both Worlds by state name", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8, stepRate: 60 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin()),
  );
  const anim = app.get(Animations);
  const data = constantClip(4);
  const clip = anim.defineClip("b", data);
  anim.defineClip("a", constantClip(8));
  anim.defineClip("other", { ...data, model: { ...data.model!, source: "other.glb" } });
  const handle = anim.defineMachine(
    "hero",
    machine({ start: "b", states: { a: { clip: "a" }, b: { clip: "b" } } }),
  );
  const actor = app.world.spawn();
  const portrait = app.presentation.spawn();
  app.world.add(actor, AnimationStateMachine, { machine: handle });
  app.presentation.add(portrait, AnimationStateMachine, { machine: handle });
  playOneShot(app, actor, clip);
  app.step();
  app.frame(0);
  app.frame(0.1);
  const snapshot = () => [app.world.stateHash(), app.presentation.stateHash(), anim.revision];
  const before = snapshot();
  expect(() =>
    anim.replaceMachine("hero", machine({ start: "b", states: { b: { clip: "other" } } })),
  ).toThrow(/incompatible model layers/);
  expect(snapshot()).toEqual(before);
  anim.replaceMachine("hero", machine({ start: "b", states: { b: { clip: "b" } } }));
  app.step();
  app.frame(0.1);
  expect(modelSocketOf(app, actor, "tip").m03).toBe(6);
  expect(modelSocketOf(presentationAnimation(app), portrait, "tip").m03).toBe(6);
});

test("binding rejects an actor with the same ID in a different World before writing the item", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(animationPlugin()),
  );
  const { world, presentation } = app;
  const actor = world.spawn();
  const portrait = presentation.spawn();
  expect(actor).toBe(portrait);
  const item = world.spawn();
  addTransform3D(world, actor, { x: 1 });
  addTransform3D(world, item);
  addTransform3D(presentation, portrait, { x: 100 });
  const clip = app.get(Animations).defineClip("b", constantClip(4));
  world.add(actor, AnimationPlayer, { clip });
  presentation.add(portrait, AnimationPlayer, { clip });
  app.step();
  app.frame(0);
  expect(() =>
    bindModelSocket(app, item, { world: presentation, entity: portrait }, "tip"),
  ).toThrow(/another World/);
  expect(world.has(item, SocketAttachment3D)).toBe(false);
  bindModelSocket(app, item, { world, entity: actor }, "tip");
  expect(modelAttachmentOf(app, item)?.m03).toBe(7);
});

function chainTake(depth: number, size: number, mode: "still" | "turn" | "staggered") {
  const nodes = Array.from({ length: depth }, (_, index) => ({
    ...rest,
    index,
    id: String(index),
    parent: index - 1,
  }));
  const channels = nodes.map(({ index }) => {
    const times = Array.from({ length: size }, (_, key) =>
      mode === "turn" ? key / (size - 1) : (key * depth + index) / (size * depth),
    );
    const values = times.flatMap((_, k) =>
      k % 2 ? (mode === "still" ? [0, 0, 0, -1] : [0, 1, 0, 0]) : [0, 0, 0, 1],
    );
    return {
      node: index,
      path: "rotation" as const,
      interpolation: "LINEAR" as const,
      times,
      values,
    };
  });
  const asset = {
    defaultScene: "Chain",
    scenes: [{ name: "Chain", nodes }],
    clips: [{ name: "Run", duration: 1, channels }],
  };
  return compileClip(
    { model: { ...binding, rootMotion: { node: String(depth - 1), yaw: true } }, loop: "loop" },
    "chain.clip.json",
    schema,
    new Map([[source, asset]]),
  );
}

test("yaw handles staggered static keys and synchronous turns, and rejects excess chain work", () => {
  const { app, anim, world } = setup();
  const still = chainTake(32, 32, "still");
  const hold = anim.defineClip("still", still);
  const spin = anim.defineClip("spin", JSON.parse(JSON.stringify(chainTake(8, 2, "turn"))));
  const actor = world.spawn();
  world.add(actor, AnimationPlayer, { clip: hold, speed: 60 });
  app.stepN(2);
  expect(world.get(actor, RootMotion3D).yaw).toBe(0);
  play(app, actor, spin);
  app.stepN(2);
  expect(world.get(actor, RootMotion3D).yaw).toBeCloseTo(8 * Math.PI, 8);
  world.set(actor, AnimationPlayer, { speed: -60 });
  app.step();
  expect(world.get(actor, RootMotion3D).yaw).toBeCloseTo(-8 * Math.PI, 8);
  expect(() => chainTake(64, 64, "staggered")).toThrow(/chain.clip.json.*rootMotion.*yaw sampling/);
});

test("resuming the same clip keeps its capture, clears the queue and survives a rollback", () => {
  const { app, world, anim } = setup();
  const a = anim.defineClip("a", constantClip(4));
  const b = anim.defineClip("b", constantClip(8));
  const actor = world.spawn();
  world.add(actor, AnimationPlayer, { clip: a });
  app.step();
  const options = { capture: true, fade: 4 / 60 };
  play(app, actor, b, options);
  app.step();
  const x = () => modelPoseOf(app, actor)!.byId.get("root")!.local.x;
  expect(x()).toBe(5);
  world.set(actor, AnimationPlayer, { playing: false });
  queueClip(app, actor, a);
  play(app, actor, b, options);
  expect(x()).toBe(5);
  expect(world.get(actor, AnimationPlayer).playing).toBe(true);
  expect(world.get(actor, AnimationPlayer).queue[0]).toBe(0);
  const saved = world.snapshot();
  expect(() => play(app, actor, a, { capture: true, fade: -1 })).toThrow(/fade/);
  app.step();
  expect(x()).toBe(6);
  world.restore(saved);
  expect(x()).toBe(5);
  app.step();
  expect(x()).toBe(6);
});

test("a lone shot keeps its last display interval until the next step", () => {
  const { app, world, anim } = setup();
  const shot = anim.defineClip("shot", constantClip(4));
  const actor = world.spawn();
  const samples = () =>
    [0, 0.5, 1].map((alpha) => modelPoseOf(app, actor, alpha)?.byId.get("root")?.local.x);
  playOneShot(app, actor, shot, { fadeIn: 2 / 60, fadeOut: 2 / 60 });
  app.step();
  expect(samples()).toEqual([0, 1, 2]);
  app.step();
  stopOneShot(app, actor);
  app.step();
  expect(samples()).toEqual([4, 3, 2]);
  const saved = world.snapshot();
  const finish = () => {
    app.step();
    expect(samples()).toEqual([2, 1, 0]);
    world.restore(world.snapshot());
    expect(samples()).toEqual([0, 0, 0]);
    app.step();
    expect(modelPoseOf(app, actor)).toBeUndefined();
  };
  finish();
  world.restore(saved);
  finish();
});

test("reordered siblings preserve captured local transforms and morph weights across library changes", () => {
  const { app, world, anim } = setup();
  const generation = (swap: boolean) => {
    const hand = swap ? 4 : 3;
    const accessory = swap ? 3 : 4;
    const nodes = model.scenes[0]!.nodes.slice(0, 3);
    const finger = { ...model.scenes[0]!.nodes[3]!, index: hand };
    const prop = {
      ...rest,
      id: "prop",
      parent: 0,
      index: accessory,
      translation: [7, 1, 0],
      weights: [0.2, 0.6],
    };
    nodes.push(...(swap ? [prop, finger] : [finger, prop]));
    const scene = {
      name: "Hero",
      nodes,
      sockets: [{ ...model.scenes[0]!.sockets![0]!, node: hand }],
    };
    const take = model.clips[0]!;
    const channels = [take.channels[0]!, { ...take.channels[1]!, node: hand }];
    return compileClip(
      { model: binding, loop: "loop" },
      "move",
      schema,
      new Map([[source, { ...model, scenes: [scene], clips: [{ ...take, channels }] }]]),
    );
  };
  const before = generation(false);
  const after = generation(true);
  const clip = anim.defineClip("move", before);
  const actor = world.spawn();
  world.add(actor, AnimationPlayer, { clip });
  app.step();
  seek(app, actor, 0.5, { sampleNow: true });
  play(app, actor, clip, { restart: true, capture: true, fade: 4 / 60 });
  app.step();
  const moving = world.snapshot();
  stopAnimation(app, actor);
  app.stepN(8);
  const held = world.snapshot();
  const verify = () => {
    const pose = modelPoseOf(app, actor)!;
    expect(pose.byId.get("hand")!.weights).toEqual([0.75]);
    expect(pose.byId.get("prop")!.weights).toEqual([0.2, 0.6]);
    expect(pose.byId.get("prop")!.local.x).toBe(7);
    expect(modelSocketOf(app, actor, "tip").m03).toBeCloseTo(3.5);
  };
  verify();
  const next = after.model!;
  for (const change of [{ parent: 2 }, { translation: [7, 2, 0] }, { weights: [0.2] }]) {
    const nodes = next.scene.nodes.map((n) => (n.id === "prop" ? { ...n, ...change } : n));
    const incompatible = { ...after, model: { ...next, scene: { ...next.scene, nodes } } };
    expect(() => anim.replaceClip("move", incompatible)).toThrow(/another rig/);
  }
  expect(anim.revision).toBe(0);
  verify();
  anim.replaceClip("move", after);
  verify();
  world.restore(moving);
  verify();
  app.step();
  expect(modelPoseOf(app, actor)!.byId.get("hand")!.weights).toEqual([0.5]);
  world.restore(held);
  verify();
  anim.replaceClip("move", before);
  verify();
  play(app, actor, clip, { capture: true, fade: 4 / 60 });
  world.restore(world.snapshot());
  verify();
  app.step();
  expect(modelPoseOf(app, actor)!.byId.get("hand")!.weights).toEqual([0.5625]);
});

test("reversing at a clamped endpoint delivers the first stride before physics", () => {
  const consumed: number[][] = [];
  const { app, world, anim } = setup({}, () =>
    consumed.push(actors.map((e) => world.get(e, RootMotion3D).x)),
  );
  const actors = [world.spawn(), world.spawn()];
  const stride = anim.defineClip(
    "stride",
    compileClip(
      { model: { ...binding, rootMotion: { node: "root", x: true } } },
      "stride",
      schema,
      models,
    ),
  );
  const handle = anim.defineMachine(
    "gait",
    machine({ start: "move", states: { move: { clip: "stride" } } }),
  );
  world.add(actors[0]!, AnimationStateMachine, { machine: handle, speed: 30 });
  world.add(actors[1]!, AnimationPlayer, { clip: stride, speed: 30 });
  app.stepN(4);
  expect(consumed).toEqual([
    [0, 0],
    [2, 2],
    [2, 2],
    [0, 0],
  ]);
  const held = world.snapshot();
  const retrace = () => {
    world.set(actors[0]!, AnimationStateMachine, { speed: -30 });
    world.set(actors[1]!, AnimationPlayer, { speed: -30 });
    for (let i = 0; i < 2; i++) {
      app.step();
      expect(consumed.at(-1)).toEqual([-2, -2]);
      expect(actors.map((e) => world.get(e, RootMotion3D).x)).toEqual(consumed.at(-1)!);
    }
    return world.stateHash();
  };
  const hash = retrace();
  world.restore(held);
  expect(retrace()).toBe(hash);
});

test("a blend switched in game update gives every extracted step a consumer and respects shot cancellation", () => {
  let change = false;
  const consumed: number[] = [];
  const { app, world, anim } = setup({}, () => {
    if (change) {
      machineParameters(app, handle).set(actor, "speed", 1);
      stopOneShot(app, actor);
    }
    consumed.push(world.get(actor, RootMotion3D).x);
  });
  const actor = world.spawn();
  anim.defineClip("still", constantClip(0));
  anim.defineClip(
    "stride",
    compileClip(
      { model: { ...binding, rootMotion: { node: "root", x: true } }, loop: "loop" },
      "stride",
      schema,
      models,
    ),
  );
  const shot = anim.defineClip(
    "swing",
    compileClip(
      { model: binding, events: { hit: { event: "Hit", keys: { 0.5: { damage: 7 } } } } },
      "swing",
      schema,
      models,
    ),
  );
  const handle = anim.defineMachine(
    "gait",
    machine({
      start: "move",
      parameters: { speed: 0 },
      states: {
        move: {
          blend: {
            x: "speed",
            points: { low: { x: 0, clip: "still" }, high: { x: 1, clip: "stride" } },
          },
        },
      },
    }),
  );
  world.add(actor, AnimationStateMachine, { machine: handle });
  app.step();
  playOneShot(app, actor, shot, { speed: 30 });
  app.step();
  const saved = world.snapshot();
  const move = () => {
    change = true;
    expect(record(app, 1)).toEqual([]);
    expect(world.get(actor, RootMotion3D).x).toBe(consumed.at(-1)!);
    change = false;
    app.step();
    expect(consumed.at(-1)).toBeCloseTo(4 / 60, 6);
    expect(world.get(actor, RootMotion3D).x).toBe(consumed.at(-1)!);
    return world.stateHash();
  };
  const result = move();
  world.restore(saved);
  expect(move()).toBe(result);
});

test("a scaled turning stride uses pre-turn heading across loops and shares committed gait across views", async () => {
  const take = model.clips[0]!;
  const turning = {
    ...take,
    channels: [
      ...take.channels,
      {
        node: 2,
        path: "rotation" as const,
        interpolation: "LINEAR" as const,
        times: [0, 1],
        values: [0, 0, 0, 1, 0, Math.SQRT1_2, 0, Math.SQRT1_2],
      },
    ],
  };
  const clip = compileClip(
    {
      model: { ...binding, rootMotion: { node: "root", x: true, z: true, yaw: true } },
      loop: "loop",
      events: { stride: { event: "Hit", keys: { 0: { damage: 0 }, 0.5: { damage: 1 } } } },
    },
    "turn",
    schema,
    new Map([[source, { ...model, clips: [turning] }]]),
  );
  const run = (mode: "headless" | "hidden" | "two views") => {
    const feedback: number[][] = [];
    const bindingPlugin = characterAnimationPlugin((app, _actor, motion) => {
      expect(motion.step).toBe(app.world.tick);
      feedback.push([motion.step, motion.gait]);
    });
    const physicsPlugin = physics3dPlugin({
      motors: true,
      backend: rapierPhysics3d(),
      settings: {
        gravityY: 0,
        substeps: mode === "headless" ? 1 : 4,
      },
    });
    const builder = createApp({
      maxEntities: 16,
      presentationEntities: 8,
      stepRate: 60,
      deterministic: true,
      rollback: true,
    })
      .use(transformPlugin)
      .use(assetsPlugin)
      .component(Model3D)
      .use(animationPlugin({ events: [Hit] }));
    const configured =
      mode === "headless"
        ? builder.use(physicsPlugin).use(bindingPlugin)
        : builder.use(bindingPlugin).use(physicsPlugin);
    return runTest(
      Effect.map(buildApp(configured), (app) => {
        const { world } = app;
        const physics = app.get(Physics3D);
        const body = world.spawn();
        addTransform3D(world, body, { y: 0.81 });
        world.add(body, RigidBody3D, { type: "kinematic" });
        world.add(body, Collider3D, { shape: "capsule", radius: 0.3, halfHeight: 0.5 });
        world.add(body, CharacterController3D);
        world.add(body, CharacterMotor3D, { heading: Math.PI / 2 });
        const lift = world.spawn();
        addTransform3D(world, lift, { y: -0.2 });
        world.add(lift, RigidBody3D, { type: "kinematic" });
        world.add(lift, Collider3D, { shape: "box", hx: 3, hy: 0.2, hz: 3 });
        const handle = app.get(Animations).defineClip("turn", clip);
        const spawnActor = () => {
          const actor = world.spawn();
          world.relate(actor, ChildOf, body);
          addTransform3D(world, actor, { scaleX: 0.1, scaleY: 0.1, scaleZ: 0.1 });
          world.add(actor, Model3D, { visible: mode !== "hidden" });
          world.add(actor, AnimationPlayer, { clip: handle, speed: 45 });
          world.add(actor, CharacterRoot);
          return actor;
        };
        const actor = spawnActor();
        const cues: number[] = [];
        app.onStepEvent(Hit, (event) => cues.push(event.damage));
        const steps = Array.from({ length: 4 }, (_, index) => {
          if (index) physics.target(lift, { x: index * 0.05, y: -0.2, z: 0 });
          app.step();
          const result = world.get(body, CharacterMotor3D);
          expect(result.support).toBe(lift);
          expect(world.get(body, Transform3D).qy).toBe(0);
          expect(result.heading).toBeCloseTo(Math.PI / 2 + (index * 3 * Math.PI) / 8, 5);
          if (index === 1) {
            expect(result.rootX).toBeCloseTo(0, 6);
            expect(result.rootZ).toBeCloseTo(-0.3, 6);
            expect(result.gait).toBeCloseTo(18, 4);
          }
          if (mode === "two views") {
            for (const alpha of [0.25, 0.75]) {
              expect(sampleModelPose3D(world, actor, alpha)).toBeDefined();
              expect(sampleDrawable3D(world, actor, alpha)).not.toBeNull();
            }
          }
          return {
            step: result.step,
            gait: result.gait,
            support: result.support,
            tip: modelSocketOf(app, actor, "tip"),
          };
        });
        expect(cues).toEqual([0, 1, 0, 1, 0]);
        expect(feedback).toEqual(steps.slice(0, -1).map(({ step, gait }) => [step, gait]));
        const sample = physics.character(body);
        const checkpoint = world.snapshot();
        if (mode === "headless") {
          const second = spawnActor();
          expect(() => app.step()).toThrow(
            new RegExp("CharacterRoot " + second + ".*already driven"),
          );
        } else if (mode === "hidden") {
          world.set(actor, Transform3D, { scaleY: 0 });
          expect(() => app.step()).toThrow(/CharacterRoot .*positive uniform/);
        } else {
          const ui = app.presentation.spawn();
          expect(() => app.presentation.add(ui, CharacterRoot)).toThrow(
            /CharacterRoot .*presentation actor/,
          );
        }
        if (mode !== "two views") {
          expect(world.restoreStatus).toBe("faulted");
          world.restore(checkpoint);
        }
        expect(physics.character(body)).toEqual(sample);
        return { steps, cues, feedback };
      }),
      headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
    );
  };
  const expected = await run("headless");
  expect(await run("hidden")).toEqual(expected);
  expect(await run("two views")).toEqual(expected);
});
