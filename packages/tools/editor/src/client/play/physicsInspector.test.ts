import { expect, test } from "bun:test";
import { AnimationPlayer, Animations, animationPlugin } from "@takten/animation";
import { animationDebug } from "@takten/animation/debug";
import { compileClip } from "@takten/animation/documents";
import { CharacterRoot, characterAnimationPlugin } from "@takten/animation/physics";
import { assetsPlugin } from "@takten/assets";
import { applyReproBoundary, verifyReproduction } from "@takten/build/reproduction";
import {
  buildReproduction,
  decodeTaktenReproRecording,
  parseTaktenRepro,
  serializeTaktenRepro,
  type TaktenRepro,
} from "@takten/report";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";
import { affine3D } from "@takten/math";
import {
  CharacterController3D,
  CharacterMotor3D,
  driveMotor3D,
  RigidBody3D,
  Collider3D,
  Physics3D,
  PhysicsTransition3D,
  physics3dPlugin,
  Velocity3D,
} from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { screenRay3D, view3D } from "@takten/render";
import { defineRecordedCommand, packState } from "@takten/replay";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  fieldWriteError,
  parseDocument,
  provideScenes,
  resolveDocument,
  scenesPlugin,
} from "@takten/scene";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { authoring } from "@takten/transform/authoring";
import { Effect } from "effect";
import { Scene, Object3D, LineSegments, PerspectiveCamera, OrthographicCamera, Color } from "three";

import { fieldLines } from "../fieldLines";
import { Store } from "../store";
import { bindPhysics, colliderPose, jointAnchor, physicsHandle } from "../viewport/physicsGesture";
import type { PixiRender } from "@takten/render-pixi";
import { ink } from "../viewport/physicsShapes";
import { RunEdits, type PlayEdit } from "./edits";
import { liveDocument } from "./live";
import { PhysicsInspector } from "./physicsInspector";
import { defaultRunEnvState } from "./liveDevGuard";
import { buildTaktenRepro } from "./reproExport";
import { Timeline } from "./timeline";

const platform = headlessPlatform({ readFile: (path) => Bun.file(path).bytes() });
const push = defineRecordedCommand("push");
const file = "test.scene";
const registry = new ComponentRegistry({ names: { physics3d: ["default"] } }).use(
  authoring,
  physics3dAuthoring(),
);
const entities = {
  ground: {
    Transform3D: { y: -0.5 },
    RigidBody3D: { type: "fixed" },
    Collider3D: { hx: 4, hz: 4 },
  },
  box: { Transform3D: { y: 1 }, RigidBody3D: { type: "dynamic" }, Collider3D: {}, Velocity3D: {} },
  player: {
    Transform3D: { y: 2, z: -3 },
    RigidBody3D: { type: "kinematic" },
    Collider3D: { shape: "capsule", radius: 0.25, halfHeight: 0.4 },
    CharacterController3D: {},
  },
  parent: {
    Transform3D: { x: 10, qz: Math.SQRT1_2, qw: Math.SQRT1_2 },
    RigidBody3D: { type: "fixed" },
  },
  sensor: { parent: "parent", Collider3D: { sensor: true, x: 2, hx: 0.75 } },
  link: {
    Joint3D: { type: "spherical", ax: 2 },
    JointBodyA3D: { target: "parent" },
    JointBodyB3D: { target: "ground" },
  },
};
const documents = new Map([[file, parseDocument(JSON.stringify({ entities }), file, registry)]]);
const initial = resolveDocument(documents, registry, file);

