import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { defineRuntimeResource, SnapshotRing, type EntityId } from "@takten/ecs";
import { sampleDrawable3D, sampleModelPose3D } from "@takten/graphics3d";
import { assetsPlugin } from "@takten/assets";
import { addTransform3D, Transform3D, transform3D, transformPlugin } from "@takten/transform";
import { compileClip } from "./documents";
import { schema } from "./testing";
import {
  bindModelSocket,
  contactPlane,
  contactWeight,
  ModelPose,
  stopAnimation,
  type ModelContact3D,
  type ModelSceneData,
  animationPlugin,
  AnimationFinished,
  AnimationPlayer,
  AnimationStateMachine,
  Animations,
  animationLayers,
  currentState,
  defineMachine,
  enterState,
  machineParameters,
  modelPoseOf,
  modelSocketOf,
  presentationAnimation,
  setPresentationContacts,
  play,
  playOneShot,
  stopOneShot,
  travel,
  RootMotion3D,
  seek,
  type ModelContacts,
} from "./index";

const rest = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const rig: ModelSceneData = {
  name: "Actor",
  nodes: [
    { ...rest, id: "root", parent: -1, index: 0 },
    { ...rest, id: "hip", parent: 0, index: 1, translation: [0, 1.6, 0] },
    { ...rest, id: "knee", parent: 1, index: 2, translation: [0, -0.8, -0.6] },
    { ...rest, id: "ankle", parent: 2, index: 3, translation: [0, -0.8, 0.6] },
    { ...rest, id: "sole", parent: 3, index: 4, translation: [0, -0.1, -0.2] },
    { ...rest, id: "shoe", parent: 0, index: 5, translation: [0, -0.1, -0.2] },
    { ...rest, id: "prop", parent: 0, index: 6, translation: [0.25, 0.4, -0.6] },
  ],
  sockets: [{ ...rest, id: "tip", node: 4 }],
};
const up = { x: 0, y: 1, z: 0 };
const origin = { x: 0, y: 0, z: 0 };
const chain = { id: "left", joint: "ankle", start: "hip", middle: "knee", marker: "sole" };
const plant = {
  ...chain,
  kind: "plant",
  plane: { point: origin, normal: up },
  followers: [{ joint: "shoe", driver: "sole" }],
} as const;
const length = (x: number, y: number, z: number) => Math.sqrt(x * x + y * y + z * z);

test("a longer stride locks to a moving slope and releases back to the authored pose", () => {
  const pose = new ModelPose("boot.glb", rig);
  const forward = { x: 0, y: 0, z: -1 };
  const stride = { direction: forward, scale: 1.5 };
  pose.preview([], [], [{ ...plant, stride }]);
  const tip = pose.sockets.get("tip")!;
  expect(tip.m23).toBeCloseTo(-0.3, 7);
  expect(tip.m13).toBeCloseTo(0, 7);
  const normal = { x: 0.6, y: 0.8, z: 0 };
  for (const x of [0.2, -0.1, 0.2]) {
    const point = { x, y: 0.25, z: -0.5 };
    pose.preview([], [], [{ ...plant, plane: { point, normal }, lock: point, stride }]);
    const [contact] = pose.contacts;
    expect(contact!.residual).toBeLessThan(1e-6);
    expect(tip.m03).toBeCloseTo(x, 7);
    expect(tip.m23).toBeCloseTo(-0.5, 7);
    expect(tip.m13).toBeCloseTo(0.25, 7);
    expect(tip.m01).toBeCloseTo(0.6, 7);
    expect(tip.m11).toBeCloseTo(0.8, 7);
    const shoe = pose.byId.get("shoe")!.global;
    expect(shoe.m13).toBeCloseTo(tip.m13, 7);
    expect(shoe.m23).toBeCloseTo(tip.m23, 7);
    expect(shoe.m01).toBeCloseTo(tip.m01, 7);
  }
  pose.preview([], [], [{ ...plant, weight: 0 }]);
  expect(tip.m13).toBeCloseTo(-0.1, 7);
  expect(tip.m23).toBeCloseTo(-0.2, 7);
  expect(tip.m11).toBeCloseTo(1, 7);
});

test("a shoe follows the knee through float32 hip scale noise and keeps its own scale", () => {
  const shoeScale = [0.75, 1.25, 1.5];
  const pose = new ModelPose("boot.glb", {
    ...rig,
    nodes: rig.nodes.map((node) => {
      if (node.id === "hip") return { ...node, scale: [1, Math.fround(1 - 6e-8), 1] };
      if (node.id === "shoe") return { ...node, scale: shoeScale };
      return node;
    }),
  });
  pose.preview([]);
  const knee = pose.byId.get("knee")!.global;
  const { global: shoe, local } = pose.byId.get("shoe")!;
  const distance = () => length(shoe.m03 - knee.m03, shoe.m13 - knee.m13, shoe.m23 - knee.m23);
  const before = distance();
  pose.preview(
    [],
    [],
    [
      {
        ...plant,
        plane: { point: origin, normal: { x: 0.6, y: 0.8, z: 0 } },
        followers: [{ joint: "shoe", driver: "knee" }],
      },
    ],
  );
  expect(pose.contacts[0]!.residual).toBeLessThan(1e-7);
  expect([local.scaleX, local.scaleY, local.scaleZ]).toEqual(shoeScale);
  expect(distance()).toBeCloseTo(before, 10);
  expect(shoe.m21 / local.scaleY).toBeCloseTo(knee.m21, 6);
});

