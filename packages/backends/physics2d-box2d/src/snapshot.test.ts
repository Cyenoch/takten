import { expect, test } from "bun:test";
import { entitySlot, Read, type EntityId } from "@takten/ecs";
import {
  BodyType,
  Collider2D,
  Physics2D,
  Physics2DSettings,
  RigidBody2D,
  Velocity2D,
  box,
  circle,
} from "@takten/physics2d";
import { Scene } from "@takten/physics2d/testing";
import { addTransform, Transform2D } from "@takten/transform";

import { backendOn } from "./backend";
import { defaultBox2dBytes } from "./layer";
import { IMPORTS, Native } from "./native";
import { box2dForTests } from "./testing";
import { box2dCave, type Box2DCaveWorld } from "./testing/box2dCave";
import { caveGame, type CaveGame, type CaveGameOptions } from "./testing/caveGame";
import { deviceScene, EXPECTED_HASHES } from "./testing/deviceScene";
import { record, runSnapshotTests } from "./testing/snapshotTests";

const wasm = new WebAssembly.Module(
  await Bun.file(new URL("../box2d.wasm", import.meta.url)).arrayBuffer(),
);
const instantiate = () => new WebAssembly.Instance(wasm, IMPORTS);
const backend = () => box2dCave({ instantiate, imageBytes: 2_000_000 });

runSnapshotTests(backend, (physics) => {
  const { copiesMade, copiesRemoved } = physics.counts();
  expect(copiesMade).toBeGreaterThan(200);
  expect(copiesRemoved).toBeGreaterThan(50);
});

test("the scene of the device check has the hashes that devices are compared with", () => {
  const scene = deviceScene(instantiate());
  let middle: ReturnType<typeof scene.snapshot> | undefined;
  for (const [step, hash] of EXPECTED_HASHES) {
    while (scene.stepIndex < step) scene.step();
    expect({ step, hash: scene.hash() }).toEqual({ step, hash });
    middle ??= scene.snapshot();
  }
  const other = deviceScene(instantiate());
  other.restore(middle!);
  const [last, hash] = EXPECTED_HASHES.at(-1)!;
  while (other.stepIndex < last) other.step();
  expect(other.hash()).toBe(hash);
});

test("waking a sleeping pile gives the same state in an instance whose memory has to grow for it", () => {
  const options: CaveGameOptions<Box2DCaveWorld> = {
    backend: backend(),
    chunks: [
      [
        [256, 500, 256, 12],
        [4, 200, 4, 288],
        [508, 200, 4, 288],
      ],
    ],
    bodies: Array.from({ length: 360 }, (_, i) => [
      20 + (i % 20) * 24,
      470 - Math.floor(i / 20) * 20,
      0,
      0,
    ]),
    gravity: 400,
    links: false,
    loadAll: true,
  };
  const disturb = ({ app }: CaveGame) => {
    const bodies: EntityId[] = [];
    app.world.query(Read(RigidBody2D)).each((entity) => bodies.push(entity));
    const { vy } = app.world.columns(Velocity2D);
    bodies.forEach((body, i) => {
      if (i % 3 === 0) vy[entitySlot(body)] = -50;
      if (i % 40 === 1) app.world.destroyImmediate(body);
    });
  };
  // Without players, who would keep it awake.
  const run = ({ app }: CaveGame, steps: number) => {
    for (let i = 0; i < steps; i++) app.step();
  };
  const original = caveGame(options);
  run(original, 1500);
  expect(original.physics.counts().awake).toBe(0);
  const snapshot = original.app.world.snapshot();
  const expected = record(original);
  disturb(original);
  run(original, 5);

  const fresh = caveGame({ ...options, backend: backend(), bodies: options.bodies.slice(0, 2) });
  const records = record(fresh);
  fresh.app.world.restore(snapshot);
  fresh.physics.image.loadIfRestored();
  const before = fresh.physics.memoryBytes();
  disturb(fresh);
  run(fresh, 5);
  expect(fresh.physics.memoryBytes()).toBeGreaterThan(before);
  expect([...records]).toEqual([...expected]);
});