function setup(app: App, timeline: Timeline) {
  provideScenes(app, [buildScene(file, { documents, registry })], {
    resolveAsset: () => 0,
    names: registry.nameLists,
  });
  const { world } = app;
  const instance = enterScene(world, file);
  const names = new Map([...instance.entities].map(([name, id]) => [id, name]));
  world.flush();
  timeline.begin(app, { registry });
  const history = new Store({ list: [] as readonly PlayEdit[] });
  let lock: string | null = null;
  const edits = new RunEdits({
    world,
    registry,
    timeline,
    edits: history,
    resolveAsset: () => 0,
    initialDocument: () => initial,
    live: () => liveDocument(app, registry, names, initial),
    isPaused: () => true,
    changed: () => {},
    readOnlyReason: () => lock,
  });
  edits.setScope("step-override");
  const ends: number[] = [];
  app.onStepEvent(PhysicsTransition3D, (ev) => {
    if (ev.kind === "contactEnd") ends.push(app.stepIndex);
  });
  return {
    app,
    world,
    timeline,
    edits,
    history,
    ends,
    physics: app.get(Physics3D),
    lock: () => {
      lock = "read-only room";
    },
    id: (key: keyof typeof entities) => instance.entities.get(key)!,
    advance: (steps: number) => {
      for (let i = 0; i < steps; i++) expect(timeline.next()).toBeNull();
    },
  };
}

function scenario(check: (s: ReturnType<typeof setup>, applied: EntityId[]) => void) {
  const applied: EntityId[] = [];
  const timeline = new Timeline({ inputs: [push.resource], contentHash: "test", codeHash: "test" });
  const builder = createApp({ maxEntities: 32, rollback: true, deterministic: true })
    .use(transformPlugin)
    .use(scenesPlugin)
    .use(physics3dPlugin({ backend: rapierPhysics3d() }))
    .use(push.plugin)
    .beforeStep("input.sample", () => () => {})
    .system("update", "push", (app) => () => {
      const target = push.read(app.world) as EntityId;
      if (target && app.world.isAlive(target)) {
        applied.push(target);
        app.get(Physics3D).impulse(target, { x: 2, y: 1, z: 0 });
      }
    });
  for (const plugin of timeline.plugins) builder.use(plugin);
  return runTest(
    Effect.map(buildApp(builder), (app) => check(setup(app, timeline), applied)),
    platform,
  );
}

test("a rotated body owns an offset meshless sensor and joint anchors use their respective frames", () =>
  scenario(({ world, id }) => {
    const sensor = id("sensor");
    const pose = colliderPose(world, sensor, world.get(sensor, Collider3D));
    expect(pose.x).toBeCloseTo(10);
    expect(pose.y).toBeCloseTo(2);
    const proxy = new Object3D();
    const handle = physicsHandle(world, sensor, "scale", "a", false)!;
    const grip = bindPhysics(proxy, handle, "scale", "world");
    expect(proxy.quaternion.z).toBeCloseTo(Math.SQRT1_2);
    proxy.scale.x = 2;
    expect(grip.update("X")).toEqual({ hx: 1.5, hy: 0.5, hz: 0.5 });
    const link = id("link");
    expect(jointAnchor(world, link, "a").point.y).toBeCloseTo(2);
    const anchor = bindPhysics(
      proxy,
      physicsHandle(world, link, "translate", "a", false)!,
      "translate",
      "world",
    );
    proxy.position.y += 1;
    expect(anchor.update("Y")).toMatchObject({ ax: expect.closeTo(3) });
    expect(jointAnchor(world, link, "b").point.y).toBe(-0.5);
  }));

