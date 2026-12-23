import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { mat2d, polygonArea } from "@takten/math";
import { ChildOf, Inherit2D, Transform2D, addTransform, worldMatrixNow } from "@takten/transform";

import { BodyType, ShapeKind, Velocity2D } from "../components";
import {
  attachColliders,
  box,
  capsule,
  chain,
  circle,
  convexPieces,
  polygon,
  segment,
  type Shape2D,
} from "../shapes";
import type { Contract, Scene } from "./scene";

/** A static chain at the origin. */
function line(
  s: Scene,
  points: readonly number[],
  closed = false,
  init: Parameters<typeof attachColliders>[3] = {},
) {
  const e = s.app.world.spawn();
  addTransform(s.app.world, e);
  return attachColliders(s.app.world, e, chain(points, { closed }), init);
}

/** A 20 × 20 and a 20 × 40 box, 20 px left and right of the body. */
const DUMBBELL: readonly (readonly [number, Shape2D])[] = [
  [-20, box(10, 10)],
  [20, box(10, 20)],
];

function dumbbell(s: Scene, x: number, y: number, rotation = 0) {
  const body = s.body({ x, y, rotation }, null);
  const parts = DUMBBELL.map(([at, shape]) => {
    const [e] = attachColliders(s.app.world, body, [shape]);
    s.app.world.set(e!, Transform2D, { x: at });
    return e!;
  });
  return { body, parts };
}