test("changed bodies wake the same way in an instance that had fewer bodies before it was restored", () => {
  const row = (count: number) => {
    const s = new Scene(backendOn(instantiate()));
    s.fixed({ x: 0, y: 100 }, box(5000, 10));
    const bodies = Array.from({ length: count }, (_, i) =>
      s.body({ x: i * 20 - 3000, y: 80 }, box(8, 10)),
    );
    s.app.stepN(60);
    return { s, bodies };
  };
  const original = row(300);
  const other = row(5);
  other.s.app.world.restore(original.s.app.world.snapshot());
  for (const { app } of [original.s, other.s]) {
    for (const body of original.bodies) app.world.set(body, RigidBody2D, { mass: 777 });
    app.step();
  }
  expect(other.s.app.world.stateHash()).toBe(original.s.app.world.stateHash());
});

test("unitsPerMeter can change in the step that removes the last body, whose contact still ends", () => {
  const s = new Scene(backendOn(instantiate()));
  const pair = [s.fixed({ x: 0, y: 20 }, box(50, 10)), s.body({ x: 0, y: 0 }, box(10, 10))];
  s.app.stepN(5);
  expect(s.count("begin")).toBe(1);
  const settings = s.app.world.resource(Physics2DSettings);
  const checkpoint = s.app.world.snapshot();
  settings.unitsPerMeter = 50;
  expect(() => s.app.step()).toThrow("unitsPerMeter");
  s.app.world.restore(checkpoint);
  settings.unitsPerMeter = 50;
  for (const entity of pair) s.app.world.destroyImmediate(entity);
  s.app.step();
  expect(s.count("end")).toBe(1);
  const ball = s.body({ x: 0, y: 0 }, circle(5));
  s.app.stepN(60);
  expect(s.at(ball).y).toBeGreaterThan(400);
});

test("R-8: editing, moving, or removing a static platform under a sleeping dynamic body wakes it on step 1", () => {
  const cases: readonly (readonly [
    string,
    (s: Scene, floor: EntityId, boxId: EntityId) => void,
  ])[] = [
    ["move static collider", (s, floor) => s.app.world.set(floor, Transform2D, { x: 900 })],
    ["remove static collider entity", (s, floor) => s.app.world.destroyImmediate(floor)],
    ["shrink static collider", (s, floor) => s.app.world.set(floor, Collider2D, { halfWidth: 2 })],
    [
      "clear sleeping on AABB overlap",
      (s, floor, boxId) => {
        const floorPos = s.at(floor);
        const hits = s.physics.overlapAabb(
          floorPos.x - 100,
          floorPos.y - 40,
          floorPos.x + 100,
          floorPos.y + 20,
        );
        for (const entity of hits) {
          if (
            s.app.world.has(entity, RigidBody2D) &&
            s.app.world.getField(entity, RigidBody2D, "type") === BodyType.Dynamic
          ) {
            s.app.world.setField(entity, RigidBody2D, "sleeping", false);
          }
        }
        s.app.world.setField(boxId, RigidBody2D, "sleeping", false);
        s.app.world.set(floor, Transform2D, { x: 900 });
      },
    ],
  ];

  for (const [label, act] of cases) {
    const s = new Scene(backendOn(instantiate()));
    try {
      const floor = s.fixed({ x: 0, y: 10 }, box(100, 10));
      const crate = s.body({ x: 40, y: -10 }, box(10, 10));
      s.app.stepN(90);
      expect(s.app.world.getField(crate, RigidBody2D, "sleeping")).toBe(true);
      const beforeY = s.at(crate).y;

      act(s, floor, crate);
      s.app.step();

      expect(s.app.world.getField(crate, RigidBody2D, "sleeping")).toBe(false);
      expect(s.velocity(crate).vy).toBeGreaterThan(0);
      expect(s.at(crate).y).toBeGreaterThan(beforeY);
    } catch (error) {
      throw new Error(`Box2D R-8 case "${label}" failed`, { cause: error });
    } finally {
      s.dispose();
    }
  }
});

test("R-8/R-11: Box2D discard() cleanly clears half-step dirty native state after a step error", () => {
  const s = new Scene(backendOn(instantiate()));
  try {
    s.fixed({ x: 0, y: 50 }, box(200, 10));
    const healthy = s.body({ x: -30, y: 0 }, box(10, 10));
    const broken = s.body({ x: 30, y: 0 }, box(10, 10));
    s.app.stepN(10);
    const snap = s.app.world.snapshot();
    const expectedHealthy = new Scene(backendOn(instantiate()));
    try {
      expectedHealthy.app.world.restore(snap);
      expectedHealthy.app.step();
      const expectedHash = expectedHealthy.app.world.stateHash();

      // Inject NaN on `broken` (slot > healthy, so `healthy` already synced half-step into Box2D native memory).
      s.app.world.setField(broken, Transform2D, "x", Number.NaN);
      expect(() => s.app.step()).toThrow();

      // Restore to K - 1 (or fix parameter) and verify Box2D discarded dirty half-step memory cleanly.
      s.app.world.restore(snap);
      s.app.step();
      expect(s.app.world.stateHash()).toBe(expectedHash);
      expect(s.at(healthy).y).toBe(expectedHealthy.at(healthy).y);
    } finally {
      expectedHealthy.dispose();
    }
  } finally {
    s.dispose();
  }
});