test("a follower rejects a turn that requires shear under a nonuniform parent", () => {
  const pose = new ModelPose("boot.glb", {
    ...rig,
    nodes: [
      ...rig.nodes.map((node) => (node.id === "shoe" ? { ...node, scale: [2, 1, 1] } : node)),
      { ...rest, id: "trim", parent: 5, index: 7 },
    ],
  });
  const turn: ModelContact3D = {
    id: "turn",
    kind: "warp",
    joint: "ankle",
    rotation: { qx: 0, qy: 0.5, qz: 0, qw: Math.sqrt(0.75) },
    followers: [{ joint: "trim", driver: "ankle" }],
  };
  expect(() => pose.preview([], [], [turn])).toThrow(/shoe.*uniform/);
});

test("a pin tracks a retargeted prop, preserves roll and reports an unreachable target", () => {
  const pose = new ModelPose("boot.glb", rig);
  const hold: ModelContact3D = { ...chain, kind: "pin", target: { joint: "prop" } };
  const tip = pose.sockets.get("tip")!;
  const weight = (t: number) => contactWeight(t, 0, 2, 5, 7);
  expect([0, 1, 2, 5, 6, 7].map(weight)).toEqual([0, 0.5, 1, 1, 0.5, 0]);
  for (const x of [0.25, 0.36, 0.25]) {
    const target = { x, y: 0.4, z: -0.6 };
    pose.preview([], [], [{ id: "move", kind: "warp", joint: "prop", target }, hold]);
    expect(tip.m03).toBeCloseTo(x, 7);
    expect(tip.m13).toBeCloseTo(0.4, 7);
    expect(tip.m23).toBeCloseTo(-0.6, 7);
    expect(tip.m11).toBeCloseTo(1, 7);
  }
  pose.preview([], [], [{ ...hold, target: { x: 8, y: 0, z: 0 } }]);
  expect(pose.contacts[0]!.reachable).toBeFalse();
  expect(pose.contacts[0]!.residual).toBeGreaterThan(6);
  for (const id of ["knee", "ankle"]) {
    const { x, y, z } = pose.byId.get(id)!.local;
    expect(length(x, y, z)).toBeCloseTo(1, 8);
  }
});

test("clearance uses the least turn, reports blocked tools and remeasures the final pose", () => {
  const pose = new ModelPose("lever.glb", rig);
  const control: ModelContact3D = {
    id: "tool",
    kind: "clearance",
    joint: "ankle",
    marker: "sole",
    plane: { point: { ...origin, z: -0.1 }, normal: { x: 0, y: 0, z: 1 } },
    turn: { axis: up, limit: Math.PI / 2 },
  };
  pose.preview([], [], [control]);
  const tip = pose.sockets.get("tip")!;
  expect(tip.m23).toBeCloseTo(-0.1, 7);
  expect(tip.m00).toBeCloseTo(0.5, 7);
  expect(pose.contacts[0]!.penetration).toBeLessThan(1e-7);
  pose.preview([], [], [{ ...control, turn: { axis: up, limit: Math.PI / 6 } }]);
  expect(pose.contacts[0]!.penetration).toBeCloseTo(Math.sqrt(3) / 10 - 0.1, 7);
  expect(pose.contacts[0]!.reachable).toBeFalse();
  pose.preview(
    [],
    [],
    [control, { id: "offset", kind: "warp", joint: "root", target: { ...origin, z: -0.04 } }],
  );
  expect(pose.contacts[0]!.penetration).toBeCloseTo(0.04, 7);
  pose.preview([], [], [control]);
  expect(tip.m23).toBeCloseTo(-0.1, 7);
  pose.preview([]);
  expect(pose.contacts).toEqual([]);
  expect(affine3D.transformPoint({ ...origin }, tip, origin).z).toBeCloseTo(-0.2, 7);
});