test("inspection redraws contacts at the selected boundary, isolates previews and releases scene helpers", () =>
  scenario(({ world, timeline, physics, edits, advance }) => {
    const scene = new Scene();
    const other = new Object3D();
    scene.add(other);
    const overlays = new Set<Parameters<PixiRender["addSpatialOverlay"]>[0]>();
    const inspector = new PhysicsInspector(
      {
        addSpatialOverlay(draw) {
          overlays.add(draw);
          return () => overlays.delete(draw);
        },
      },
      world,
      physics,
      edits,
    );
    const draw = (camera: PerspectiveCamera | OrthographicCamera) => {
      const hash = world.stateHash();
      const colors = new Set<number>();
      for (const overlay of overlays) {
        const detach = overlay(scene, camera);
        scene.traverse((object) => {
          if (!(object instanceof LineSegments)) return;
          colors.add(object.material.color.getHex());
          const attr = object.geometry.getAttribute("color");
          if (attr)
            for (let i = 0; i < object.geometry.drawRange.count; i++)
              colors.add(new Color().fromBufferAttribute(attr, i).getHex());
        });
        detach?.();
      }
      expect(world.stateHash()).toBe(hash);
      expect(scene.children).toEqual([other]);
      return colors;
    };
    const camera = new PerspectiveCamera();
    inspector.enabled = true;
    expect(draw(camera).size).toBe(0);
    advance(240);
    const colors = draw(camera);
    for (const color of [ink.asleep, ink.contact, ink.sensor, ink.joint])
      expect(colors.has(color)).toBe(true);
    const gesture = edits.drag();
    gesture.update(move);
    expect(draw(new OrthographicCamera()).has(ink.preview)).toBe(true);
    gesture.bail();
    expect(draw(camera)).toEqual(colors);
    expect(timeline.seek(1)).toBeNull();
    expect(draw(camera).has(ink.contact)).toBe(false);
    inspector.enabled = false;
    expect(draw(camera).size).toBe(0);
    inspector.enabled = true;
    expect(draw(camera).has(ink.sensor)).toBe(true);
    inspector.dispose();
    expect(draw(camera).size).toBe(0);
  }));

const move = [{ entity: "ground", component: "Transform3D", fields: { x: 10 } }];

test("preview, cancel, rewind and read-only playback leave the playing World and history intact", () =>
  scenario(({ world, timeline, edits, history, advance, lock, physics }) => {
    advance(60);
    const before = world.snapshot();
    const gesture = edits.drag();
    gesture.update(move);
    expect(edits.physicsPreview).toHaveLength(1);
    expect(world.snapshot()).toEqual(before);
    expect(history.state.list).toHaveLength(0);
    expect(physics.pairs().length).toBeGreaterThan(0);
    gesture.bail();
    expect(edits.physicsPreview).toHaveLength(0);
    expect(edits.canUndo).toBe(false);
    const cancelled = edits.drag();
    cancelled.update(move);
    expect(timeline.seek(1)).toBeNull();
    cancelled.commit();
    expect(edits.physicsPreview).toHaveLength(0);
    expect(physics.pairs()).toHaveLength(0);
    expect(() =>
      edits.set([{ entity: "box", component: "Collider3D", fields: { hx: 0 } }]),
    ).toThrow(/positive/);
    const pending = edits.drag();
    pending.update(move);
    lock();
    pending.commit();
    expect(() => edits.set(move)).toThrow("read-only");
    expect(edits.canSet("Transform3D", "x")).toBe(false);
    expect(history.state.list).toHaveLength(0);
  }));

test("moving a sleeping box's support wakes it once at the recorded boundary", () =>
  scenario(({ timeline, world, edits, advance, id, ends, history }) => {
    advance(240);
    const box = id("box");
    expect(world.get(box, Velocity3D).sleeping).toBe(true);
    const gesture = edits.drag();
    gesture.update(move);
    gesture.commit();
    expect(history.state.list).toHaveLength(1);
    const record = () =>
      Array.from({ length: 15 }, () => {
        advance(1);
        return [
          world.stateHash(),
          world.get(box, Transform3D).y,
          world.get(box, Velocity3D).sleeping,
        ];
      });
    const first = record();
    const fallen = world.stateHash();
    expect(first[0]![2]).toBe(false);
    expect(world.get(box, Transform3D).y).toBeLessThan(0.4);
    expect(ends).toHaveLength(1);
    expect(timeline.seek(239)).toBeNull();
    advance(1);
    ends.length = 0;
    expect(record()).toEqual(first);
    expect(ends).toHaveLength(1);
    edits.undo();
    expect(world.get(box, Velocity3D).sleeping).toBe(true);
    ends.length = 0;
    edits.redo();
    expect(ends).toHaveLength(1);
    expect(world.stateHash()).toBe(fallen);
  }));