test("packed Box2DImage shrinks defaultBox2dBytes, runs cross-runtime box2dForTests deterministically, and rejects corrupt payloads", () => {
  expect(defaultBox2dBytes(6912)).toBe(12_648_448);

  const native = new Native(instantiate(), 64);
  native.call.begin_sync(0, 10, 0.5, 1 / 60);
  native.call.add_body(1, 2, 10, 20, 0, 1, 0, 1, 2, 0, 0);
  const packedLen = native.call.save();
  const ptr = native.call.image_ptr(0);
  const packed = native.bytes.slice(ptr, ptr + packedLen);
  const words = new Uint32Array(packed.buffer, packed.byteOffset, 4);
  expect(words[0]).toBe(0x5a333238); // "z32x8" packed header
  expect(packedLen).toBeLessThan(words[1]!);

  // Truncated and length-corrupted payloads fail cleanly.
  const truncatedPtr = native.call.image_ptr(packed.length - 4);
  native.bytes.set(packed.subarray(0, packed.length - 4), truncatedPtr);
  expect(native.call.load()).toBe(0);

  const memBefore = native.call.memory.buffer.byteLength;
  const lowBefore = native.bytes.slice(0, 32);
  expect(native.call.image_ptr(-1)).toBe(0);
  expect(native.call.load()).toBe(0);
  expect(native.bytes.slice(0, 32)).toEqual(lowBefore);

  for (const badOrigLen of [1_073_741_824, 0x7fff_ffff]) {
    const tampered = packed.slice();
    new DataView(tampered.buffer).setUint32(4, badOrigLen, true);
    const tamperedPtr = native.call.image_ptr(tampered.length);
    expect(tamperedPtr).toBeGreaterThan(0);
    native.bytes.set(tampered, tamperedPtr);
    expect(native.call.load()).toBe(0);
    expect(native.call.memory.buffer.byteLength).toBe(memBefore);
    expect(native.bytes.slice(0, 32)).toEqual(lowBefore);
  }

  // Valid packed bytes still load cleanly.
  const validPtr = native.call.image_ptr(packed.length);
  native.bytes.set(packed, validPtr);
  expect(native.call.load()).toBe(1);

  const stepWithHelper = () => {
    const s = new Scene(box2dForTests());
    try {
      s.fixed({ x: 0, y: 80 }, box(400, 12));
      const b = s.body({ x: 0, y: 0 }, circle(8));
      s.app.stepN(20);
      return { pos: s.at(b), hash: s.app.world.stateHash() };
    } finally {
      s.dispose();
    }
  };
  expect(stepWithHelper()).toEqual(stepWithHelper());
});