function actors(
  contacts?: ModelContacts,
  preUpdate?: (app: App) => void,
  beforeStep?: (app: App) => void,
) {
  const builder = createApp({
    maxEntities: 10,
    presentationEntities: 10,
    rollback: true,
    stepRate: 60,
  })
    .use(transformPlugin)
    .use(transform3D())
    .use(assetsPlugin);
  if (beforeStep) builder.beforeStep("input.sample", () => beforeStep);
  builder.use(animationPlugin({ modelContacts: contacts }));
  if (preUpdate) builder.system("preUpdate", "readWeaponSocket", (app) => () => preUpdate(app));
  const app = buildTestApp(builder);
  const source = "boot.glb";
  const clip = "stride";
  const models = new Map([
    [
      source,
      {
        defaultScene: rig.name,
        scenes: [rig],
        clips: [
          {
            name: clip,
            duration: 1,
            channels: [
              {
                node: 0,
                path: "translation" as const,
                interpolation: "LINEAR" as const,
                times: [0, 1],
                values: [0, 0, 0, 0.3, 0, 0],
              },
            ],
          },
        ],
      },
    ],
  ]);
  const take = (name: string, extract: boolean) =>
    compileClip(
      {
        model: { source, clip, ...(extract && { rootMotion: { node: "root", x: true } }) },
        loop: "none",
      },
      name,
      schema,
      models,
    );
  const library = app.get(Animations);
  const run = library.defineClip("run", take("run", true));
  const holdData = take("hold", false);
  const hold = library.defineClip("hold", holdData);
  function spawn(x: number, clip = run, world = app.world) {
    const e = world.spawn();
    addTransform3D(world, e, { x });
    world.add(e, AnimationPlayer, { clip });
    return e;
  }
  return { app, spawn, run, hold, holdData };
}

function moveRoot(x: number): ModelContact3D {
  return { kind: "warp", id: "move", joint: "root", target: { delta: { ...origin, x } } };
}

test("a one-tick contact and its release give the same weapon hit after restore in either read order", () => {
  let lead: EntityId, follower: EntityId, weapon: EntityId;
  const { app, spawn } = actors(
    (world, entity) => {
      if (entity === lead) return world.tick === 2 ? [moveRoot(0.5)] : [];
      return [
        {
          kind: "warp",
          id: "match",
          joint: "root",
          target: { actor: { world, entity: lead }, joint: "prop" },
        },
      ];
    },
    (app) => {
      if (app.world.tick >= 2)
        app.world.set(weapon, Transform3D, { x: modelSocketOf(app, follower, "tip").m03 });
    },
  );
  const { world } = app;
  follower = spawn(0);
  lead = spawn(0);
  weapon = world.spawn();
  addTransform3D(world, weapon);
  const tip = (entity: EntityId) => modelSocketOf(app, entity, "tip").m03;
  const fire = () => {
    app.step();
    return { hit: world.getField(weapon, Transform3D, "x"), hash: world.stateHash() };
  };
  app.stepN(2);
  for (const offset of [0.5, 0]) {
    const checkpoint = world.snapshot();
    expect(tip(lead)).toBeCloseTo(offset, 8);
    expect(tip(follower)).toBeCloseTo(offset + 0.25, 8);
    const expected = fire();
    expect(expected.hit).toBeCloseTo(offset + 0.25, 8);
    world.restore(checkpoint);
    expect(fire()).toEqual(expected);
    world.restore(checkpoint);
    app.frame(0);
    expect(tip(follower)).toBeCloseTo(offset + 0.25, 8);
    expect(modelPoseOf(app, lead)!.contacts).toHaveLength(offset ? 1 : 0);
    expect(fire()).toEqual(expected);
  }
});

test.each(["solo", "paired"])(
  "a %s restart after AnimationFinished updates gameplay sockets and keeps the moving overlay",
  (mode) => {
    const follow: ModelContacts = (world, entity) =>
      entity === lead
        ? []
        : [
            {
              kind: "warp",
              id: "grip",
              joint: "root",
              target: { actor: { world, entity: lead }, joint: "prop" },
            },
          ];
    const { app, spawn, hold } = actors(mode === "paired" ? follow : undefined);
    const { world, schedule } = app;
    const follower = mode === "paired" ? spawn(0) : undefined;
    const lead = spawn(0, hold);
    const weapon = world.spawn();
    addTransform3D(world, weapon);
    const tip = (alpha?: number) => modelSocketOf(app, follower ?? lead, "tip", alpha).m03;
    schedule.addSystem("preUpdate", "fire", () => {
      if (world.tick === 2) world.set(weapon, Transform3D, { x: tip() });
    });
    schedule.addSystem("postUpdate", "restart", () => {
      world.events.peek(AnimationFinished, ({ entity }) => {
        if (entity === lead) play(app, lead, hold, { restart: true });
      });
    });
    world.set(lead, AnimationPlayer, { speed: 60 });
    app.step();
    playOneShot(app, lead, hold, { additive: true, speed: -15, fadeIn: 4 / 60 });
    app.step();
    const checkpoint = world.snapshot();
    const grip = mode === "paired" ? 0.25 : 0;
    expect(tip()).toBeCloseTo(grip + 0.075, 8);
    expect(tip(0.5)).toBeCloseTo(grip + 0.0375, 8);
    const fire = () => {
      app.step();
      return { hit: world.getField(weapon, Transform3D, "x"), hash: world.stateHash() };
    };
    const expected = fire();
    world.restore(checkpoint);
    expect(fire()).toEqual(expected);
  },
);

