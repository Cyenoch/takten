import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";
import { sampleDrawable3D } from "@takten/graphics3d";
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
  AnimationPlayer,
  Animations,
  modelPoseOf,
  modelSocketOf,
  presentationAnimation,
  setPresentationContacts,
  play,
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

function actors(contacts?: ModelContacts) {
  const app = buildTestApp(
    createApp({ maxEntities: 10, presentationEntities: 10, rollback: true, stepRate: 60 })
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(animationPlugin({ modelContacts: contacts })),
  );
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
    app.get(Animations).defineClip(
      name,
      compileClip(
        {
          model: { source, clip, ...(extract && { rootMotion: { node: "root", x: true } }) },
          loop: "none",
        },
        name,
        schema,
        models,
      ),
    );
  const run = take("run", true),
    hold = take("hold", false);
  function spawn(x: number, clip = run, world = app.world) {
    const e = world.spawn();
    addTransform3D(world, e, { x });
    world.add(e, AnimationPlayer, { clip });
    return e;
  }
  return { app, spawn, run, hold };
}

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