test("a dynamic position edit snaps the body, survives a seek and preserves velocity", () =>
  scenario(({ world, edits, id, timeline, advance }) => {
    advance(5);
    const box = id("box");
    const v = world.get(box, Velocity3D).y;
    edits.set([{ entity: "box", component: "Transform3D", fields: { x: 2, y: 4 } }]);
    advance(1);
    expect(world.get(box, Transform3D).x).toBeCloseTo(2);
    expect(world.get(box, Velocity3D).y).toBeLessThan(v);
    const hash = world.stateHash();
    expect(timeline.seek(4)).toBeNull();
    advance(2);
    expect(world.stateHash()).toBe(hash);
  }));

test("the Inspector offers each controller setting once", () => {
  const fields = fieldLines(registry.get("CharacterController3D")!).flatMap((line) => line.fields);
  expect(fields.filter((key) => key === "stepHeight")).toHaveLength(1);
  expect(fields.filter((key) => key === "stepWidth")).toHaveLength(1);
});

test("a placed character keeps a paused position edit through physics and rewind", () =>
  scenario(({ world, edits, id, timeline, physics, advance }) => {
    advance(5);
    const player = id("player");
    expect(physics.character(player)).toBeDefined();
    const before = world.stateHash();
    edits.set([{ entity: "player", component: "Transform3D", fields: { x: 2 } }]);
    const placed = world.stateHash();
    edits.undo();
    expect(world.stateHash()).toBe(before);
    expect(timeline.exportReproHistory().hashes.at(-1)).toBe(before);
    edits.redo();
    expect(world.stateHash()).toBe(placed);
    advance(1);
    expect(world.get(player, Transform3D).x).toBe(2);
    expect(physics.debug().colliders.find((c) => c.body === player)?.pose.x).toBe(2);
    const hash = world.stateHash();
    expect(timeline.seek(4)).toBeNull();
    advance(2);
    expect(world.stateHash()).toBe(hash);
    expect(timeline.seek(5)).toBeNull();
    edits.set([{ entity: "player", component: "Transform3D", fields: { z: 1 } }]);
    const edited = world.stateHash();
    expect(timeline.exportReproHistory().hashes[5]).toBe(edited);
    expect(timeline.seek(4)).toBeNull();
    advance(1);
    expect(world.stateHash()).toBe(edited);
    advance(1);
    expect(world.get(player, Transform3D)).toMatchObject({ x: 2, z: 1 });
  }));

test("undo and redo after advancing replay a character edit at its original step", async () => {
  let baseline: readonly number[] = [];
  await scenario(({ timeline, advance }) => {
    advance(7);
    baseline = timeline.exportReproHistory().hashes;
  });
  expect(baseline).toHaveLength(8);
  await scenario(({ world, edits, id, timeline, advance, history, physics }) => {
    const player = id("player");
    const colliderX = () => physics.debug().colliders.find((c) => c.body === player)?.pose.x;
    advance(5);
    edits.set([{ entity: "player", component: "Transform3D", fields: { x: 2 } }]);
    advance(2);
    const edited = timeline.exportReproHistory().hashes;
    expect(colliderX()).toBe(2);
    edits.undo();
    expect(history.state.list).toHaveLength(0);
    const checkBaseline = () => {
      expect(timeline.step).toBe(7);
      expect(timeline.overrideSteps()).toEqual([]);
      expect(world.get(player, Transform3D).x).toBe(0);
      expect(colliderX()).toBe(0);
      expect(world.stateHash()).toBe(baseline[7]!);
      expect(timeline.exportReproHistory().hashes).toEqual(baseline);
      expect(timeline.firstDivergence).toBeNull();
    };
    checkBaseline();
    expect(timeline.seek(4)).toBeNull();
    advance(3);
    checkBaseline();
    edits.redo();
    expect(timeline.overrideSteps()).toEqual([5]);
    expect(colliderX()).toBe(2);
    expect(history.state.list[0]).toMatchObject({
      step: 5,
      scope: { kind: "step-override", step: 5 },
    });
    expect(world.stateHash()).toBe(edited[7]!);
    expect(timeline.exportReproHistory().hashes).toEqual(edited);
    edits.undo();
    checkBaseline();
  });
});