test("late state and one-shot edits use the committed clocks without repeating the last interval", () => {
  const { app, hold, spawn } = actors();
  const { world } = app;
  const actor = world.spawn();
  const machine = app
    .get(Animations)
    .defineMachine(
      "stride",
      defineMachine({ initial: "move", states: { move: { clip: "hold" } } }),
    );
  world.add(actor, AnimationStateMachine, { machine, speed: 30 });
  const item = spawn(0, hold);
  world.set(item, AnimationPlayer, { speed: 15 });
  playOneShot(app, item, hold, { additive: true, speed: 30 });
  app.schedule.addSystem("postUpdate", "retarget", () => {
    if (world.tick === 1) {
      enterState(app, actor, "move");
      playOneShot(app, item, hold, { additive: true, speed: -15 });
    } else if (world.tick === 2) stopOneShot(app, item);
  });
  app.step();
  for (const [fixed, half] of [
    [0.375, 0.3375],
    [0.15, 0.1125],
  ] as const) {
    app.step();
    const sockets = () => [
      modelSocketOf(app, actor, "tip").m03,
      modelSocketOf(app, item, "tip").m03,
    ];
    const before = sockets();
    expect(before[0]).toBe(0);
    expect(before[1]).toBeCloseTo(fixed, 8);
    expect(modelSocketOf(app, item, "tip", 0.5).m03).toBeCloseTo(half, 8);
    world.restore(world.snapshot());
    expect(sockets()).toEqual(before);
  }
});

test("a late gesture preserves the final display interval of a base fade", () => {
  const { app, spawn, hold, run } = actors();
  const actor = spawn(0, hold);
  play(app, actor, hold, { from: 0.5 });
  app.step();
  play(app, actor, run, { fade: 1 / 60 });
  app.schedule.addSystem("postUpdate", "gesture", () => {
    playOneShot(app, actor, hold, { additive: true });
  });
  app.step();
  expect(modelSocketOf(app, actor, "tip", 0).m03).toBeCloseTo(0.15, 8);
  expect(modelSocketOf(app, actor, "tip", 0.5).m03).toBeCloseTo(0.07625, 8);
  expect(modelSocketOf(app, actor, "tip").m03).toBe(0);
  app.world.set(actor, Transform3D, { y: 1 });
  app.schedule.addSystem("preUpdate", "readFade", () => {
    expect(modelSocketOf(app, actor, "tip", 0.5).m03).toBeCloseTo(0.07625, 8);
  });
  app.step();
});

test("a late parallel edit preserves the outgoing base clock through the last fade interval", () => {
  const { app } = actors();
  const { world } = app;
  const library = app.get(Animations);
  library.defineMachine(
    "carry",
    defineMachine({
      initial: "lift",
      params: { height: 0.5 },
      states: { lift: { clip: "hold", at: "height" } },
    }),
  );
  const machine = library.defineMachine(
    "walker",
    defineMachine({
      initial: "move",
      params: { hit: "trigger" },
      states: {
        move: { clip: "hold" },
        stand: { clip: "hold", transitions: [{ to: "move", when: ({ params }) => params.hit }] },
      },
      layers: [
        {
          id: "carry",
          machine: "carry",
          mode: "additive",
          reference: "rest",
          weight: 1,
          speed: 1,
          events: "none",
        },
      ],
    }),
  );
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine });
  const params = machineParameters(app, machine);
  const layers = animationLayers(app);
  app.step();
  seek(app, actor, 0.5, { sampleNow: true });
  enterState(app, actor, "stand", { fade: 4 / 60 });
  app.stepN(3);
  app.schedule.addSystem("postUpdate", "adjustCarry", () => {
    if (world.tick !== 4) return;
    params.trigger(actor, "hit");
    layers.setLayerWeight(actor, "carry", 0.5);
    layers.setLayerParameter(actor, "carry", "height", 0.75);
  });
  app.step();
  const tip = (alpha?: number) => modelSocketOf(app, actor, "tip", alpha).m03;
  const carry = 0.75 * 0.3 * 0.5;
  expect(tip(0)).toBeCloseTo(0.04875 + carry, 8);
  expect(tip(0.5)).toBeCloseTo(0.031875 + carry, 8);
  expect(tip(0.999)).toBeCloseTo(0.01503375 + carry, 8);
  expect(tip()).toBeCloseTo(0.015 + carry, 8);
  world.restore(world.snapshot());
  expect(tip()).toBeCloseTo(0.015 + carry, 8);
  app.step();
  expect(currentState(app, actor)).toBe("move");
});

