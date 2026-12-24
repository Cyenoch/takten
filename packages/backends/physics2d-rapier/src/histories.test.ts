import { describe, expect, test } from "bun:test";
import { With, defineRawResource, type EntityId } from "@takten/ecs";
import {
  Area2D,
  AreaMode,
  BodyType,
  Collider2D,
  JointKind,
  RigidBody2D,
  StaticGround2D,
  SurfaceVelocity2D,
  Velocity2D,
  addJoint,
  attachColliders,
  bodyOf,
  box,
  capsule,
  chain,
  circle,
  polygon,
  segment,
  type StaticChunks2D,
  type StaticShape2D,
} from "@takten/physics2d";
import { Scene } from "@takten/physics2d/testing";
import { Transform2D, addTransform } from "@takten/transform";

import { random } from "../../physics2d-box2d/bench/scenes";
import { backendOf } from "./backend";
import type { Rapier } from "./rapier";
import { newInstance } from "./testing/instances";

const rapier = newInstance();
const elsewhere = newInstance();
const SHAPES = [circle(7), box(8, 8), box(12, 5), capsule(4, 5), polygon([-8, 6, 0, -8, 9, 6])];

const CHUNK = 100;
/** The two owners of the ground, then for each chunk of each owner a number that its shapes follow from. */
const level = defineRawResource("TestLevel", 4 * 18);

/** Some of everything that static ground can be, in a row and partly over each other. */
function groundOf(number: number, cx: number): StaticShape2D[] {
  const chance = random(number);
  const left = (cx - 2) * CHUNK;
  return Array.from({ length: Math.floor(chance() * 8) }, (_, i) => {
    const [x, y] = [left + i * 16 + 8, Math.round(chance() * 2) * 16];
    const shapes = [
      box(8, 8),
      box(8, 8),
      circle(8),
      capsule(6, 4),
      polygon([-8, 8, 8, -8, 8, 8]),
      segment(-8, -8, 8, 0),
      chain([-8, -8, 8, -8, 8, 8, -8, 8], { closed: true })[0]!,
      chain([-20, 0, 0, -8, 20, 0])[0]!,
    ];
    return {
      ...shapes[Math.floor(chance() * shapes.length)]!,
      offsetX: x,
      offsetY: y,
      tag: Math.floor(chance() * 2),
      oneWay: chance() < 0.2,
      isSensor: chance() < 0.1,
      restitution: chance() < 0.2 ? 0.5 : 0,
      velocityX: chance() < 0.2 ? 60 : 0,
      ...(chance() < 0.1 && { layer: 1 << 20 }),
    };
  });
}

class GroundScene extends Scene {
  readonly chunks: StaticChunks2D;
  private readonly level: Uint32Array;

  constructor(on: Rapier) {
    const backend = backendOf(on);
    super({
      ...backend,
      register(b) {
        backend.register?.(b);
        b.resource(level);
      },
    });
    const { world } = this.app;
    const { buffer, byteLength, byteOffset } = world.rawResource(level);
    this.level = new Uint32Array(buffer, byteOffset, byteLength / 4);
    this.chunks = this.app.get(StaticGround2D).addSource({
      shapesOf: (owner, cx) => {
        const state = this.level;
        return groundOf(state[2 + 8 * (state[0] === owner ? 0 : 1) + cx]!, cx);
      },
    });
    for (const i of [0, 1]) {
      this.level[i] = world.spawn();
      addTransform(world, this.level[i] as EntityId, { y: 30 * i });
    }
  }

  /** Changes, loads or unloads a chunk, or moves or replaces an owner. */
  meddleWithGround(chance: () => number): void {
    const { chunks, level } = this;
    const { world } = this.app;
    const which = Math.floor(chance() * 2);
    const cx = Math.floor(chance() * 4);
    const owner = level[which]! as EntityId;
    const action = chance();
    if (action < 0.6) {
      world.markMutated();
      level[2 + 8 * which + cx] = Math.floor(chance() * 1e9);
      chunks.put(owner, cx, 0);
    } else if (action < 0.75) chunks.remove(owner, cx, 0);
    else if (action < 0.95) {
      const rotation = chance() < 0.5 ? 0 : chance() * 0.4;
      world.set(owner, Transform2D, { y: chance() * 60, rotation });
    } else {
      world.destroyImmediate(owner);
      level[which] = world.spawn();
      addTransform(world, level[which] as EntityId);
    }
  }
}

function start(on: Rapier): GroundScene {
  const scene = new GroundScene(on);
  scene.fixed({ x: 0, y: 100 }, box(250, 10));
  for (const x of [-240, 240]) scene.fixed({ x, y: 0 }, box(10, 200));
  for (let i = 0; i < 12; i++)
    scene.body({ x: i * 20 - 120, y: 60 }, i % 2 ? box(8, 8) : circle(8));
  return scene;
}

