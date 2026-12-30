import { describe, expect, test } from "bun:test";
import { entitySlot, type EntityId } from "@takten/ecs";
import { mat2d, v2 } from "@takten/math";
import { GlobalTransform2D, Inherit2D, Transform2D } from "@takten/transform";

import {
  AnimationPlayer,
  Bone2D,
  IK_SOLVERS,
  IkChain2D,
  JiggleBone2D,
  SkinnedMesh2D,
  applyRestPose,
  captureRestPose,
  skinVertices,
  spawnBone,
  type BoneOptions,
} from "./index";
import { compileSkin } from "./documents";
import { clip, setup } from "./testing";

type Limits = Pick<BoneOptions, "minAngle" | "maxAngle">;

/** A straight arm of bones with the given lengths, below a moved, turned, scaled and possibly mirrored body. */
function arm(
  lengths: readonly number[],
  { mirrored = false, ...limits }: Limits & { mirrored?: boolean } = {},
) {
  const s = setup();
  const { world, entity } = s;
  const body = entity(entity());
  world.set(body, Transform2D, {
    x: 40,
    y: -15,
    rotation: 0.8,
    scaleX: mirrored ? -2 : 2,
    scaleY: 2,
  });
  const bones: EntityId[] = [];
  lengths.forEach((length, i) => {
    const parent = bones[i - 1] ?? body;
    const x = i === 0 ? 5 : (lengths[i - 1] as number);
    bones.push(spawnBone(world, { name: `b${i}`, parent, length, x, ...limits }));
  });
  const last = bones.at(-1) as EntityId;
  const target = entity();
  /** Where the end of the last bone is after the step, as it would be drawn. */
  const tip = () => {
    const m = world.get(last, GlobalTransform2D);
    return mat2d.transformPoint(v2.vec2(), m, lengths.at(-1) as number, 0);
  };
  /** A world position `x`, `y` away from the start of the arm, in the body's space. */
  const reach = (x: number, y: number) => {
    const t = world.get(body, Transform2D);
    const m = mat2d.fromTRS(mat2d.identity(), t.x, t.y, t.rotation, t.scaleX, t.scaleY);
    const p = mat2d.transformPoint(v2.vec2(), m, 5 + x, y);
    world.set(target, Transform2D, p);
    return p;
  };
  return { ...s, body, bones, last, target, tip, reach };
}

const near = (a: v2.Vec2, b: v2.Vec2, digits: number) => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
};