test.each(["steady", "postUpdate", "play", "seek", "stop"])(
  "a preUpdate shot uses the committed socket with or without rendering and restore (%s)",
  (command) => {
    const { app, spawn, hold } = actors(command === "stop" ? () => [] : undefined);
    const { world, schedule } = app;
    const actor = spawn(0, hold);
    const weapon = world.spawn();
    addTransform3D(world, weapon);
    const rewind = () => play(app, actor, hold, { restart: true, from: 0.5 });
    schedule.addSystem("postUpdate", "restart", () => {
      if (command === "postUpdate" && world.tick === 1) rewind();
    });
    schedule.addSystem("preUpdate", "fire", () => {
      if (world.tick !== 2) return;
      playOneShot(app, actor, hold, { additive: true, speed: -1 });
      world.set(weapon, Transform3D, { x: modelSocketOf(app, actor, "tip").m03 });
    });
    const prepare = () => {
      app.step();
      if (command === "play") rewind();
      if (command === "seek") seek(app, actor, 0.5);
      if (command === "stop") stopAnimation(app, actor);
    };
    const fire = () => {
      app.step();
      return { hit: world.getField(weapon, Transform3D, "x"), hash: world.stateHash() };
    };
    app.step();
    const previous = world.snapshot();
    prepare();
    const checkpoint = world.snapshot();
    const expected = fire();
    expect(expected.hit).toBe(command === "steady" || command === "stop" ? 0.005 : 0.15);
    world.restore(checkpoint);
    expect(fire()).toEqual(expected);
    world.restore(previous);
    prepare();
    expect(sampleModelPose3D(world, actor, 0.5)?.nodes[0]!.local.x).toBe(
      command === "steady" ? 0.0025 : expected.hit,
    );
    expect(fire()).toEqual(expected);
  },
);

test.each([
  "currentState",
  "travel",
  "copied player",
  "patched player",
  "late patch",
  "paused patch",
  "replaceClip",
])("the first input hook sees the same socket as a restored game after %s", (command) => {
  let actor: EntityId;
  const { app, spawn, hold, holdData } = actors(undefined, undefined, ({ world }) => {
    if (world.tick !== 2) return;
    playOneShot(app, actor, hold, { additive: true, speed: -1 });
    world.set(weapon, Transform3D, { x: modelSocketOf(app, actor, "tip").m03 });
  });
  const { world } = app;
  const weapon = world.spawn();
  addTransform3D(world, weapon);
  const original = spawn(0, hold);
  actor = original;
  const alternate = spawn(0, hold);
  world.set(alternate, AnimationPlayer, { speed: 30 });
  if (command === "paused patch") {
    play(app, alternate, hold, { from: 0.5 });
    app.schedule.addSystem("preUpdate", "copyPausedClock", () => {
      if (world.tick === 1)
        world.set(actor, AnimationPlayer, {
          ...world.get(alternate, AnimationPlayer),
          playing: false,
        });
    });
  }
  if (command === "late patch")
    app.schedule.addSystem("postUpdate", "copyClock", () => {
      if (world.tick === 1)
        world.set(actor, AnimationPlayer, world.get(alternate, AnimationPlayer));
    });
  app.stepN(2);
  const library = app.get(Animations);
  if (command === "replaceClip") {
    library.replaceClip("hold", holdData);
  } else if (command === "patched player") {
    world.set(actor, AnimationPlayer, world.get(alternate, AnimationPlayer));
    playOneShot(app, actor, hold, { additive: true, speed: -1 });
  } else if (command === "copied player") {
    const player = world.get(original, AnimationPlayer);
    world.destroyImmediate(original);
    actor = world.spawn();
    world.add(actor, AnimationPlayer, player);
  } else if (command === "currentState" || command === "travel") {
    const machine = library.defineMachine(
      "aim",
      defineMachine({
        initial: "aim",
        params: { height: 0.25 },
        states: { aim: { clip: "hold", at: "height" } },
      }),
    );
    actor = world.spawn();
    world.add(actor, AnimationStateMachine, { machine });
    if (command === "currentState") currentState(app, actor);
    else travel(app, actor, "aim");
  }
  const checkpoint = world.snapshot();
  const fire = () => {
    app.step();
    return { hit: world.getField(weapon, Transform3D, "x"), hash: world.stateHash() };
  };
  const expected = fire();
  if (command === "patched player") expect(expected.hit).toBeCloseTo(0.45, 8);
  else if (command === "late patch" || command === "paused patch") expect(expected.hit).toBe(0.15);
  else
    expect(expected.hit).toBe(command === "currentState" || command === "travel" ? 0.075 : 0.005);
  world.restore(checkpoint);
  expect(fire()).toEqual(expected);
});