/** Adds, changes and removes something. What it does follows from the seed, the step and the world alone. */
function meddle(scene: GroundScene, seed: number, step: number): void {
  const { world } = scene.app;
  const chance = random(seed * 7919 + step * 104_729);
  const pick = <T>(from: readonly T[]) => from[Math.floor(chance() * from.length)]!;
  const all = (def: typeof Collider2D | typeof RigidBody2D): EntityId[] => {
    const found: EntityId[] = [];
    world.query(With(def)).each((entity) => void found.push(entity));
    return found;
  };
  const bodies = all(RigidBody2D);
  const isPart = (entity: EntityId) => bodyOf(world, entity) !== entity;
  const statics = all(Collider2D).filter(
    (entity) => !world.has(entity, RigidBody2D) && !isPart(entity),
  );
  const at = { x: chance() * 300 - 150, y: chance() * 200 - 150, rotation: chance() * 3 };
  const changeGround = () => scene.meddleWithGround(chance);
  const actions = [
    changeGround,
    changeGround,
    changeGround,
    changeGround,
    () => bodies.length < 40 && scene.body(at, pick(SHAPES), {}, { vx: chance() * 200 - 100 }),
    () => statics.length < 30 && scene.fixed(at, box(8, 8)),
    () => bodies.length > 8 && world.destroyImmediate(pick(bodies)),
    () => statics.length > 8 && world.destroyImmediate(pick(statics)),
    () =>
      world.set(pick(bodies), RigidBody2D, {
        type: pick([BodyType.Static, BodyType.Kinematic, BodyType.Dynamic]),
      }),
    () =>
      attachColliders(world, pick(bodies), [circle(4)], {
        offsetX: chance() * 16 - 8,
        offsetY: -8,
      }),
    () => world.set(pick(statics), Transform2D, { x: at.x, y: at.y }),
    () => world.set(pick(bodies), Transform2D, { x: at.x, y: at.y }),
    () => world.set(pick(bodies), Velocity2D, { vx: chance() * 1000 - 500, vy: -chance() * 400 }),
    () =>
      world.set(pick(all(Collider2D)), Collider2D, {
        isSensor: chance() < 0.5,
        density: 1 + chance(),
      }),
    () =>
      scene.body(
        at,
        { ...circle(10), isSensor: true },
        { type: BodyType.Kinematic },
        { vx: chance() * 80 - 40 },
      ),
    () => world.add(scene.fixed(at, box(25, 5)), SurfaceVelocity2D, { vx: chance() * 100 - 50 }),
    () =>
      world.add(scene.fixed(at, { ...box(40, 40), isSensor: true }), Area2D, {
        gravityMode: AreaMode.Combine,
        gravityX: 300,
      }),
    () => {
      const [a, b] = [pick(bodies), pick(bodies)];
      const { x, y } = world.get(a, Transform2D);
      if (a !== b) addJoint(world, a, b, { kind: JointKind.Revolute, x, y });
    },
  ];
  if (bodies.length > 0 && statics.length > 0 && chance() < 0.7) pick(actions)();
  if (all(Collider2D).length > 100)
    for (const entity of statics.slice(3, 20)) world.destroyImmediate(entity);
}

const steps = (scene: GroundScene, seed: number, from: number, count: number) => {
  scene.log = [];
  const hashes = Array.from({ length: count }, (_, i) => {
    meddle(scene, seed, from + i);
    scene.app.step();
    return scene.app.world.stateHash();
  });
  return { hashes, log: scene.log };
};

describe("while everything comes, changes and goes", () => {
  test("a snapshot continues the same in an App that did something else since", () => {
    for (let seed = 1; seed <= 4; seed++) {
      const original = start(rapier);
      const other = start(elsewhere);
      for (let step = 0; step < 240; step += 12) {
        const snapshot = original.app.world.snapshot();
        const expected = steps(original, seed, step, 12);
        steps(other, seed + 1000, step, 5);
        other.app.world.restore(snapshot);
        expect(steps(other, seed, step, 12)).toEqual(expected);
      }
    }
  }, 60_000);

  test("every begin and enter has one end or exit", () => {
    for (let seed = 1; seed <= 4; seed++) {
      const scene = start(rapier);
      const open = new Set<string>();
      for (let step = 0; step < 300; step++) {
        for (const event of steps(scene, seed, step, 1).log) {
          const pair =
            "sensor" in event
              ? ["overlap", event.sensor, event.other, event.sensorTag, event.otherTag]
              : [event.a, event.b, event.tagA, event.tagB];
          const key = pair.join();
          const begins = event.type === "begin" || event.type === "enter";
          expect(open.has(key)).toBe(!begins);
          if (begins) open.add(key);
          else open.delete(key);
        }
      }
    }
  }, 60_000);
});