function capture(app: App, timeline: Timeline) {
  const imported = timeline.importedRepro;
  const bundle = buildTaktenRepro({
    app,
    timeline,
    sceneFile: file,
    runEnv: defaultRunEnvState(false),
    ...(imported && { imported }),
  });
  return parseTaktenRepro(serializeTaktenRepro(bundle));
}

function verifyExport(edited: TaktenRepro) {
  return scenario(({ app }) => {
    const recording = decodeTaktenReproRecording(edited);
    const result = verifyReproduction(
      app,
      { inputs: [push.resource] },
      { kind: "repro", bundle: edited, recording },
      { codeHash: "test", contentHash: "test" },
      { registry },
    );
    expect(result).toMatchObject({
      verdict: "verified",
      checked: { from: edited.firstStep, through: edited.endStep },
    });
  });
}

test("re-editing an imported character pose reproduces every boundary after export", async () => {
  let original: TaktenRepro;
  let edited: TaktenRepro;
  await scenario(({ app, timeline, edits, advance }) => {
    advance(5);
    edits.set([{ entity: "player", component: "Transform3D", fields: { x: 2 } }]);
    advance(2);
    original = capture(app, timeline);
  });
  await scenario(({ app, timeline, edits, advance, id, world }) => {
    const recording = decodeTaktenReproRecording(original);
    timeline.loadReplayRecording(recording, { bundle: original });
    expect(timeline.seek(5)).toBeNull();
    edits.set([{ entity: "player", component: "Transform3D", fields: { z: 1 } }]);
    const hash = world.stateHash();
    advance(2);
    edits.undo();
    expect(world.get(id("player"), Transform3D)).toMatchObject({ x: 2, z: -3 });
    edits.redo();
    expect(world.get(id("player"), Transform3D)).toMatchObject({ x: 2, z: 1 });
    expect(timeline.exportReproHistory().hashes[5]).toBe(hash);
    edited = capture(app, timeline);
  });
  await verifyExport(edited!);
});

test("a step-zero pose override takes precedence over later edits to the initial scene", async () => {
  let edited: TaktenRepro;
  await scenario(({ app, timeline, edits, advance, world, id }) => {
    edits.set([{ entity: "player", component: "Transform3D", fields: { x: 2 } }]);
    advance(2);
    const original = capture(app, timeline);
    edits.reset();
    timeline.loadReplayRecording(decodeTaktenReproRecording(original), { bundle: original });
    edits.setScope("retroactive-initial");
    edits.set([{ entity: "player", component: "Transform3D", fields: { x: 4 } }]);
    expect(world.get(id("player"), Transform3D).x).toBe(2);
    edited = capture(app, timeline);
  });
  await verifyExport(edited!);
});

test("editing the first retained step bakes the teleport into the exported checkpoint", async () => {
  let edited: TaktenRepro;
  await scenario(({ app, timeline, edits, advance, world, id }) => {
    advance(5);
    const state = packState(world.snapshot());
    const initialHash = world.stateHash();
    advance(2);
    const source = timeline.masterRecording();
    const trimmed = buildReproduction(
      { ...source, firstStep: 5, initialHash, state, steps: source.steps.slice(5) },
      buildTaktenRepro({ app, timeline, sceneFile: file, runEnv: defaultRunEnvState(false) }),
      {
        originalFirstStep: 0,
        retained: { through: 5, storage: {}, entities: [{ entity: id("player"), key: "player" }] },
      },
    );
    timeline.loadReplayRecording(decodeTaktenReproRecording(trimmed), { bundle: trimmed });
    edits.set([{ entity: "player", component: "Transform3D", fields: { z: 1 } }]);
    const hash = world.stateHash();
    advance(2);
    expect(world.get(id("player"), Transform3D).z).toBe(1);
    edited = capture(app, timeline);
    expect(edited.masterInputs.initialHash).toBe(hash);
    expect(edited.firstStep).toBe(5);
  });
  await verifyExport(edited!);
});

