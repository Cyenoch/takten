import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { Transform2D } from "@takten/transform";

import { BodyType, Collider2D, Physics2DSettings, RigidBody2D, Velocity2D } from "../components";
import { box, circle, polygon } from "../shapes";
import type { Contract, Scene } from "./scene";

const asleep = (s: Scene, e: EntityId) => s.app.world.getField(e, RigidBody2D, "sleeping");

export function sleepTests({ scene }: Contract): void {
  /** Three boxes at rest on a floor at y = 0, asleep. */
  const stack = () => {
    const s = scene();
    const floor = s.fixed({ x: 0, y: 10 }, box(200, 10));
    const boxes = [0, 1, 2].map((i) => s.body({ x: 0, y: -10 - 20 * i }, box(10, 10)));
    s.app.stepN(90);
    expect(boxes.map((e) => asleep(s, e))).toEqual([true, true, true]);
    s.log = [];
    return { s, floor, boxes, top: boxes[2]! };
  };

  describe("sleeping", () => {
    test("bodies at rest fall asleep as a group and then stay exactly where they are", () => {
      const s = scene();
      s.fixed({ x: 0, y: 10 }, box(200, 10));
      const boxes = [0, 1].map((i) => s.body({ x: 0, y: -10 - 20 * i }, box(10, 10)));
      const spinner = s.body({ x: 0, y: -200 }, circle(5), { gravityScale: 0 }, { angular: 3 });
      let steps = 0;
      while (!asleep(s, boxes[0]!) && steps < 120) {
        s.app.step();
        steps++;
        expect(asleep(s, boxes[1]!)).toBe(asleep(s, boxes[0]!));
      }
      expect(steps).toBeGreaterThanOrEqual(30);
      expect(steps).toBeLessThan(60);
      const before = boxes.map((e) => s.at(e));
      s.app.stepN(120);
      expect(boxes.map((e) => s.at(e))).toEqual(before);
      expect(s.velocity(boxes[0]!)).toEqual({ vx: 0, vy: 0, angular: 0 });
      expect(asleep(s, spinner)).toBe(false);
      expect(s.log.map((ev) => ev.type)).toEqual(["begin", "begin"]);
    });

    for (const [label, shape] of [
      ["boxes", box(8, 8)],
      ["triangles", polygon([-9, 6, 0, -9, 9, 6])],
      ["circles", circle(8)],
    ] as const) {
      test(`a heap of ${label} comes to rest`, () => {
        const s = scene();
        s.fixed({ x: 0, y: 210 }, box(200, 10));
        s.fixed({ x: -160, y: 0 }, box(10, 400));
        s.fixed({ x: 160, y: 0 }, box(10, 400));
        const heap = Array.from({ length: 100 }, (_, i) =>
          s.body({ x: ((i * 37) % 280) - 140, y: 180 - i * 4, rotation: (i * 0.7) % 3 }, shape),
        );
        s.app.stepN(600);
        expect(heap.filter((e) => !asleep(s, e))).toEqual([]);
      });
    }

    test("canSleep keeps the whole group awake, sleepTime 0 everything", () => {
      const s = scene();
      s.fixed({ x: 0, y: 10 }, box(200, 10));
      const restless = s.body({ x: 0, y: -10 }, box(10, 10), { canSleep: false });
      const onTop = s.body({ x: 0, y: -30 }, box(10, 10));
      const other = s.body({ x: 100, y: -10 }, box(10, 10));
      s.app.stepN(120);
      expect([restless, onTop, other].map((e) => asleep(s, e))).toEqual([false, false, true]);
      s.app.world.resource(Physics2DSettings).sleepTime = 0;
      s.app.stepN(60);
      expect(asleep(s, other)).toBe(false);
    });

    const CAUSES: readonly (readonly [
      string,
      (w: ReturnType<typeof stack>) => void,
      "falls" | "moves",
    ])[] = [
      ["an impulse", ({ s, top }) => s.physics.applyImpulse(top, 40000, 0), "moves"],
      [
        "a write to the velocity",
        ({ s, top }) => s.app.world.set(top, Velocity2D, { vx: 100 }),
        "moves",
      ],
      [
        "a body hitting it",
        ({ s }) => void s.body({ x: -40, y: -50 }, circle(8), {}, { vx: 400 }),
        "moves",
      ],
      [
        "a write to the transform",
        ({ s, top }) => s.app.world.mutate(top, Transform2D, (t) => void (t.x += 60)),
        "moves",
      ],
      [
        "a kinematic body moving into it",
        ({ s }) =>
          void s.body({ x: -40, y: -50 }, box(10, 8), { type: BodyType.Kinematic }, { vx: 80 }),
        "moves",
      ],
      [
        "a static collider placed into it",
        ({ s }) => void s.fixed({ x: -16, y: -50 }, box(10, 8)),
        "moves",
      ],
      [
        "its support being destroyed",
        ({ s, floor }) => void s.app.world.destroyImmediate(floor),
        "falls",
      ],
      [
        "its support moving away",
        ({ s, floor }) => s.app.world.set(floor, Transform2D, { x: 900 }),
        "falls",
      ],
      [
        "its support losing its collider",
        ({ s, floor }) => void s.app.world.remove(floor, Collider2D),
        "falls",
      ],
      [
        "its support changing its mask",
        ({ s, floor }) => s.app.world.set(floor, Collider2D, { mask: 2 }),
        "falls",
      ],
      [
        "its support becoming a sensor",
        ({ s, floor }) => s.app.world.set(floor, Collider2D, { isSensor: true }),
        "falls",
      ],
      [
        "gravity changing",
        ({ s }) => void (s.app.world.resource(Physics2DSettings).gravityX = 2000),
        "moves",
      ],
    ];
    for (const [cause, act, effect] of CAUSES) {
      test(`${cause} wakes the stack`, () => {
        const world = stack();
        const { s, boxes } = world;
        const before = boxes.map((e) => s.at(e));
        act(world);
        s.app.stepN(20);
        expect(boxes.map((e) => asleep(s, e))).toEqual([false, false, false]);
        if (effect === "falls") {
          boxes.forEach((e, i) => expect(s.at(e).y - before[i]!.y).toBeGreaterThan(40));
        } else {
          expect(Math.abs(s.at(boxes[2]!).x - before[2]!.x)).toBeGreaterThan(1);
        }
      });
    }

    test("the lowest box being destroyed lets the others fall, with its contacts ended once", () => {
      const { s, floor, boxes } = stack();
      s.app.world.destroyImmediate(boxes[0]!);
      s.app.stepN(60);
      expect(Math.abs(s.at(boxes[1]!).y + 10)).toBeLessThan(1);
      expect(s.log.filter((ev) => ev.type === "end")).toMatchObject([
        { a: floor, b: boxes[0] },
        { a: boxes[0], b: boxes[1] },
      ]);
    });

    test("sensors see sleeping bodies, and neither they nor distant changes wake them", () => {
      const { s, boxes, top } = stack();
      const zone = s.body(
        { x: -100, y: -50 },
        { ...box(10, 5), isSensor: true },
        { type: BodyType.Kinematic },
        { vx: 120 },
      );
      const far = s.fixed({ x: 400, y: -100 }, box(5, 5));
      for (let i = 0; i < 120; i++) {
        s.app.world.mutate(far, Transform2D, (t) => void (t.y += 0.5));
        s.app.step();
        expect(boxes.map((e) => asleep(s, e))).toEqual([true, true, true]);
      }
      expect(s.log).toHaveLength(2);
      expect(s.log[0]).toMatchObject({ type: "enter", sensor: zone, other: top });
      expect(s.log[1]).toMatchObject({ type: "exit", sensor: zone, other: top });
    });

    test("bodies created asleep hang in the air until something hits them", () => {
      const s = scene();
      s.fixed({ x: 0, y: 110 }, box(200, 10));
      const hanging = s.body({ x: 0, y: 0 }, box(10, 10), { sleeping: true });
      const below = s.body({ x: 0, y: 20 }, box(10, 10), { sleeping: true });
      s.app.stepN(60);
      expect([s.at(hanging).y, s.at(below).y]).toEqual([0, 20]);
      s.body({ x: 4, y: -60 }, circle(5));
      s.app.stepN(120);
      expect(Math.abs(s.at(below).y - 90)).toBeLessThan(1);
      expect(s.at(hanging).y).toBeGreaterThan(60);
    });

    test("a body moved in the very step after it fell asleep does not hang in the air", () => {
      const s = scene();
      s.fixed({ x: 0, y: 10 }, box(200, 10));
      const e = s.body({ x: 0, y: -10 }, box(10, 10));
      while (!asleep(s, e)) s.app.step();
      s.app.world.set(e, Transform2D, { y: -100 });
      s.app.stepN(60);
      expect(Math.abs(s.at(e).y + 10)).toBeLessThan(1);
    });

    test("a body on a slow platform is carried the whole way", () => {
      const s = scene();
      const lift = s.body({ x: 0, y: 10 }, box(50, 10), { type: BodyType.Kinematic }, { vx: 3 });
      const e = s.body({ x: 0, y: -10 }, { ...box(10, 10), friction: 1 });
      s.app.stepN(600);
      expect(s.at(lift).x).toBeCloseTo(30);
      expect(Math.abs(s.at(e).x - 30)).toBeLessThan(1);
    });
  });
}