test("a body stays on the floor when a part of it that gave it another centre of mass goes", () => {
  const scene = new Scene(backendOf(rapier));
  scene.fixed({ x: 0, y: 10 }, box(300, 10));
  const body = scene.body({ x: 0, y: -10 }, box(10, 10), { canSleep: false });
  const [part] = attachColliders(scene.app.world, body, [box(5, 5)], { offsetY: -15 });
  scene.app.stepN(60);
  scene.app.world.destroyImmediate(part!);
  scene.app.stepN(60);
  expect(scene.at(body).y).toBeCloseTo(-10, 1);
});

test("a sleeping body falls when the part that it stands on goes", () => {
  const scene = new Scene(backendOf(rapier));
  scene.fixed({ x: 0, y: 10 }, box(300, 10));
  const body = scene.body({ x: 0, y: -40 }, box(10, 10));
  const [leg] = attachColliders(scene.app.world, body, [box(5, 15)], { offsetY: 25 });
  scene.app.stepN(120);
  expect(scene.app.world.get(body, RigidBody2D).sleeping).toBe(true);
  scene.app.world.destroyImmediate(leg!);
  scene.app.stepN(120);
  expect(scene.at(body).y).toBeCloseTo(-10, 1);
});

test("a moving platform with a moving surface pushes a crate at its side, awake or not, as fast as it moves", () => {
  for (const vx of [-20, 20]) {
    for (const canSleep of [true, false]) {
      const scene = new Scene(backendOf(rapier));
      scene.fixed({ x: 0, y: 10 }, box(600, 10));
      const platform = scene.body({ x: -25, y: -20 }, box(15, 15), { type: BodyType.Kinematic });
      scene.app.world.add(platform, SurfaceVelocity2D, { vx });
      const crate = scene.body({ x: 2, y: -10 }, box(10, 10), { canSleep });
      scene.app.stepN(90);
      scene.app.world.set(platform, Velocity2D, { vx: 60 });
      for (let i = 0; i < 90; i++) {
        scene.app.step();
        expect(Math.abs(scene.velocity(crate).vx)).toBeLessThan(65);
      }
      expect(scene.at(crate).x - scene.at(platform).x).toBeCloseTo(25, 0);
    }
  }
});

test("a density that changes counts in the next hit", () => {
  const scene = new Scene(backendOf(rapier), { gravityY: 0 });
  const heavy = scene.body({ x: 0, y: 0 }, { ...circle(10), restitution: 1 });
  const light = scene.body({ x: 60, y: 0 }, { ...circle(10), restitution: 1 });
  scene.app.step();
  scene.app.world.set(heavy, Collider2D, { density: 100 });
  scene.app.world.set(heavy, Velocity2D, { vx: 200 });
  scene.app.stepN(60);
  expect(scene.velocity(heavy).vx).toBeGreaterThan(150);
  expect(scene.velocity(light).vx).toBeGreaterThan(350);
});

test("an image that cannot be read is refused, and a good one after it goes on", () => {
  const scene = start(rapier);
  const { world } = scene.app;
  scene.app.stepN(10);
  const good = world.snapshot();
  const before = world.stateHash();
  const image = (
    scene.physics as unknown as { simulation: { simulated: { image: { world: Uint8Array } } } }
  ).simulation.simulated.image;
  image.world.fill(255, 0, 64);
  const damaged = world.snapshot();
  for (let i = 0; i < 2; i++) {
    world.restore(damaged);
    expect(() => scene.app.step()).toThrow("another version of Rapier");
  }
  world.restore(good);
  expect(world.stateHash()).toBe(before);
  scene.app.step();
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
    const s = new Scene(backendOf(rapier));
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
      throw new Error(`Rapier R-8 case "${label}" failed`, { cause: error });
    } finally {
      s.dispose();
    }
  }
});

test("R-8/R-11: Rapier discard() cleanly clears half-step dirty native state after a step error", () => {
  const s = new Scene(backendOf(rapier));
  try {
    s.fixed({ x: 0, y: 50 }, box(200, 10));
    s.body({ x: -30, y: 0 }, box(10, 10));
    const broken = s.body({ x: 30, y: 0 }, box(10, 10));
    s.app.stepN(10);
    const snap = s.app.world.snapshot();

    const expected = new Scene(backendOf(rapier));
    try {
      expected.app.world.restore(snap);
      expected.app.step();
      const expectedHash = expected.app.world.stateHash();

      s.app.world.setField(broken, Transform2D, "x", Number.NaN);
      expect(() => s.app.step()).toThrow();

      s.app.world.restore(snap);
      s.app.step();
      expect(s.app.world.stateHash()).toBe(expectedHash);
    } finally {
      expected.dispose();
    }
  } finally {
    s.dispose();
  }
});