test("undoing a past dynamic teleport restores the falling body and the recorded future", () =>
  scenario(({ world, edits, id, timeline, advance }) => {
    advance(12);
    const baseline = timeline.exportReproHistory().hashes;
    expect(timeline.seek(5)).toBeNull();
    edits.set([{ entity: "box", component: "Transform3D", fields: { x: 2, y: 4 } }]);
    advance(2);
    const edited = world.stateHash();
    expect(world.get(id("box"), Transform3D).x).toBe(2);
    edits.undo();
    expect(timeline.overrideSteps()).toEqual([]);
    expect(world.stateHash()).toBe(baseline[7]!);
    expect(timeline.exportReproHistory().hashes).toEqual(baseline);
    expect([timeline.step, timeline.end]).toEqual([7, 12]);
    edits.redo();
    expect(world.stateHash()).toBe(edited);
  }));

test("linear and angular velocity are initial values, including during playback", () =>
  scenario(({ app, world, edits, id, timeline, advance, history }) => {
    advance(5);
    const body = id("box");
    const type = registry.get("Velocity3D")!;
    const before = world.stateHash();
    for (const field of ["x", "y", "z", "wx", "wy", "wz"]) {
      expect(fieldWriteError(type, field, "source")).toBeNull();
      expect(fieldWriteError(type, field, "promotion")).toBeNull();
      expect(edits.canSet("Velocity3D", field)).toBe(false);
      expect(() =>
        edits.set([{ entity: "box", component: "Velocity3D", fields: { [field]: 6 } }]),
      ).toThrow(/step write denied/);
    }
    const patch = {
      formatVersion: 2 as const,
      firstStep: 0,
      initialScenePatch: { fieldEdits: [], entityOps: [] },
      stepOverrides: [
        { file, step: 5, entity: "player", component: "Transform3D", field: "x", value: 2 },
        { file, step: 5, entity: "box", component: "Velocity3D", field: "x", value: 6 },
      ],
    };
    expect(() => applyReproBoundary(app, patch, 5, registry)).toThrow(
      /Velocity3D.x: step write denied/,
    );
    expect(world.stateHash()).toBe(before);
    expect(history.state.list).toHaveLength(0);
    edits.setScope("retroactive-initial");
    expect(edits.canSet("Velocity3D", "x")).toBe(true);
    expect(edits.canSet("Velocity3D", "sleeping")).toBe(false);
    edits.set([{ entity: "box", component: "Velocity3D", fields: { x: 6, wy: 1 } }]);
    expect(world.get(body, Velocity3D)).toMatchObject({ x: 6, wy: expect.closeTo(1) });
    expect(world.get(body, Transform3D).x).toBeGreaterThan(0);
    const hash = world.stateHash();
    expect(timeline.seek(0)).toBeNull();
    advance(5);
    expect(world.stateHash()).toBe(hash);
  }));

test("a camera-selected command replays one impulse for the same lifetime without graphics", () =>
  scenario(({ timeline, world, id, physics, advance }, applied) => {
    advance(2);
    const camera = view3D({
      viewport: { x: 0, y: 0, width: 400, height: 300 },
      clearColor: 0,
      pose: { ...affine3D.identity(), m13: 1, m23: 5 },
      projection: { kind: "perspective", near: 0.1, far: 50, fovY: 1 },
    });
    const ray = screenRay3D(camera, 200, 150)!;
    const hit = physics.ray(ray.origin, ray.direction, 50)[0]!;
    expect(hit.body).toBe(id("box"));
    push.send(world, hit.body);
    advance(10);
    const hash = world.stateHash();
    expect(applied).toEqual([hit.body]);
    expect(timeline.seek(1)).toBeNull();
    advance(11);
    expect(applied).toEqual([hit.body, hit.body]);
    expect(world.stateHash()).toBe(hash);
  }));