describe("inverse kinematics", () => {
  for (const mirrored of [false, true]) {
    const where = mirrored ? "under a mirrored body" : "under a turned and scaled body";

    test(`two bones reach every reachable target in one step, ${where}`, () => {
      const { app, world, bones, last, target, tip, reach } = arm([10, 7], { mirrored });
      world.add(last, IkChain2D, { target });
      for (const [x, y] of [
        [12, 5],
        [-8, 9],
        [0, -16],
        [3.5, 0],
        [17, 0],
      ] as const) {
        const goal = reach(x, y);
        app.step();
        near(tip(), goal, 8);
      }
      reach(12, 5);
      app.step();
      const bend = world.getField(bones[1] as EntityId, Transform2D, "rotation");
      world.setField(last, IkChain2D, "flip", true);
      app.step();
      near(tip(), reach(12, 5), 8);
      expect(world.getField(bones[1] as EntityId, Transform2D, "rotation")).toBeCloseTo(-bend, 8);
    });

    test(`a zero-length bone aims its local X axis at the target, ${where}`, () => {
      for (const solver of [IK_SOLVERS.fabrik, IK_SOLVERS.ccd]) {
        const { app, world, last, target, reach } = arm([0], { mirrored });
        world.set(last, Transform2D, { rotation: 0.4, scaleX: -1 });
        world.add(last, IkChain2D, { target, solver, bones: 1 });
        const goal = reach(0, 1);
        app.step();
        const matrix = world.get(last, GlobalTransform2D);
        near(mat2d.transformPoint(v2.vec2(), matrix, 1, 0), goal, 6);
      }
    });

    test(`longer chains reach their target with either solver, ${where}`, () => {
      for (const solver of [IK_SOLVERS.fabrik, IK_SOLVERS.ccd]) {
        const { app, world, last, target, tip, reach } = arm([10, 8, 6, 4], { mirrored });
        world.add(last, IkChain2D, { target, solver, bones: 4, iterations: 60 });
        const goal = reach(9, 12);
        app.stepN(5);
        near(tip(), goal, 2);
      }
    });
  }

  test("a chain reaches its target with bones that do not inherit the rotation above them", () => {
    for (const mirrored of [false, true]) {
      for (const follows of ["nothing", "body", "b0"] as const) {
        const { app, world, body, bones, last, target, tip, reach } = arm([10, 8, 6], { mirrored });
        const within = { nothing: undefined, body, b0: bones[0] }[follows];
        world.add(last, Inherit2D, { rotation: false, ...(within !== undefined && { within }) });
        world.add(last, IkChain2D, { target, solver: IK_SOLVERS.fabrik, bones: 3, iterations: 60 });
        const goal = reach(9, 12);
        app.step();
        near(tip(), goal, 2);
      }
    }
  });

  test("a straight chain bends for a target on its own line", () => {
    const { app, world, last, target, tip, reach } = arm([10, 10, 10]);
    world.add(last, IkChain2D, { target, solver: IK_SOLVERS.fabrik, bones: 3, iterations: 60 });
    const goal = reach(15, 0);
    app.stepN(5);
    near(tip(), goal, 2);
  });

  test("sequential two-bone IK requires exactly two bones", () => {
    for (const bones of [1, 3]) {
      const { app, world, last, target } = arm([10, 7, 5]);
      world.add(last, IkChain2D, { target, solver: IK_SOLVERS.twoBoneSequential, bones });
      expect(() => app.step()).toThrow("its solver cannot use " + bones + " bones");
    }
  });

  test("out of reach the chain points at the target, and bones keep their length", () => {
    for (const [solver, bones] of [
      [IK_SOLVERS.twoBone, 2],
      [IK_SOLVERS.twoBoneSequential, 2],
      [IK_SOLVERS.fabrik, 2],
    ] as const) {
      const { app, world, last, target, tip, reach } = arm([10, 7]);
      world.add(last, IkChain2D, { target, solver, bones });
      const direction = reach(17, 0);
      reach(1700, 0);
      app.step();
      near(tip(), direction, 6);
    }
  });

  test("ccd keeps every bone within its limits", () => {
    const limits = { minAngle: -0.5, maxAngle: 0.25 };
    const { app, world, bones, last, target, reach } = arm([10, 8, 6], limits);
    world.add(last, IkChain2D, { target, solver: IK_SOLVERS.ccd, bones: 3 });
    for (const [x, y] of [
      [-10, 10],
      [-10, -10],
      [5, 20],
    ] as const) {
      reach(x, y);
      app.stepN(3);
      for (const bone of bones) {
        const angle = world.getField(bone, Transform2D, "rotation");
        expect(angle).toBeGreaterThanOrEqual(-0.5 - 1e-9);
        expect(angle).toBeLessThanOrEqual(0.25 + 1e-9);
      }
    }
  });

  test("it works on the animated pose: weight 0 is the clip, and the result replays after a restore", () => {
    const { app, world, anim, body, last, bones, target, reach } = arm([10, 7]);
    const swing = clip({
      loop: "loop",
      tracks: { "b0:Transform2D.rotation": { keys: { 0: 0, 0.5: 1, 1: 0 } } },
    });
    world.add(body, AnimationPlayer, { clip: anim.defineClip("swing", swing) });
    world.add(last, IkChain2D, { target, weight: 0 });
    reach(8, 8);
    app.stepN(16);
    expect(world.getField(bones[0] as EntityId, Transform2D, "rotation")).toBeCloseTo(0.5, 12);
    world.setField(last, IkChain2D, "weight", 0.6);
    const snapshot = world.snapshot();
    const hashes = () =>
      Array.from({ length: 30 }, () => {
        app.step();
        return world.stateHash();
      });
    const first = hashes();
    world.restore(snapshot);
    expect(hashes()).toEqual(first);
  });

  test("equal-order overlapping IK chains solve in deterministic entitySlot order regardless of sparse swap-remove history", () => {
    const runWithOrder = (swapFirst: boolean) => {
      const { app, world, entity } = setup();
      const root = entity();
      const shared = spawnBone(world, { name: "shared", parent: root, length: 10 });
      const tipA = spawnBone(world, { name: "tipA", parent: shared, x: 10, length: 10 });
      const tipB = spawnBone(world, { name: "tipB", parent: shared, x: 10, length: 10 });
      const targetA = entity();
      world.set(targetA, Transform2D, { x: 15, y: 12 });
      const targetB = entity();
      world.set(targetB, Transform2D, { x: 15, y: -12 });

      if (swapFirst) {
        // Insert a throwaway IK entity first, then tipA, then tipB, then remove the throwaway
        // so sparse storage swap-removes tipB into index 0 before tipA.
        const dummy = spawnBone(world, { name: "dummy", parent: root, length: 10 });
        world.add(dummy, IkChain2D, { target: targetA, order: 0 });
        world.add(tipA, IkChain2D, { target: targetA, order: 0 });
        world.add(tipB, IkChain2D, { target: targetB, order: 0 });
        world.remove(dummy, IkChain2D);
      } else {
        world.add(tipA, IkChain2D, { target: targetA, order: 0 });
        world.add(tipB, IkChain2D, { target: targetB, order: 0 });
      }

      app.step();
      return {
        sharedRot: world.getField(shared, Transform2D, "rotation"),
        tipARot: world.getField(tipA, Transform2D, "rotation"),
        tipBRot: world.getField(tipB, Transform2D, "rotation"),
      };
    };

    expect(runWithOrder(true)).toEqual(runWithOrder(false));
  });
});