test.each(["support", "playback"])(
  "a follower sees the final %s edit before input replaces the support",
  (edit) => {
    let actor: EntityId, follower: EntityId, support: EntityId;
    const { app, spawn, hold } = actors(
      (world, entity) =>
        entity === actor
          ? [moveRoot(world.getField(support, Transform3D, "y"))]
          : [
              {
                kind: "warp",
                id: "grip",
                joint: "root",
                target: { actor: { world, entity: actor }, joint: "prop" },
              },
            ],
      (app) => {
        if (app.world.tick === 2)
          app.world.set(support, Transform3D, { x: modelSocketOf(app, follower, "tip").m03 });
      },
      ({ world }) => {
        if (world.tick === 2) world.set(support, Transform3D, { y: 2 });
      },
    );
    const { world } = app;
    support = world.spawn();
    addTransform3D(world, support);
    follower = spawn(0);
    actor = spawn(0, hold);
    app.stepN(2);
    if (edit === "playback") {
      play(app, actor, hold, { restart: true, from: 0.5 });
      expect(sampleModelPose3D(world, actor, 0.5)?.nodes[0]!.local.x).toBe(0.15);
    }
    world.set(support, Transform3D, { y: 1 });
    const checkpoint = world.snapshot();
    app.step();
    expect(world.getField(support, Transform3D, "x")).toBeCloseTo(
      edit === "playback" ? 1.4 : 1.255,
      8,
    );
    const hash = world.stateHash();
    world.restore(checkpoint);
    app.step();
    expect(world.stateHash()).toBe(hash);
  },
);

test("preUpdate playback requests keep the last committed socket until animation runs", () => {
  const { app, hold } = actors((world) =>
    world.getField(support, Transform3D, "y") ? [moveRoot(2)] : [],
  );
  const { world } = app;
  const actor = world.spawn();
  const support = world.spawn();
  addTransform3D(world, support);
  const machine = app.get(Animations).defineMachine(
    "react",
    defineMachine({
      initial: "move",
      params: { hit: "trigger", rate: 1 },
      states: {
        move: {
          clip: "hold",
          speed: "rate",
          transitions: [{ to: "react", when: ({ params }) => params.hit }],
        },
        react: { clip: "hold" },
      },
    }),
  );
  world.add(actor, AnimationStateMachine, { machine });
  const params = machineParameters(app, machine);
  app.stepN(2);
  const checkpoint = world.snapshot();
  const tip = () => modelSocketOf(app, actor, "tip").m03;
  app.schedule.addSystem("preUpdate", "react", () => {
    world.set(support, Transform3D, { y: 1 });
    params.trigger(actor, "hit");
    expect(tip()).toBe(0.005);
    params.set(actor, "rate", 2);
    playOneShot(app, actor, hold, { additive: true, speed: -1 });
    world.set(support, Transform3D, { x: tip() });
  });
  const fire = () => {
    app.step();
    expect(world.getField(support, Transform3D, "x")).toBe(0.005);
    expect(currentState(app, actor)).toBe("react");
    expect(tip()).toBeCloseTo(2.3, 8);
    return world.stateHash();
  };
  const expected = fire();
  world.restore(checkpoint);
  expect(fire()).toBe(expected);
});

test("a restored socket uses the rebuilt support before the next input replaces it", () => {
  let actor: EntityId, support: EntityId;
  const Floor = defineRuntimeResource("Floor", {
    onRestore(floor: { height: number }, world) {
      floor.height = world.getField(support, Transform3D, "y");
    },
  });
  const { app, spawn } = actors(
    (world) => {
      const { height } = world.getResource(Floor);
      return height ? [moveRoot(height)] : [];
    },
    (app) => {
      if (app.world.tick)
        app.world.set(support, Transform3D, { x: modelSocketOf(app, actor, "tip").m03 });
    },
    ({ world }) => {
      if (!world.tick) return;
      world.set(support, Transform3D, { y: 0 });
      world.getResource(Floor).height = 0;
    },
  );
  const { world } = app;
  actor = spawn(0);
  support = world.spawn();
  addTransform3D(world, support, { y: 0.5 });
  world.setResource(Floor, { height: 0.5 });
  app.step();
  const checkpoint = world.snapshot();
  const history = new SnapshotRing(world, 2, { storage: "pages" });
  history.capture(world);
  const fire = () => {
    app.step();
    return { hit: world.getField(support, Transform3D, "x"), hash: world.stateHash() };
  };
  const expected = fire();
  expect(expected.hit).toBe(0.5);
  world.restore(checkpoint);
  expect(modelSocketOf(app, actor, "tip").m03).toBe(expected.hit);
  expect(fire()).toEqual(expected);
  expect(history.restoreLatest(world)).toBe(true);
  expect(fire()).toEqual(expected);
});