test("120+ sliding, colliding, spawned and destroyed bodies stay bit-identical across rollback and synctest instances", () => {
  const populate = (s: Scene) => {
    s.fixed({ x: 0, y: 220 }, box(1200, 20));
    s.fixed({ x: -320, y: 0 }, box(20, 500));
    s.fixed({ x: 320, y: 0 }, box(20, 500));
    const rigid: EntityId[] = [];
    for (let i = 0; i < 80; i++) {
      rigid.push(
        s.body(
          { x: -240 + (i % 16) * 30, y: 140 - Math.floor(i / 16) * 32 },
          i % 2 === 0 ? box(10, 10) : circle(9),
        ),
      );
    }
    const sensors: EntityId[] = [];
    for (let i = 0; i < 20; i++) {
      const id = s.app.world.spawn();
      addTransform(s.app.world, id, { x: -200 + i * 20, y: 90 });
      s.app.world.add(id, Collider2D, { ...circle(8), isSensor: true });
      sensors.push(id);
    }
    const sliders: EntityId[] = [];
    for (let i = 0; i < 40; i++) {
      const id = s.app.world.spawn();
      addTransform(s.app.world, id, {
        x: -260 + (i % 20) * 26,
        y: -120 + Math.floor(i / 20) * 36,
      });
      s.app.world.add(id, Collider2D, circle(7));
      sliders.push(id);
    }
    return { rigid, sensors, sliders };
  };

  const advance = (s: Scene, refs: ReturnType<typeof populate>, tick: number) => {
    const physics = s.app.get(Physics2D);
    if (tick === 2 || tick === 6) {
      for (let i = 0; i < 5; i++) {
        const victim = refs.rigid.pop();
        if (victim !== undefined) s.app.world.destroyImmediate(victim);
      }
      for (let i = 0; i < 6; i++) {
        refs.rigid.push(s.body({ x: -120 + i * 40, y: -40 - tick * 5 }, box(9, 9)));
      }
    }
    for (let i = 0; i < refs.sliders.length; i++) {
      const id = refs.sliders[i]!;
      const t = s.app.world.get(id, Transform2D);
      const vx = ((i + tick) % 2 === 0 ? 1 : -1) * 2.5;
      const move = physics.slide(circle(7), t.x, t.y, vx, 3.2, { exclude: id });
      s.app.world.set(id, Transform2D, { x: move.x, y: move.y });
    }
    s.app.step();
  };

  const makeScene = () => {
    const s = new Scene(box2dForTests({ imageBytes: 4_000_000 }));
    return { s, refs: populate(s) };
  };

  const primary = makeScene();
  const synctest = makeScene();
  const third = makeScene();
  try {
    for (let t = 0; t < 8; t++) {
      advance(primary.s, primary.refs, t);
      advance(synctest.s, synctest.refs, t);
    }
    expect(primary.s.app.world.stateHash()).toBe(synctest.s.app.world.stateHash());

    const checkpoint = primary.s.app.world.snapshot();
    // Diverge `primary` aggressively (destroy + spawn + slide + collisions), then roll back to checkpoint.
    for (let i = 0; i < 20; i++) {
      const v = primary.refs.rigid.pop();
      if (v !== undefined) primary.s.app.world.destroyImmediate(v);
    }
    for (let i = 0; i < 15; i++) {
      primary.refs.rigid.push(primary.s.body({ x: -180 + i * 24, y: -80 }, circle(8)));
    }
    for (let t = 0; t < 4; t++) advance(primary.s, primary.refs, 100 + t);

    primary.s.app.world.restore(checkpoint);
    // Sync ref IDs with restored world before running canonical post-checkpoint steps on primary, synctest, and third.
    third.s.app.world.restore(checkpoint);

    const replayPostCheckpoint = (s: Scene) => {
      const rigid: EntityId[] = [];
      const sliders: EntityId[] = [];
      s.app.world.query(Read(RigidBody2D)).each((id) => rigid.push(id));
      s.app.world.query(Read(Collider2D)).each((id) => {
        if (
          !s.app.world.has(id, RigidBody2D) &&
          !s.app.world.get(id, Collider2D).isSensor &&
          s.at(id).y < 0
        ) {
          sliders.push(id);
        }
      });
      const physics = s.app.get(Physics2D);
      for (let t = 8; t < 20; t++) {
        if (t === 10 || t === 14) {
          for (let i = 0; i < 4; i++) {
            const victim = rigid.pop();
            if (victim !== undefined) s.app.world.destroyImmediate(victim);
          }
          for (let i = 0; i < 5; i++) {
            rigid.push(s.body({ x: -100 + i * 45, y: -60 }, box(8, 8)));
          }
        }
        for (let i = 0; i < sliders.length; i++) {
          const id = sliders[i]!;
          const pt = s.app.world.get(id, Transform2D);
          const mv = physics.slide(circle(7), pt.x, pt.y, i % 2 === 0 ? 1.8 : -1.8, 2.4, {
            exclude: id,
          });
          s.app.world.set(id, Transform2D, { x: mv.x, y: mv.y });
        }
        s.app.step();
      }
      return s.app.world.stateHash();
    };

    const hPrimary = replayPostCheckpoint(primary.s);
    const hSync = replayPostCheckpoint(synctest.s);
    const hThird = replayPostCheckpoint(third.s);
    expect(hPrimary).toBe(hSync);
    expect(hThird).toBe(hSync);
  } finally {
    primary.s.dispose();
    synctest.s.dispose();
    third.s.dispose();
  }
});