describe("skeletons", () => {
  test("a jiggle bone swings in the last place for an entity too", () => {
    const { app, world, entity } = setup();
    const body = entity();
    for (let i = 2; i < world.maxEntities; i++) world.spawn();
    const tail = spawnBone(world, { name: "tail", parent: body, length: 10 });
    expect<number>(entitySlot(tail)).toBe(world.maxEntities);
    world.add(tail, JiggleBone2D, { gravityY: 500 });
    app.stepN(5);
    expect(world.getField(tail, Transform2D, "rotation")).toBeGreaterThan(0);
  });

  test("the rest pose can be captured and restored", () => {
    const { world, body, bones } = arm([10, 7]);
    const elbow = bones[1] as EntityId;
    world.setField(elbow, Transform2D, "rotation", 1);
    applyRestPose(world, body);
    expect(world.getField(elbow, Transform2D, "rotation")).toBe(0);
    world.setField(elbow, Transform2D, "rotation", 0.5);
    captureRestPose(world, body);
    expect(world.getField(elbow, Bone2D, "restRotation")).toBe(0.5);
  });

  test("a skin follows its bones, and vertices between two bones share them", () => {
    const { app, world, anim, body, bones } = arm([10, 10]);
    const vertex = (x: number, y: number, weights: Record<string, number>) => ({
      x,
      y,
      u: 0,
      v: 0,
      bones: weights,
    });
    const doc = {
      vertices: {
        a: vertex(5, 2, { b0: 1 }),
        b: vertex(15, 0, { b0: 1, b1: 3 }),
        c: vertex(25, 0, { b1: 1 }),
      },
      triangles: { t: "a b c" },
    };
    const skin = anim.defineSkin("arm", compileSkin(doc, "arm.skin.json"));
    world.add(body, SkinnedMesh2D, { skin });
    expect([...skinVertices(app, body)]).toEqual([5, 2, 15, 0, 25, 0]);
    world.setField(bones[1] as EntityId, Transform2D, "rotation", Math.PI / 2);
    const [ax, ay, bx, by, cx, cy] = skinVertices(app, body);
    near({ x: ax as number, y: ay as number }, { x: 5, y: 2 }, 5);
    near({ x: bx as number, y: by as number }, { x: 15, y: 0 }, 5);
    near({ x: cx as number, y: cy as number }, { x: 15, y: 10 }, 5);
    world.setField(bones[0] as EntityId, Transform2D, "x", 7);
    expect(skinVertices(app, body)[0]).toBeCloseTo(7, 5);
  });

  test("a skin in a skeleton that is scaled to nothing has its vertices, whatever its bones inherit", () => {
    const { app, world, anim, body, bones } = arm([10, 10]);
    const vertex = (x: number) => ({ x, y: 0, u: 0, v: 0, bones: { b1: 1 } });
    const vertices = { a: vertex(15), b: vertex(20), c: vertex(25) };
    const skin = anim.defineSkin("s", compileSkin({ vertices, triangles: { t: "a b c" } }, "s"));
    world.add(body, SkinnedMesh2D, { skin });
    world.add(bones[1] as EntityId, Inherit2D, { rotation: false, within: body });
    world.setField(body, Transform2D, "scaleX", 0);
    expect([...skinVertices(app, body)]).toEqual([15, 0, 20, 0, 25, 0]);
  });

  test("a skin with a broken triangle or too many bones is rejected with its place", () => {
    const bones = { a: 1, b: 1, c: 1, d: 1, e: 1 };
    const doc = {
      vertices: { p: { x: 0, y: 0, u: 0, v: 0, bones } },
      triangles: { t: "p p q" },
    };
    expect(() => compileSkin(doc, "bad")).toThrow("#/vertices/p/bones: expected 1 to 4 bones");
    expect(() => compileSkin(doc, "bad")).toThrow("#/triangles/t: expected three vertex ids");
  });
});