test("animation inspection rewinds the solved root, lift, gait and socket through takeoff", () => {
  const timeline = new Timeline({ inputs: [], contentHash: "motion", codeHash: "motion" });
  let player: EntityId, lift: EntityId;
  let generation: number;
  const builder = createApp({ maxEntities: 16, rollback: true, deterministic: true })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(animationPlugin())
    .use(characterAnimationPlugin())
    .use(physics3dPlugin({ motors: true, backend: rapierPhysics3d() }))
    .beforeStep("input.sample", () => () => {})
    .system("update", "ride", (app) => () => {
      const tick = app.world.tick;
      app.get(Physics3D).target(lift, { x: 0.1 * tick, y: -0.2, z: 0 });
      driveMotor3D(app.world, player, generation, { x: 0, z: 0, jump: tick === 2 });
    });
  for (const plugin of timeline.plugins) builder.use(plugin);
  return runTest(
    Effect.map(buildApp(builder), (app) => {
      const { world } = app;
      lift = world.spawn();
      addTransform3D(world, lift, { y: -0.2 });
      world.add(lift, RigidBody3D, { type: "kinematic" });
      world.add(lift, Collider3D, { hx: 2, hy: 0.2, hz: 2 });
      player = world.spawn();
      addTransform3D(world, player, { y: 0.81 });
      world.add(player, RigidBody3D, { type: "kinematic" });
      world.add(player, Collider3D, { shape: "capsule", radius: 0.3, halfHeight: 0.5 });
      world.add(player, CharacterController3D);
      world.add(player, CharacterMotor3D, { jumpSpeed: 6 });
      generation = world.getField(player, CharacterMotor3D, "generation");
      const actor = world.spawn();
      addTransform3D(world, actor);
      world.relate(actor, ChildOf, player);
      const source = "hero.glb";
      const rest = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
      const clip = app.get(Animations).defineClip(
        "stride",
        compileClip(
          {
            model: { source, clip: "walk", rootMotion: { node: "root", x: true } },
          },
          "stride",
          { registry },
          new Map([
            [
              source,
              {
                defaultScene: "hero",
                scenes: [
                  {
                    name: "hero",
                    nodes: [{ ...rest, id: "root", index: 0, parent: -1 }],
                    sockets: [{ ...rest, id: "tip", node: 0 }],
                  },
                ],
                clips: [
                  {
                    name: "walk",
                    duration: 1,
                    channels: [
                      {
                        node: 0,
                        path: "translation",
                        interpolation: "LINEAR",
                        times: [0, 1],
                        values: [0, 0, 0, 3, 0, 0],
                      },
                    ],
                  },
                ],
              },
            ],
          ]),
        ),
      );
      world.add(actor, AnimationPlayer, { clip });
      world.add(actor, CharacterRoot);
      timeline.begin(app, { registry });
      const debug = animationDebug.create(app)!;
      const inspect = () => {
        const hash = world.stateHash();
        const rows = debug.describe!(actor);
        expect(debug.describe!(actor)).toEqual(rows);
        expect(world.stateHash()).toBe(hash);
        return Object.fromEntries(rows.map((row) => [row.name, row.value]));
      };
      expect(timeline.next()).toBeNull();
      expect(timeline.next()).toBeNull();
      const ride = inspect();
      expect(ride).toMatchObject({
        motor: "step 2  supported  owner 1 / 1",
        "world root": "0.05, 0, 0",
        pending: "0, 0, 0",
        requestedCarry: "0.1, 0, 0",
        carry: "0.1, 0, 0",
        achieved: "0.15, 0, 0",
        support: `${lift} / body ${lift}`,
        tip: expect.stringContaining("0.15,"),
        gait: "3",
      });
      expect(timeline.next()).toBeNull();
      const jump = inspect();
      expect(jump.motor).toContain("rising");
      expect(jump.support).toBeUndefined();
      expect(jump.carry).toBe("0, 0, 0");
      expect(timeline.seek(2)).toBeNull();
      expect(inspect()).toEqual(ride);
      expect(timeline.next()).toBeNull();
      expect(inspect()).toEqual(jump);
    }),
    platform,
  );
});