export function shapeTests({ scene }: Contract): void {
  describe("several shapes per body", () => {
    test("mass, centre and inertia come from all colliders of the body", () => {
      const s = scene({ gravityY: 0 });
      const { body } = dumbbell(s, 100, 0);
      // Masses 400 and 800, so the centre of mass is at x = 100 + 20 / 3.
      s.physics.applyImpulse(body, 0, 1200);
      expect(s.velocity(body)).toEqual({ vx: 0, vy: 1, angular: 0 });
      s.physics.applyImpulse(body, 0, 1200, 100 + 20 / 3 + 10, 0);
      const inertia =
        (400 * 800) / 12 + 400 * (80 / 3) ** 2 + (800 * 2000) / 12 + 800 * (40 / 3) ** 2;
      expect(s.velocity(body).vy).toBeCloseTo(2);
      expect(s.velocity(body).angular).toBeCloseTo((1200 * 10) / inertia);
    });

    test("a free body turns about the common centre of mass, and its children go along", () => {
      const s = scene({ gravityY: 0 });
      const { body, parts } = dumbbell(s, 0, 0);
      s.app.world.setField(body, Velocity2D, "angular", Math.PI);
      s.app.stepN(60);
      expect(s.at(body).rotation).toBeCloseTo(Math.PI, 3);
      expect(s.at(body).x).toBeCloseTo(40 / 3, 1);
      expect(s.at(parts[1]!)).toMatchObject({ x: 20, y: 0 });
      expect(s.physics.overlapPoint(40 / 3 - 20, 15)).toEqual([parts[1]!]);
    });

    test("lands on all of its shapes; events and hits name the collider and the body", () => {
      const s = scene();
      const floor = s.fixed({ x: 0, y: 110 }, box(200, 10));
      const { body, parts } = dumbbell(s, 0, 0);
      s.app.world.set(parts[0]!, Transform2D, { y: 10 });
      s.app.stepN(120);
      expect(Math.abs(s.at(body).y - 80)).toBeLessThan(1);
      expect(Math.abs(s.at(body).rotation)).toBeLessThan(0.01);
      expect(s.log.map((ev) => ev.type)).toEqual(["begin", "begin"]);
      expect(s.log[0]).toMatchObject({ a: floor, b: parts[0], bodyA: floor, bodyB: body });
      expect(s.log[1]).toMatchObject({ a: floor, b: parts[1], bodyA: floor, bodyB: body });
      expect(s.physics.raycast(20, -50, 20, 200)).toMatchObject({ entity: parts[1], body });
      expect(s.physics.raycast(20, -50, 20, 200, { exclude: body })?.entity).toBe(floor);
    });

    test("the shape of a body in a query is all of its solid colliders", () => {
      const s = scene();
      const { body } = dumbbell(s, 0, 0);
      const wall = s.fixed({ x: 100, y: 15 }, box(10, 4));
      // Only the taller right part is in the way.
      const hit = s.physics.castShape(body, 0, 0, 0, 100, 0)!;
      expect(hit.entity).toBe(wall);
      expect(hit.fraction).toBeCloseTo(0.6);
      expect(s.physics.overlapShape(body, 70, 0, 0)).toEqual([wall]);
      expect(s.physics.overlapShape(body, 120, 0, 0)).toEqual([]);
    });

    test("a capsule without a straight part rests like a circle", () => {
      const s = scene();
      s.fixed({ x: 0, y: 110 }, box(200, 10));
      const bodies = [0, 0.2].map((half, i) => s.body({ x: 60 * i, y: 50 }, capsule(half, 10)));
      s.app.stepN(120);
      for (const body of bodies) expect(Math.abs(s.at(body).y - 90)).toBeLessThan(0.5);
      expect(s.count("begin")).toBe(2);
    });

    test("queries see a child collider as soon as it, its parent or the relation changed", () => {
      const s = scene();
      const world = s.app.world;
      const parent = s.fixed({ x: 100, y: 0, rotation: Math.PI / 2 }, circle(1));
      const child = s.fixed({ x: 50, y: 0 }, circle(5));
      expect(s.physics.overlapPoint(50, 0)).toEqual([child]);
      world.relate(child, ChildOf, parent);
      expect(s.physics.overlapPoint(50, 0)).toEqual([]);
      expect(s.physics.overlapPoint(100, 50)).toEqual([child]);
      world.set(parent, Transform2D, { x: 200 });
      expect(s.physics.overlapPoint(200, 50)).toEqual([child]);
      world.set(parent, Transform2D, { scaleX: -1 });
      expect(s.physics.overlapPoint(200, -50)).toEqual([child]);
      world.unrelate(child, ChildOf);
      expect(s.physics.overlapPoint(50, 0)).toEqual([child]);
    });

    test("a body inside a moved, turned and scaled group behaves as it does without one", () => {
      const s = scene();
      const world = s.app.world;
      const group = world.spawn();
      addTransform(world, group, { x: 300, y: 50, rotation: 1, scaleX: 2, scaleY: 2 });
      s.fixed({ x: 0, y: 100 }, box(200, 10));
      const free = s.body({ x: -50, y: 0, rotation: 0.4 }, box(10, 6));
      const inside = s.body({ x: 0, y: 0 }, box(10, 6));
      world.relate(inside, ChildOf, group);
      const c = Math.cos(1);
      const n = Math.sin(1);
      const [dx, dy] = [50 - 300, 0 - 50];
      world.set(inside, Transform2D, {
        x: (c * dx + n * dy) / 2,
        y: (c * dy - n * dx) / 2,
        rotation: 0.4 - 1,
      });
      s.app.stepN(90);
      const t = s.at(inside);
      expect(300 + 2 * (c * t.x - n * t.y)).toBeCloseTo(s.at(free).x + 100, 1);
      expect(50 + 2 * (n * t.x + c * t.y)).toBeCloseTo(s.at(free).y, 1);
      expect(t.rotation + 1).toBeCloseTo(s.at(free).rotation, 2);
    });

    test("a body with Inherit2D is where it is drawn, and moves from there", () => {
      const flags = [true, false];
      const cases = flags.flatMap((position) =>
        flags.flatMap((rotation) =>
          flags.flatMap((scale) =>
            [2, -2].flatMap((scaleX) =>
              flags.map((nested) => ({ position, rotation, scale, scaleX, nested })),
            ),
          ),
        ),
      );
      for (const { scaleX, nested, ...inherit } of cases) {
        const s = scene({ gravityY: 0 });
        const { world } = s.app;
        const group = (at: Parameters<typeof addTransform>[2], parent?: EntityId) => {
          const e = world.spawn();
          addTransform(world, e, at);
          if (parent !== undefined) world.relate(e, ChildOf, parent);
          return e;
        };
        const outer = group({ x: 300, y: 50, rotation: 1, scaleX: 3, scaleY: 3 });
        const inner = group({ x: 20, y: 5, rotation: 0.5, scaleX, scaleY: 2 }, outer);
        const at = { x: 10, y: -4, rotation: 0.3 };
        const body = s.body(at, box(6, 2), { type: BodyType.Kinematic }, { vx: 60, angular: 1 });
        world.relate(body, ChildOf, inner);
        world.add(body, Inherit2D, { ...inherit, ...(nested && { within: outer }) });
        const drawn = () => {
          const { a, b, c, d, tx, ty } = worldMatrixNow(world, body, mat2d.identity());
          return { x: tx, y: ty, angle: Math.atan2(b, a), mirror: Math.sign(a * d - b * c) };
        };
        const start = drawn();
        // Only the end of the long side is there: it has the angle that is drawn.
        const alongX = (by: number) =>
          [start.x + Math.cos(start.angle) * by, start.y + Math.sin(start.angle) * by] as const;
        expect(s.physics.overlapPoint(...alongX(5.5))).toEqual([body]);
        expect(s.physics.overlapPoint(...alongX(6.5))).toEqual([]);
        s.app.stepN(60);
        const end = drawn();
        expect(end.x - start.x).toBeCloseTo(60, 3);
        expect(end.y - start.y).toBeCloseTo(0, 3);
        expect(Math.cos(end.angle - start.angle - 1)).toBeCloseTo(1, 4);
      }
    });

    test("a collider cannot follow only a part of what its body does", () => {
      const s = scene();
      const body = s.body({ x: 0, y: 0 }, circle(5));
      const child = s.fixed({ x: 10, y: 0 }, circle(5));
      s.app.world.relate(child, ChildOf, body);
      s.app.world.add(child, Inherit2D, { rotation: false });
      expect(() => s.app.step()).toThrow(`entity ${child}: Inherit2D`);
    });

    test("a body below another body moves on its own", () => {
      const s = scene({ gravityY: 0 });
      const parent = s.body({ x: 0, y: 0 }, circle(5), {}, { vx: 60, angular: 1 });
      const child = s.body({ x: 100, y: 0 }, circle(5), {}, { vy: 60 });
      s.app.world.relate(child, ChildOf, parent);
      s.app.stepN(60);
      expect(s.physics.overlapPoint(60, 0)).toEqual([parent]);
      expect(s.physics.overlapPoint(100, 60)).toEqual([child]);
    });
  });

  describe("concave polygons", () => {
    const CUP = [0, 0, 10, 0, 10, 40, 50, 40, 50, 0, 60, 0, 60, 50, 0, 50];
    const STAR = [0, -10, 6, 8, -10, -3, 10, -3, -6, 8];

    test("a self-crossing star is rejected even though all its turns have the same sign", () => {
      const s = scene();
      const star = polygon(STAR);
      expect(() => s.physics.overlapShape(star, 0, 0, 0)).toThrow("query shape: polygon vertices");
      const entity = s.fixed({ x: 0, y: 0 }, star);
      expect(() => s.app.step()).toThrow(`entity ${entity}: polygon vertices`);
    });

    test("convexPieces rejects crossings and outlines that collapse at collider precision", () => {
      expect(() => convexPieces(STAR)).toThrow("cross");
      expect(() => convexPieces([0, 0, 10, 10, 0, 10, 10, 0])).toThrow("cross");
      expect(() => convexPieces([0, 0, 1, 1, 2, 2])).toThrow("area");
      const thinArm = [0, 1, 12000, 1, 12000, 1 + 1e-9, 10, 1 + 1e-9, 10, 10, 0, 10];
      expect(() => convexPieces(thinArm)).toThrow("collider precision");
    });

    test("convexPieces covers exactly the polygon, in few pieces", () => {
      const hole = [20, 20, 40, 20, 40, 40, 20, 40];
      const ring = convexPieces([0, 0, 60, 0, 60, 60, 0, 60], [hole]);
      const cup = convexPieces(CUP);
      const notch = convexPieces([0, 0, 20000, 0.5, 40000, 0, 40000, 10, 0, 10]);
      const area = (pieces: readonly Shape2D[]) =>
        pieces.reduce((sum, p) => sum + Math.abs(polygonArea(p.vertices!)), 0);
      expect(area(ring)).toBeCloseTo(3600 - 400);
      expect(ring.length).toBeLessThanOrEqual(6);
      expect(area(cup)).toBeCloseTo(1400);
      expect(area(notch)).toBe(390000);
      expect(cup.length).toBeLessThanOrEqual(4);
      expect(convexPieces([0, 0, 5, 0, 10, 0, 10, 10, 0, 10])).toHaveLength(1);
    });

    test("long thin colliders keep both arms and leave the concave corner empty", () => {
      const s = scene();
      const strip = convexPieces([0, 0, 12000, 0, 12000, 1, 0, 1]);
      const elbow = convexPieces([0, 0, 0, 20, 10, 20, 10, 1, 12000, 1, 12000, 0]);
      for (const shape of strip) s.fixed({ x: 0, y: -10 }, shape);
      for (const shape of elbow) s.fixed({ x: 0, y: 0 }, shape);
      s.app.step();
      expect(s.physics.overlapPoint(6000, -9.5)).toHaveLength(1);
      expect(s.physics.overlapPoint(6000, 0.5)).toHaveLength(1);
      expect(s.physics.overlapPoint(5, 15)).toHaveLength(1);
      expect(s.physics.overlapPoint(6000, 1.5)).toEqual([]);
      expect(elbow.reduce((sum, p) => sum + polygonArea(p.vertices!), 0)).toBe(12190);
    });

    test("a ball dropped into a cup stays inside of it", () => {
      const s = scene();
      s.fixed({ x: 0, y: 110 }, box(200, 10));
      const cup = s.body({ x: 0, y: 49 }, null);
      attachColliders(s.app.world, cup, convexPieces(CUP));
      const ball = s.body({ x: 30, y: 0 }, circle(8));
      s.app.stepN(180);
      expect(Math.abs(s.at(cup).y - 50)).toBeLessThan(1);
      expect(Math.abs(s.at(ball).y - 82)).toBeLessThan(1);
    });
  });

  describe("segments and chains", () => {
    test("a segment carries from both sides, and a body can be made of one", () => {
      const s = scene();
      s.fixed({ x: 0, y: 100 }, segment(100, 0, -100, 0));
      const ball = s.body({ x: 0, y: 0 }, circle(10));
      const plank = s.body({ x: 60, y: 0 }, segment(-20, 0, 20, 0, 3));
      const below = s.body({ x: 0, y: 150 }, circle(10), { gravityScale: -1 });
      s.app.stepN(120);
      expect(Math.abs(s.at(ball).y - 90)).toBeLessThan(1);
      expect(Math.abs(s.at(plank).y - 97)).toBeLessThan(1);
      expect(Math.abs(s.at(below).y - 110)).toBeLessThan(1);
      // Two lines without thickness could not stop each other.
      const wire = s.body({ x: -60, y: 0 }, segment(-20, 0, 20, 0));
      expect(() => s.app.step()).toThrow(`entity ${wire}: a segment on a dynamic body`);
    });

    test("a chain is solid from its left-hand side only", () => {
      const s = scene();
      line(s, [-100, 0, 100, 0]);
      const above = s.body({ x: -50, y: -60 }, circle(10));
      const below = s.body({ x: 50, y: 60 }, circle(10), { gravityScale: -1 });
      s.app.stepN(90);
      expect(Math.abs(s.at(above).y + 10)).toBeLessThan(1);
      expect(s.at(below).y).toBeLessThan(-50);
      expect(s.physics.raycast(0, -50, 0, 50)).toMatchObject({ fraction: 0.5 });
      expect(s.physics.raycast(0, 50, 0, -50)).toBeNull();
      expect(s.physics.castShape(circle(10), 0, -50, 0, 0, 100)?.fraction).toBeCloseTo(0.4);
      expect(s.physics.castShape(circle(10), 0, 50, 0, 0, -100)).toBeNull();
    });

    // Uneven on purpose: the shapes meet the joints at any phase.
    const FLAT = Array.from({ length: 60 }, (_, i) => i * 17 + (i % 3) * 4);

    for (const speed of [40, 150, 900]) {
      test(`sliding at ${speed} px/s over the joints of a chain is as smooth as over one line`, () => {
        for (const [shape, bottom] of [
          [box(8, 8), 8],
          [circle(8), 8],
          [capsule(4, 5), 9],
          [polygon([-9, 6, -3, -8, 9, 6]), 6],
        ] as const) {
          const s = scene();
          line(
            s,
            FLAT.flatMap((x) => [x, 0]),
            false,
            { friction: 0 },
          );
          const e = s.body(
            { x: 20, y: -bottom },
            { ...shape, friction: 0 },
            { fixedRotation: bottom === 9 },
            { vx: speed },
          );
          for (let i = 0; i < 60; i++) {
            s.app.step();
            expect(Math.abs(s.velocity(e).vx - speed)).toBeLessThan(speed * 1e-3);
          }
          expect(Math.abs(s.at(e).x - 20 - speed)).toBeLessThan(1);
          expect(Math.abs(s.at(e).y + bottom)).toBeLessThan(0.5);
          // Going from edge to edge, and from piece to piece of one collider, is no news.
          expect(s.count("begin") - s.count("end")).toBeLessThanOrEqual(2);
        }
      });
    }

    test("a wall and a ledge in the chain still stop the body", () => {
      for (const height of [100, 5]) {
        for (const speed of [40, 900, 5000]) {
          const s = scene();
          line(s, [0, 0, 100, 0, 200, 0, 200, -height, 400, -height], false, { friction: 0 });
          const e = s.body(
            { x: 20, y: -8 },
            { ...box(8, 8), friction: 0 },
            { fixedRotation: true },
            { vx: speed },
          );
          s.app.stepN(300);
          expect(Math.abs(s.at(e).x - 192)).toBeLessThan(1);
          expect(Math.abs(s.at(e).y + 8)).toBeLessThan(1);
        }
      }
    });

    test("a ball in a valley of short edges stays on it and comes up again on the other side", () => {
      const s = scene();
      const ground = (x: number) => -60 * Math.cos((x * Math.PI) / 400);
      const xs = Array.from({ length: 81 }, (_, i) => i * 10);
      line(
        s,
        xs.flatMap((x) => [x, ground(x)]),
        false,
        { friction: 0 },
      );
      const e = s.body({ x: 60, y: ground(60) - 9 }, { ...circle(8), friction: 0 });
      let farthest = 0;
      for (let i = 0; i < 400; i++) {
        s.app.step();
        const { x, y } = s.at(e);
        farthest = Math.max(farthest, x);
        const gap = ground(x) - y;
        expect(gap).toBeGreaterThan(7);
        expect(gap).toBeLessThan(11);
      }
      // It started 60 px from the end.
      expect(farthest).toBeGreaterThan(730);
      expect(farthest).toBeLessThan(745);
    });

    test("boxes inside a closed room of chains and on top of a solid island stay out of the walls", () => {
      const s = scene();
      line(s, [-200, -200, -200, 200, 200, 200, 200, -200], true);
      line(s, [-50, 50, 50, 50, 50, 100, -50, 100], true);
      const rng = s.app.world.rng;
      const bodies = Array.from({ length: 40 }, (_, i) =>
        s.body(
          { x: ((i % 8) - 3.5) * 40, y: -180 + Math.floor(i / 8) * 40, rotation: rng.nextFloat() },
          i % 2 === 0 ? box(9, 7) : circle(8),
          {},
          { vx: rng.nextFloat() * 800 - 400, vy: rng.nextFloat() * 800 },
        ),
      );
      s.app.stepN(300);
      for (const e of bodies) {
        const { x, y } = s.at(e);
        expect(Math.max(Math.abs(x), Math.abs(y))).toBeLessThan(195);
        expect(Math.abs(x) < 50 && y > 50 && y < 100).toBe(false);
      }
    });

    test("a body sliding along a chain of one collider has one contact with it", () => {
      const s = scene();
      const [ground] = line(s, [0, 0, 60, 0, 120, 0, 180, 0, 240, 0, 300, 0], false, {
        friction: 0,
      });
      const e = s.body({ x: 20, y: -8 }, { ...box(8, 8), friction: 0 }, {}, { vx: 200 });
      s.app.stepN(60);
      expect(s.log).toHaveLength(1);
      expect(s.log[0]).toMatchObject({ type: "begin", a: ground, b: e });
      s.app.stepN(60);
      expect(s.log).toHaveLength(2);
      expect(s.log[1]).toMatchObject({ type: "end", a: ground, b: e });
    });

    test("a one-way chain carries what falls on it and lets through what rises from below", () => {
      const s = scene();
      line(s, [-100, 0, -30, 0, 40, 0, 100, 0], false, { oneWay: true });
      const falling = s.body({ x: -50, y: -60 }, circle(8));
      const jumping = s.body({ x: 50, y: 40 }, box(8, 8), {}, { vy: -500 });
      // Only its upper half gets through, then it falls back.
      const weak = s.body({ x: 0, y: 40 }, box(8, 8), {}, { vy: -290 });
      let highest = 40;
      let weakest = 40;
      for (let i = 0; i < 180; i++) {
        s.app.step();
        highest = Math.min(highest, s.at(jumping).y);
        weakest = Math.min(weakest, s.at(weak).y);
      }
      expect(highest).toBeLessThan(-70);
      expect(Math.abs(s.at(falling).y + 8)).toBeLessThan(1);
      expect(Math.abs(s.at(jumping).y + 8)).toBeLessThan(1);
      expect(Math.abs(weakest)).toBeLessThan(6);
      expect(s.at(weak).y).toBeGreaterThan(200);
    });

    test("a chain moves with its kinematic body and is refused on a dynamic one", () => {
      const s = scene();
      const [ring] = chain([-50, 0, 50, 0, 50, 20, -50, 20], { closed: true });
      const lift = s.body({ x: 0, y: 0 }, ring!, { type: BodyType.Kinematic }, { vy: -60 });
      const e = s.body({ x: 0, y: -10 }, box(10, 10));
      s.app.stepN(60);
      expect(s.at(lift).y).toBeCloseTo(-60);
      expect(Math.abs(s.at(e).y + 70)).toBeLessThan(1);
      const broken = s.body({ x: 500, y: 0 }, ring!);
      expect(() => s.app.step()).toThrow(`entity ${broken}: a chain has no inside`);
    });

    test("chain refuses repeated points and splits long lines", () => {
      expect(() => chain([0, 0, 0, 0, 5, 5])).toThrow("points 0 and 1 are the same");
      expect(chain([0, 0, 5, 0, 5, 5], { closed: true })).toMatchObject([
        { shape: ShapeKind.Loop, vertexCount: 3 },
      ]);
      const pieces = chain(
        Array.from({ length: 24 }, (_, i) => i),
        { closed: false },
      );
      expect(pieces.map((p) => p.vertexCount)).toEqual([8, 8, 4]);
      expect(pieces[1]!.vertices).toEqual(
        [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23].slice(0, 16),
      );
    });
  });
}