test.each(["paused", "stopped"])(
  "a %s playhead uses the committed inputs even when a step writes new ones before its first read",
  (mode) => {
    let actor: EntityId, weapon: EntityId;
    const { app, spawn } = actors(
      (world) => (world.getField(weapon, Transform3D, "y") ? [moveRoot(world.tick)] : []),
      (app) => {
        const { world } = app;
        if (world.tick < 2) return;
        world.set(weapon, Transform3D, { y: world.tick === 2 ? 1 : 0 });
        world.set(weapon, Transform3D, { x: modelSocketOf(app, actor, "tip").m03 });
      },
    );
    const { world } = app;
    actor = spawn(0);
    weapon = world.spawn();
    addTransform3D(world, weapon);
    app.step();
    if (mode === "paused") world.set(actor, AnimationPlayer, { playing: false });
    else stopAnimation(app, actor);
    app.step();
    const checkpoint = world.snapshot();
    const fire = () => {
      app.step();
      return { hit: world.getField(weapon, Transform3D, "x"), hash: world.stateHash() };
    };
    const released = fire();
    const active = fire();
    expect([released.hit, active.hit]).toEqual([0, 3]);
    world.restore(checkpoint);
    expect([fire(), fire()]).toEqual([released, active]);
    world.restore(checkpoint);
    expect(modelPoseOf(app, actor)!.contacts).toHaveLength(0);
    expect(fire()).toEqual(released);
    expect(modelSocketOf(app, actor, "tip").m03).toBe(3);
    expect(fire()).toEqual(active);
  },
);

test("the follower uses its partner's same-frame grip in either spawn order, after restore and at fractional display time", () => {
  for (const first of [true, false]) {
    let lead: EntityId, follower: EntityId;
    const { app, spawn, hold } = actors((world, entity) =>
      entity === follower
        ? [
            {
              ...chain,
              kind: "pin",
              target: { actor: { world, entity: lead }, joint: "prop" },
            },
          ]
        : [],
    );
    const { world } = app;
    if (first) {
      lead = spawn(1.1, hold);
      follower = spawn(1);
    } else {
      follower = spawn(1);
      lead = spawn(1.1, hold);
    }
    app.stepN(4);
    const checkpoint = world.snapshot();
    const step = () => {
      world.set(lead, Transform3D, { x: 1.24 });
      app.step();
      const current = modelSocketOf(app, follower, "tip");
      const grip = (alpha: number) =>
        sampleDrawable3D(world, lead, alpha)!.m03 +
        modelPoseOf(app, lead, alpha)!.byId.get("prop")!.global.m03;
      expect(current.m03).toBeCloseTo(grip(1), 6);
      const half = modelSocketOf(app, follower, "tip", 0.5);
      expect(half.m03).toBeCloseTo(grip(0.5), 6);
      expect(half.m03).toBeLessThan(current.m03);
      expect(modelPoseOf(app, follower)!.contacts[0]!.residual).toBeLessThan(1e-6);
      expect(world.getField(follower, RootMotion3D, "x")).toBeCloseTo(0.3 / 60, 6);
      return [current, world.stateHash()];
    };
    const expected = step();
    world.restore(checkpoint);
    expect(step()).toEqual(expected);
    world.destroyImmediate(lead);
    spawn(1.24, hold);
    expect(() => app.step()).toThrow(/partner.*inactive/);
  }
});

test("scrubbed presentation controls apply once across captures and retire with the driver", () => {
  const { app, spawn, hold } = actors();
  const world = app.presentation,
    target = presentationAnimation(app);
  const id = spawn(0, hold, world);
  const contact: ModelContact3D = {
    id: "pack",
    kind: "warp",
    joint: "root",
    target: { delta: { x: 0.16, y: 0, z: 0 } },
    weight: 0.5,
  };
  const hash = app.world.stateHash();
  setPresentationContacts(target, id, [contact]);
  const sample = () => modelSocketOf(target, id, "tip").m03;
  app.frame(0);
  expect(sample()).toBeCloseTo(0.08, 6);
  seek(target, id, 0.5, { sampleNow: true });
  expect(sample()).toBeCloseTo(0.23, 6);
  play(target, id, hold, { restart: true, capture: true, fade: 1 });
  app.frame(0);
  expect(sample()).toBeCloseTo(0.23, 6);
  expect(app.world.stateHash()).toBe(hash);
  world.remove(id, AnimationPlayer);
  world.add(id, AnimationPlayer, { clip: hold });
  app.frame(0);
  expect(sample()).toBeCloseTo(0, 6);
  expect(modelPoseOf(target, id)!.contacts).toEqual([]);
  setPresentationContacts(target, id, [contact]);
  world.destroyImmediate(id);
  const other = spawn(0, hold, world);
  app.frame(0);
  expect(modelPoseOf(target, other)!.contacts).toEqual([]);
});

test("partner validation rejects cycles, mismatched Worlds and absent joints", () => {
  for (const mode of ["cycle", "world", "joint"]) {
    let a: EntityId, b: EntityId;
    const { app, spawn } = actors((world, e) =>
      e === a || mode === "cycle"
        ? [
            {
              ...chain,
              kind: "pin",
              target: {
                actor: {
                  world: mode === "world" ? app.presentation : world,
                  entity: e === a ? b : a,
                },
                joint: mode === "joint" ? "missing" : "prop",
              },
            },
          ]
        : [],
    );
    a = spawn(0);
    b = spawn(0.1);
    expect(() => app.step()).toThrow(
      mode === "cycle" ? /cyclic model/ : mode === "world" ? /another World/ : /missing/,
    );
  }
});

