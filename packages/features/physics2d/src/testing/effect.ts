import { describe, expect, test } from "bun:test";
import type { ComponentInit, EntityId } from "@takten/ecs";
import { Transform2D } from "@takten/transform";

import { Area2D, AreaMode, gravityOn } from "../areas";
import { BodyType, RigidBody2D, SurfaceVelocity2D, Velocity2D } from "../components";
import { box, circle, type ColliderInit } from "../shapes";
import type { Contract, Place, Scene } from "./scene";

type AreaInit = ComponentInit<(typeof Area2D)["schema"]>;

export function effectTests({ scene, tolerances }: Contract): void {
  const addArea = (s: Scene, at: Place, shape: ColliderInit, init: AreaInit): EntityId => {
    const e = s.fixed(at, { ...shape, isSensor: true });
    s.app.world.add(e, Area2D, init);
    return e;
  };
  const asleep = (s: Scene, e: EntityId) => s.app.world.getField(e, RigidBody2D, "sleeping");

  describe("areas", () => {
    test("change the gravity of bodies inside, from the step they enter to the one they leave", () => {
      const s = scene({ gravityY: 600 });
      addArea(s, { x: 0, y: 0 }, box(50, 50), {
        gravityMode: AreaMode.Replace,
        gravityX: 300,
      });
      const inside = s.body({ x: 0, y: 0 }, circle(5), { gravityScale: 2 });
      const outside = s.body({ x: 0, y: 200 }, circle(5));
      s.app.step();
      expect(s.velocity(inside).vx).toBeCloseTo(10, tolerances.areaDigits);
      expect(s.velocity(inside).vy).toBe(0);
      expect(s.velocity(outside).vy).toBeCloseTo(10, tolerances.areaDigits);
      while (s.count("exit") === 0) s.app.step();
      const { vx } = s.velocity(inside);
      s.app.step();
      expect(s.velocity(inside).vx).toBe(vx);
      expect(s.velocity(inside).vy).toBeGreaterThan(0);
    });

    test("combine by priority as their modes say, also for a character", () => {
      const { Combine, CombineReplace, Off, Replace, ReplaceCombine } = AreaMode;
      // Gravity of the world is 100; the first area has the higher priority and 10, the second 1.
      for (const [first, second, expected] of [
        [Off, Off, 100],
        [Combine, Combine, 111],
        [CombineReplace, Combine, 10],
        [Combine, CombineReplace, 11],
        [Replace, Combine, 10],
        [Combine, Replace, 1],
        [Combine, ReplaceCombine, 101],
        [ReplaceCombine, Combine, 111],
      ] as const) {
        const s = scene({ gravityY: 100 });
        addArea(s, { x: 0, y: 0 }, box(50, 50), { gravityMode: second, gravityY: 1 });
        addArea(s, { x: 0, y: 0 }, box(50, 50), {
          gravityMode: first,
          gravityY: 10,
          priority: 1,
        });
        const body = s.body({ x: 0, y: 0 }, circle(5));
        const hero = s.body({ x: 20, y: 0 }, circle(5), { type: BodyType.Kinematic });
        expect(gravityOn(s.app, hero).y).toBe(expected);
        s.app.step();
        expect(s.velocity(body).vy * 60).toBeCloseTo(expected, tolerances.areaDigits);
      }
    });

    test("pull towards a point, weaker with the distance", () => {
      const s = scene({ gravityY: 0 });
      addArea(s, { x: 0, y: 0 }, circle(500), {
        gravityMode: AreaMode.Replace,
        toPoint: true,
        pull: 600,
        unitDistance: 100,
      });
      const near = s.body({ x: 100, y: 0 }, circle(5));
      const far = s.body({ x: 0, y: -200 }, circle(5));
      s.app.step();
      expect(s.velocity(near).vx).toBeCloseTo(-10, 1);
      expect(s.velocity(far).vy).toBeCloseTo(2.5, 1);
    });

    test("slow down what moves and turns in them, on top of its own damping", () => {
      const s = scene({ gravityY: 0 });
      addArea(s, { x: 0, y: 0 }, box(500, 50), {
        linearMode: AreaMode.Combine,
        linearDamping: 2,
        angularMode: AreaMode.Combine,
        angularDamping: 1,
      });
      const start = { vx: 100, angular: 4 };
      const both = s.body({ x: 0, y: 0 }, circle(5), { linearDamping: 1 }, start);
      const free = s.body({ x: 0, y: 200 }, circle(5), {}, start);
      s.app.stepN(60);
      expect(s.velocity(both).vx).toBeCloseTo(100 * Math.exp(-3), 0);
      expect(s.velocity(both).angular).toBeCloseTo(4 * Math.exp(-1), 1);
      expect(s.velocity(free)).toEqual({ vx: 100, vy: 0, angular: 4 });
    });

    const UP: AreaInit = { gravityMode: AreaMode.Replace, gravityY: -500 };
    /** A box asleep on the floor, inside of an area without effect. */
    const sleeper = () => {
      const s = scene();
      s.fixed({ x: 0, y: 10 }, box(200, 10));
      const area = addArea(s, { x: 0, y: -50 }, box(40, 60), {});
      const e = s.body({ x: 0, y: -10 }, box(10, 10));
      s.app.stepN(90);
      expect(asleep(s, e)).toBe(true);
      return { s, area, e };
    };

    test("wake up the bodies inside when they change, come, move there or go", () => {
      const changed = sleeper();
      changed.s.app.world.set(changed.area, Area2D, UP);
      changed.s.app.stepN(10);
      expect(changed.s.at(changed.e).y).toBeLessThan(-12);

      const come = sleeper();
      addArea(come.s, { x: 0, y: 0 }, box(40, 60), { ...UP, priority: 1 });
      come.s.app.stepN(10);
      expect(come.s.at(come.e).y).toBeLessThan(-12);

      const moved = sleeper();
      const wind = addArea(moved.s, { x: 500, y: 0 }, box(40, 60), UP);
      moved.s.app.stepN(10);
      expect(asleep(moved.s, moved.e)).toBe(true);
      moved.s.app.world.set(wind, Transform2D, { x: 10 });
      moved.s.app.stepN(10);
      expect(moved.s.at(moved.e).y).toBeLessThan(-12);

      // Held against the ceiling by the area alone.
      const s = scene();
      s.fixed({ x: 0, y: -110 }, box(200, 10));
      const lift = addArea(s, { x: 0, y: -50 }, box(40, 60), UP);
      const e = s.body({ x: 0, y: -90 }, box(10, 10));
      s.app.stepN(90);
      expect(asleep(s, e)).toBe(true);
      s.app.world.destroyImmediate(lift);
      s.app.stepN(10);
      expect(s.at(e).y).toBeGreaterThan(-88);
    });

    test("an ordinary sensor that moves over a sleeping body lets it sleep", () => {
      const { s, e } = sleeper();
      const sensor = s.body(
        { x: -100, y: -35 },
        { ...circle(20), isSensor: true },
        {
          type: BodyType.Kinematic,
        },
        { vx: 200 },
      );
      s.log = [];
      s.app.stepN(60);
      expect(s.log.map((ev) => ev.type)).toEqual(["enter", "exit"]);
      expect(s.at(sensor).x).toBeGreaterThan(50);
      expect(asleep(s, e)).toBe(true);
    });
  });

  describe("moving surfaces", () => {
    test("a belt brings a box up to its speed, not further, and stays where it is", () => {
      const s = scene();
      const belt = s.fixed({ x: 0, y: 10 }, box(2000, 10));
      s.app.world.add(belt, SurfaceVelocity2D, { vx: 100 });
      const e = s.body({ x: 0, y: -10 }, box(10, 10));
      for (let i = 0; i < 120; i++) {
        s.app.step();
        expect(s.velocity(e).vx).toBeLessThan(100 + tolerances.beltOvershoot);
      }
      expect(s.velocity(e).vx).toBeCloseTo(100, 0);
      expect(Math.abs(s.at(e).rotation)).toBeLessThan(0.01);
      expect(s.at(belt)).toMatchObject({ x: 0, y: 10 });
    });

    test("a sloped belt carries up, and a turning wheel throws", () => {
      const s = scene();
      const slope = s.fixed({ x: 0, y: 0, rotation: -0.3 }, { ...box(300, 10), friction: 1 });
      s.app.world.add(slope, SurfaceVelocity2D, { vx: 80 });
      const up = s.body({ x: 0, y: -22, rotation: -0.3 }, { ...box(8, 8), friction: 1 });
      const wheel = s.fixed({ x: 1000, y: 0 }, { ...circle(50), friction: 1 });
      s.app.world.add(wheel, SurfaceVelocity2D, { angular: 4 });
      const thrown = s.body({ x: 1000, y: -58 }, { ...box(8, 8), friction: 1 });
      s.app.stepN(90);
      expect(s.at(up).y).toBeLessThan(-40);
      expect(s.at(up).x).toBeGreaterThan(60);
      expect(s.at(thrown).x).toBeGreaterThan(1040);
    });

    test("bodies on a slow belt do not fall asleep, and one that starts wakes them", () => {
      const s = scene();
      const belt = s.fixed({ x: 0, y: 10 }, box(500, 10));
      const e = s.body({ x: 0, y: -10 }, box(10, 10));
      s.app.stepN(90);
      expect(asleep(s, e)).toBe(true);
      s.app.world.add(belt, SurfaceVelocity2D, { vx: 3 });
      s.app.stepN(180);
      expect(s.at(e).x).toBeCloseTo(9, 0);
      expect(s.app.world.get(e, Velocity2D).vx).toBeCloseTo(3, 1);
    });
  });
}
