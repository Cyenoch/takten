import { describe, expect, test } from "bun:test";
import { addTransform } from "@takten/transform";

import { BodyType, Collider2D, Physics2DSettings, RigidBody2D, Velocity2D } from "../components";
import type { Contract } from "./scene";
import { box, capsule, circle, polygon } from "../shapes";

export function bodyTests({ scene, tolerances }: Contract): void {
  describe("bodies", () => {
    test("a body without a collider follows gravity, gravityScale and its velocity", () => {
      const s = scene({ gravityY: 600 });
      const add = (gravityScale: number) => {
        const e = s.app.world.spawn();
        addTransform(s.app.world, e);
        s.app.world.add(e, RigidBody2D, { gravityScale });
        s.app.world.add(e, Velocity2D, { vx: 60 });
        return e;
      };
      const falling = add(1);
      const floating = add(0);
      s.app.stepN(60);
      expect(s.at(falling).x).toBeCloseTo(60);
      expect(Math.abs(s.at(falling).y - 300)).toBeLessThan(6);
      expect(s.velocity(falling).vy).toBeCloseTo(600);
      expect(s.at(floating).y).toBe(0);
    });

    test("paused physics goes on later as if nothing had been in between", () => {
      const run = (pause: number) => {
        const s = scene();
        s.fixed({ x: 0, y: 100 }, box(200, 20));
        const e = s.body({ x: 0, y: 0 }, { ...box(10, 10), restitution: 0.5 }, {}, { angular: 2 });
        const settings = s.app.world.resource(Physics2DSettings);
        s.app.stepN(27);
        const before = { ...s.at(e), ...s.velocity(e) };
        const events = s.log.length;
        settings.paused = true;
        s.app.stepN(pause);
        expect({ ...s.at(e), ...s.velocity(e) }).toEqual(before);
        expect(s.log).toHaveLength(events);
        settings.paused = false;
        s.app.stepN(60);
        return { ...s.at(e), ...s.velocity(e), log: s.log };
      };
      expect(run(20)).toEqual(run(0));
    });

    for (const [label, shape, bottom] of [
      ["circle", circle(10), 10],
      ["box", box(10, 10), 10],
      ["capsule", capsule(8, 6), 14],
      ["polygon", polygon([-12, 10, 0, -14, 12, 10]), 10],
    ] as const) {
      test(`a ${label} dropped on a box comes to rest on it, with one contact begin and no end`, () => {
        const s = scene();
        const floor = s.fixed({ x: 0, y: 100 }, box(200, 20));
        const e = s.body({ x: 0, y: 0 }, shape, { angularDamping: 1 });
        s.app.stepN(240);
        const rest = s.at(e);
        expect(Math.abs(rest.y + bottom - 80)).toBeLessThan(1);
        expect(Math.abs(rest.x)).toBeLessThan(1);
        expect(Math.abs(s.velocity(e).vy)).toBeLessThan(1);
        expect(s.log).toHaveLength(1);
        const begin = s.log[0]!;
        expect(begin).toMatchObject({ type: "begin", a: floor, b: e });
        expect(begin.ny).toBeCloseTo(-1);
        expect(Math.abs(begin.y - 80)).toBeLessThan(2);
      });
    }

    test("a stack of boxes stands still", () => {
      const s = scene();
      s.fixed({ x: 0, y: 10 }, box(200, 10));
      const boxes = Array.from({ length: 8 }, (_, i) =>
        s.body({ x: 0, y: -10 - 20 * i }, box(10, 10)),
      );
      s.app.stepN(600);
      boxes.forEach((e, i) => {
        expect(Math.abs(s.at(e).x)).toBeLessThan(1);
        expect(Math.abs(s.at(e).y - (-10 - 20 * i))).toBeLessThan(2);
        expect(Math.abs(s.at(e).rotation)).toBeLessThan(0.02);
      });
    });

    test("restitution decides how high a ball bounces", () => {
      const s = scene();
      s.fixed({ x: 0, y: 220 }, box(500, 20));
      const restitutions = [0, 0.5, 1];
      const balls = restitutions.map((restitution, i) =>
        s.body({ x: i * 50, y: 0 }, { ...circle(10), restitution }),
      );
      const peaks = balls.map(() => 190);
      const landed = balls.map(() => false);
      for (let i = 0; i < 80; i++) {
        s.app.step();
        balls.forEach((e, k) => {
          if (s.velocity(e).vy < 0) landed[k] = true;
          if (landed[k]) peaks[k] = Math.min(peaks[k]!, s.at(e).y);
        });
      }
      // Dropped from 190 px: e² of that height comes back.
      expect(190 - peaks[0]!).toBeLessThan(2);
      expect(Math.abs(190 - peaks[1]! - 47.5)).toBeLessThan(12);
      expect(190 - peaks[2]!).toBeGreaterThan(165);
      expect(190 - peaks[2]!).toBeLessThan(205);
    });

    test("friction stops a sliding box, and a box without friction keeps sliding", () => {
      const s = scene();
      s.fixed({ x: 0, y: 10 }, { ...box(2000, 10), friction: 1 });
      const rough = s.body({ x: 0, y: -10 }, { ...box(10, 10), friction: 0.25 }, {}, { vx: 200 });
      const smooth = s.body(
        { x: 0, y: -40 },
        { ...box(10, 10), friction: 0, layer: 2 },
        {},
        { vx: 200 },
      );
      s.app.world.set(rough, Collider2D, { mask: 1 });
      s.app.stepN(90);
      // v² / 2µg with µ = sqrt(0.25 * 1).
      expect(Math.abs(s.at(rough).x - 200 ** 2 / (2 * 0.5 * 980))).toBeLessThan(6);
      expect(Math.abs(s.velocity(rough).vx)).toBeLessThan(1);
      expect(s.velocity(smooth).vx).toBeCloseTo(200, 0);
    });

    for (const speed of [150, 900]) {
      test(`sliding at ${speed} px/s over a row of tiles does not catch on the edges between them`, () => {
        for (const shape of [box(8, 8), circle(8)]) {
          const s = scene();
          for (let i = 0; i < 80; i++) s.fixed({ x: i * 16, y: 8 }, { ...box(8, 8), friction: 0 });
          const e = s.body({ x: 20, y: -8 }, { ...shape, friction: 0 }, {}, { vx: speed });
          s.app.stepN(60);
          expect(Math.abs(s.at(e).x - 20 - speed)).toBeLessThan(1);
          expect(Math.abs(s.at(e).y + 8)).toBeLessThan(0.5);
        }
      });
    }

    test("what tumbles onto two layers of tiles never sinks in between them", () => {
      for (const shape of [box(6, 6), polygon([-10, 6, 0, -11, 12, 8])]) {
        for (let i = 0; i < 20; i++) {
          const s = scene();
          for (let k = 0; k < 40; k++) {
            s.fixed({ x: (k % 20) * 16 - 152, y: k < 20 ? 8 : 24 }, box(8, 8));
          }
          const at = { x: i * 1.7 - 16, y: -45, rotation: i };
          const e = s.body(at, shape, {}, { vx: i * 6 - 60, angular: 4 - i * 0.4 });
          for (let step = 0; step < 120; step++) {
            s.app.step();
            expect(s.at(e).y).toBeLessThan(0);
          }
        }
      }
    });

    test("a wall standing on the tiles still stops the body", () => {
      const s = scene();
      for (let i = 0; i < 40; i++) s.fixed({ x: i * 16, y: 8 }, box(8, 8));
      s.fixed({ x: 312, y: -8 }, box(8, 8));
      const e = s.body({ x: 20, y: -8 }, { ...box(8, 8), friction: 0 }, {}, { vx: 900 });
      s.app.stepN(60);
      // A rebound below 1% of the speed is fine.
      expect(Math.abs(s.at(e).x - 296)).toBeLessThan(3);
    });

    test("an off-centre hit spins a body unless its rotation is fixed", () => {
      const s = scene({ gravityY: 0 });
      const bodies = [false, true].map((fixedRotation, i) => {
        const e = s.body({ x: 0, y: 200 * i }, box(20, 20), { fixedRotation });
        s.body({ x: -80, y: 200 * i - 15 }, circle(5), {}, { vx: 300 });
        return e;
      });
      s.app.stepN(30);
      expect(Math.abs(s.velocity(bodies[0]!).angular)).toBeGreaterThan(0.1);
      expect(s.at(bodies[1]!).rotation).toBe(0);
      expect(s.velocity(bodies[1]!).vx).toBeGreaterThan(1);
    });

    test("fixing rotation discards spin but preserves linear motion, even after unlocking", () => {
      const s = scene({ gravityY: 0 });
      const e = s.body({ x: 0, y: 0 }, box(10, 10), {}, { vx: 60, angular: 3 });
      s.app.stepN(5);
      const angle = s.at(e).rotation;
      expect(angle).toBeCloseTo(0.25);
      s.app.world.set(e, RigidBody2D, { fixedRotation: true });
      s.app.stepN(40);
      expect(s.at(e).rotation).toBeCloseTo(angle, 5);
      expect(s.velocity(e).angular).toBe(0);
      s.app.world.set(e, RigidBody2D, { fixedRotation: false });
      s.app.stepN(15);
      expect(s.at(e).rotation).toBeCloseTo(angle, 5);
      expect(s.at(e).x).toBeCloseTo(60);
    });

    test("a body spins as its velocity says once its rotation is free, and without a solid collider too", () => {
      const s = scene({ gravityY: 0 });
      const freed = s.body({ x: 0, y: 0 }, box(10, 10), { fixedRotation: true }, { angular: 3 });
      const bare = s.body({ x: 100, y: 0 }, null, {}, { angular: 3 });
      const sensor = s.body({ x: 200, y: 0 }, { ...box(5, 5), isSensor: true }, {}, { angular: 3 });
      s.app.step();
      expect(s.velocity(freed).angular).toBe(0);
      s.app.world.set(freed, Velocity2D, { angular: 5 });
      s.app.step();
      expect(s.at(freed).rotation).toBe(0);
      expect(s.velocity(freed).angular).toBe(0);
      s.app.world.set(freed, RigidBody2D, { fixedRotation: false });
      s.app.world.set(freed, Velocity2D, { angular: 3 });
      s.app.stepN(58);
      expect(s.at(freed).rotation).toBeCloseTo((3 * 58) / 60, 2);
      expect(s.at(bare).rotation).toBeCloseTo(3, 2);
      expect(s.at(sensor).rotation).toBeCloseTo(3, 2);
    });

    test("bodies that touch can disappear in the same step, and what they held up falls", () => {
      for (const order of [
        [0, 1],
        [1, 0],
      ]) {
        const s = scene();
        s.fixed({ x: 0, y: 10 }, box(200, 10));
        const boxes = [0, 1, 2].map((i) => s.body({ x: 0, y: -8 - 16 * i }, box(8, 8)));
        s.app.stepN(30);
        for (const i of order) s.app.world.destroyImmediate(boxes[i]!);
        s.app.stepN(60);
        expect(Math.abs(s.at(boxes[2]!).y + 8)).toBeLessThan(0.5);
        expect(s.count("end")).toBe(3);
      }
    });

    test("an equal-mass head-on elastic hit passes the velocity on", () => {
      const s = scene({ gravityY: 0 });
      const a = s.body({ x: 0, y: 0 }, { ...circle(10), restitution: 1 }, {}, { vx: 300 });
      const b = s.body({ x: 60, y: 0 }, { ...circle(10), restitution: 1 });
      s.app.stepN(20);
      expect(Math.abs(s.velocity(a).vx)).toBeLessThan(5);
      expect(Math.abs(s.velocity(b).vx - 300)).toBeLessThan(5);
    });

    test("a kinematic body pushes a dynamic one and is not slowed down", () => {
      const s = scene({ gravityY: 0 });
      const pusher = s.body({ x: 0, y: 0 }, box(10, 10), { type: BodyType.Kinematic }, { vx: 60 });
      const e = s.body({ x: 30, y: 0 }, { ...box(10, 10), density: 100 });
      s.app.stepN(60);
      expect(s.at(pusher).x).toBeCloseTo(60);
      expect(s.at(e).x).toBeGreaterThan(78);
    });

    test("a fast body does not pass through a thin static wall", () => {
      const s = scene({ gravityY: 0 });
      s.fixed({ x: 100, y: 0 }, box(1, 50));
      const e = s.body({ x: 0, y: 0 }, circle(4), {}, { vx: 6000 });
      s.app.stepN(30);
      expect(s.at(e).x).toBeLessThan(96);
      expect(s.count("begin")).toBe(1);
    });

    test("a bullet does not pass through a thin body moving towards it", () => {
      const s = scene({ gravityY: 0 });
      const plate = s.body({ x: 205, y: 0 }, { ...box(1, 50), density: 50 }, {}, { vx: -300 });
      const e = s.body({ x: 0, y: 0 }, circle(4), { bullet: true }, { vx: 6000 });
      s.app.stepN(20);
      expect(s.at(e).x).toBeLessThan(s.at(plate).x);
      expect(s.count("begin")).toBe(1);
    });

    test("a resting bullet is not jumped over by a fast thin body", () => {
      const s = scene({ gravityY: 0 });
      const plate = s.body({ x: -150, y: 0 }, box(1, 50), {}, { vx: 6000 });
      const e = s.body({ x: 0, y: 0 }, circle(4), { bullet: true });
      s.app.stepN(20);
      expect(s.at(e).x).toBeGreaterThan(s.at(plate).x);
      expect(s.count("begin")).toBe(1);
    });

    test("colliders whose layers and masks do not match ignore each other", () => {
      const s = scene();
      s.fixed({ x: 0, y: 100 }, { ...box(200, 10), layer: 0b01 });
      const blocked = s.body({ x: 0, y: 0 }, { ...circle(10), layer: 0b10, mask: 0b01 });
      const through = s.body({ x: 50, y: 0 }, { ...circle(10), layer: 0b10, mask: 0b10 });
      s.app.stepN(120);
      expect(s.at(blocked).y).toBeLessThan(81);
      expect(s.at(through).y).toBeGreaterThan(200);
    });

    test("a one-way platform carries what falls on it and lets through what rises from below", () => {
      const s = scene();
      s.fixed({ x: 0, y: 0 }, { ...box(100, 5), oneWay: true });
      const falling = s.body({ x: -50, y: -60 }, circle(8));
      const jumping = s.body({ x: 50, y: 40 }, circle(8), {}, { vy: -500 });
      let highest = 40;
      for (let i = 0; i < 180; i++) {
        s.app.step();
        highest = Math.min(highest, s.at(jumping).y);
      }
      expect(highest).toBeLessThan(-70);
      expect(Math.abs(s.at(falling).y + 13)).toBeLessThan(1);
      expect(Math.abs(s.at(jumping).y + 13)).toBeLessThan(1);
    });

    test("a box that lands flat bounces up without spin, hardly drifts and comes to rest", () => {
      for (const [i, restitution] of [0, 0.2, 0.8].entries()) {
        const s = scene();
        s.fixed({ x: 0, y: 200 }, { ...box(300, 10), friction: 0.6 });
        const e = s.body({ x: 0, y: 0 }, { ...box(16, 16), restitution, friction: 0.6 });
        for (let step = 0; step < 400; step++) {
          s.app.step();
          expect(Math.abs(s.at(e).x)).toBeLessThan(tolerances.landingDrift[i]!);
          expect(Math.abs(s.at(e).rotation)).toBeLessThan(tolerances.landingTurn);
        }
        expect(Math.abs(s.at(e).y - 174)).toBeLessThan(0.5);
      }
    });

    test("impulses and forces change the velocity by impulse / mass, and spin when applied off centre", () => {
      const s = scene({ gravityY: 0 });
      const a = s.body({ x: 0, y: 0 }, box(10, 10), { mass: 2 });
      const b = s.body({ x: 100, y: 0 }, box(10, 10), { mass: 2 });
      const wall = s.fixed({ x: 300, y: 0 }, box(10, 10));
      s.physics.applyImpulse(a, 20, 0);
      expect(s.velocity(a)).toEqual({ vx: 10, vy: 0, angular: 0 });
      s.physics.applyImpulse(b, 0, 20, 110, 0);
      expect(s.velocity(b).vy).toBeCloseTo(10);
      // I = m (w² + h²) / 12 = 2 * 800 / 12.
      expect(s.velocity(b).angular).toBeCloseTo((10 * 20) / ((2 * 800) / 12));
      for (let i = 0; i < 60; i++) {
        s.physics.applyForce(a, 2 * 30, 0);
        s.app.step();
      }
      expect(s.velocity(a).vx).toBeCloseTo(40);
      expect(() => s.physics.applyImpulse(wall, 1, 0)).toThrow("RigidBody2D");
    });

    test("invalid bodies and shapes are rejected with the entity and the reason", () => {
      const lacksVelocity = scene();
      const e = lacksVelocity.fixed({ x: 0, y: 0 }, circle(5));
      lacksVelocity.app.world.add(e, RigidBody2D);
      expect(() => lacksVelocity.app.step()).toThrow(`${e} has RigidBody2D but no Velocity2D`);

      const concave = scene();
      const dent = concave.fixed({ x: 0, y: 0 }, polygon([0, 0, 10, 0, 2, 2, 0, 10]));
      expect(() => concave.app.step()).toThrow(
        `entity ${dent}: polygon vertices must form a convex`,
      );
      expect(() => polygon([0, 0, 1, 0])).toThrow("3 to 8");
    });
  });
}