test("a wrist carries a separate tool joint through a bounded turn", () => {
  const pose = new ModelPose("lever.glb", rig);
  pose.preview(
    [],
    [],
    [
      {
        kind: "clearance",
        id: "shaft",
        joint: "ankle",
        marker: "sole",
        followers: [{ joint: "shoe", driver: "sole" }],
        plane: { point: { ...origin, z: -0.1 }, normal: { x: 0, y: 0, z: 1 } },
        turn: { axis: up, limit: Math.PI / 2 },
      },
    ],
  );
  const shoe = pose.byId.get("shoe")!.global;
  const tip = pose.sockets.get("tip")!;
  expect(shoe.m03).toBeCloseTo(tip.m03, 10);
  expect(shoe.m23).toBeCloseTo(tip.m23, 10);
  expect(shoe.m02).toBeCloseTo(tip.m02, 10);
});

test("a free prop can move after a pin and a missing support releases without inventing a surface", () => {
  const pose = new ModelPose("prop.glb", rig);
  pose.preview(
    [],
    [],
    [
      { ...chain, kind: "pin", target: { joint: "prop" } },
      { kind: "warp", id: "pull", joint: "prop", target: { delta: { ...origin, y: 0.1 } } },
    ],
  );
  expect(pose.contacts[0]!.residual).toBeCloseTo(0.1, 7);
  pose.preview([], [], [{ ...plant, plane: () => undefined }]);
  expect(pose.contacts[0]!.reachable).toBeFalse();
  expect(pose.contacts[0]!.penetration).toBe(0);
  expect(pose.sockets.get("tip")!.m13).toBeCloseTo(-0.1, 7);
  pose.preview([], [], [{ ...plant, plane: { point: { ...origin, y: -2 }, normal: up } }]);
  expect(pose.contacts[0]!.reachable).toBeFalse();
  expect(pose.contacts[0]!.residual).toBeCloseTo(1.5, 7);
});

test("parent scale is included when converting a support plane to model space", () => {
  const model = { ...affine3D.identity(), m00: 3, m11: 2, m13: 4 };
  const plane = contactPlane(model, { point: { x: 3, y: 6, z: 0 }, normal: { x: 2, y: 3, z: 0 } });
  expect(plane.point).toEqual({ x: 1, y: 1, z: 0 });
  expect(plane.normal.x).toBeCloseTo(Math.SQRT1_2, 7);
  expect(plane.normal.y).toBeCloseTo(Math.SQRT1_2, 7);
});

test("a stopped actor follows a socket-mounted partner and releases the old target on rewind", () => {
  const { app, spawn, hold } = actors();
  const target = presentationAnimation(app),
    world = app.presentation;
  const anchor = spawn(0.1, hold, world);
  const leader = spawn(0.1, hold, world);
  const follower = spawn(0, hold, world);
  app.frame(0);
  stopAnimation(target, follower);
  bindModelSocket(target, leader, { world, entity: anchor }, "tip");
  setPresentationContacts(target, follower, [
    {
      ...chain,
      kind: "pin",
      target: { actor: { world, entity: leader }, joint: "prop" },
    },
  ]);
  for (const x of [0.1, 0.2]) {
    world.set(anchor, Transform3D, { x });
    app.frame(0);
    const tip = modelSocketOf(target, follower, "tip");
    expect(tip.m03).toBeCloseTo(x + 0.1 + 0.25, 6);
    expect(tip.m13).toBeCloseTo(0.3, 6);
    expect(tip.m23).toBeCloseTo(-0.8, 6);
  }
  app.world.restore(app.world.snapshot());
  app.frame(0);
  expect(modelPoseOf(target, follower)!.contacts).toEqual([]);
  expect(modelSocketOf(target, follower, "tip").m03).toBeCloseTo(0, 6);
});

test("the toe retains its keyed roll as the leg receives weight on a step", () => {
  const pitched: ModelSceneData = {
    ...rig,
    nodes: rig.nodes.map((node) =>
      node.id === "ankle" ? { ...node, rotation: [0.5, 0, 0, Math.sqrt(0.75)] } : node,
    ),
  };
  const pose = new ModelPose("shoe.glb", pitched);
  pose.preview([]);
  const tip = pose.sockets.get("tip")!;
  const swing = tip.m13;
  const height = 0.32;
  const target = { ...plant, weight: 0.5, plane: { point: { ...origin, y: height }, normal: up } };
  pose.preview([], [], [target]);
  expect(tip.m13).toBeCloseTo((swing + height) / 2, 7);
  expect(tip.m11).toBeCloseTo(0.5, 7);
  expect(pose.contacts[0]!.residual).toBeCloseTo((height - swing) / 2, 7);
  pose.preview([], [], [{ ...target, weight: 1 }]);
  expect(tip.m13).toBeCloseTo(height, 7);
  expect(tip.m11).toBeCloseTo(0.5, 7);
});
