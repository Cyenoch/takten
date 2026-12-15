import { describe, expect, test } from "bun:test";

import { Collider2D, RigidBody2D, Velocity2D } from "../components";
import { ContactBegin2D } from "../events";
import type { Contract } from "./scene";
import { attachColliders, box, chain, circle } from "../shapes";

export function eventTests({ scene }: Contract): void {
  describe("events", () => {
    test("systems later in the same step see the events too, and the next step does not", () => {
      const seen: number[] = [];
      const s = scene({ gravityY: 0 }, (app) => {
        expect(app.world.events.count(ContactBegin2D)).toBe(0);
      });
      s.fixed({ x: 50, y: 0 }, box(10, 50));
      s.body({ x: 0, y: 0 }, circle(10), {}, { vx: 300 });
      s.afterPhysics = (app) =>
        app.world.events.peek(ContactBegin2D, () => seen.push(app.stepIndex));
      s.app.stepN(30);
      expect(seen).toHaveLength(1);
      expect(s.count("begin")).toBe(1);
      // The contact is still there, and nothing undelivered blocks a snapshot.
      expect(() => s.app.world.snapshot()).not.toThrow();
    });

    test("contact end fires once when the bodies part", () => {
      const s = scene({ gravityY: 0 });
      const wall = s.fixed({ x: 50, y: 0 }, box(10, 50));
      const e = s.body({ x: 0, y: 0 }, { ...circle(10), restitution: 1 }, {}, { vx: 300 });
      s.app.stepN(30);
      expect(s.log.map((ev) => ev.type)).toEqual(["begin", "end"]);
      expect(s.log[0]).toMatchObject({ a: wall, b: e });
      expect(s.log[0]!.nx).toBeCloseTo(-1);
      expect(s.log[1]).toMatchObject({ a: wall, b: e });
    });

    test("a sensor reports enter and exit once each, with both entities, and blocks nothing", () => {
      const s = scene({ gravityY: 0 });
      const zone = s.fixed({ x: 100, y: 0 }, { ...box(20, 20), isSensor: true });
      const e = s.body({ x: 0, y: 0 }, circle(5), {}, { vx: 120 });
      s.app.stepN(60);
      expect(s.log).toHaveLength(1);
      expect(s.log[0]).toMatchObject({ type: "enter", sensor: zone, other: e });
      expect(s.log[0]!.nx).toBeCloseTo(-1);
      s.app.stepN(60);
      expect(s.log).toHaveLength(2);
      expect(s.log[1]).toMatchObject({ type: "exit", sensor: zone, other: e });
      expect(s.at(e).x).toBeCloseTo(240);
    });

    test("destroying an entity ends its contacts and overlaps, also when its slot is reused at once", () => {
      const s = scene();
      const floor = s.fixed({ x: 0, y: 20 }, box(100, 10));
      const e = s.body({ x: 0, y: 0 }, circle(10));
      s.app.stepN(5);
      expect(s.count("begin")).toBe(1);
      s.app.world.destroyImmediate(e);
      const next = s.body({ x: 0, y: 0 }, circle(10));
      s.app.stepN(2);
      expect(s.log).toHaveLength(3);
      expect(s.log.find((ev) => ev.type === "end")).toMatchObject({ a: floor, b: e });
      expect(s.log.findLast((ev) => ev.type === "begin")).toMatchObject({ a: floor, b: next });
    });

    test("a contact with a body that falls asleep a hair away still ends", () => {
      for (let i = 0; i < 20; i++) {
        const s = scene({ gravityY: 0 });
        const { world } = s.app;
        s.fixed({ x: 50, y: 0 }, box(10, 50));
        const e = s.body({ x: i * 0.2, y: 0 }, circle(10), {}, { vx: 110 });
        while (s.count("begin") === 0) s.app.step();
        world.set(e, Velocity2D, { vx: 0 });
        world.set(e, RigidBody2D, { sleeping: true });
        s.app.stepN(3);
        world.destroyImmediate(e);
        s.app.step();
        expect(s.log.map((ev) => ev.type)).toEqual(["begin", "end"]);
      }
    });

    test("in a pile that falls asleep, turns into sensors and goes away, each begin has one end", () => {
      const s = scene();
      const { world } = s.app;
      const ground = s.fixed({ x: 0, y: 0 }, { ...circle(1), layer: 0 });
      attachColliders(
        world,
        ground,
        chain([-150, -200, -150, 0, -60, 10, 0, 0, 60, 10, 150, -200]),
      );
      const bodies = Array.from({ length: 24 }, (_, i) =>
        s.body(
          { x: (i % 6) * 30 - 75, y: -30 - 24 * Math.floor(i / 6), rotation: i },
          i % 2 === 0 ? box(9, 6) : circle(8),
        ),
      );
      s.app.stepN(60);
      const open = new Set<string>();
      const follow = () => {
        for (const ev of s.log) {
          const starts = ev.type === "begin" || ev.type === "enter";
          const pair =
            "sensor" in ev ? `sensor ${ev.sensor} ${ev.other}` : `contact ${ev.a} ${ev.b}`;
          expect({ pair, starts, isOpen: open.has(pair) }).toEqual({
            pair,
            starts,
            isOpen: !starts,
          });
          if (starts) open.add(pair);
          else open.delete(pair);
        }
        s.log = [];
      };
      follow();
      for (const [i, body] of bodies.entries()) {
        if (i % 3 === 0) world.set(body, Velocity2D, { vx: 0, vy: 0, angular: 0 });
        if (i % 3 === 0) world.set(body, RigidBody2D, { sleeping: true });
        s.app.stepN(4);
        follow();
      }
      for (const [i, body] of bodies.entries()) {
        if (i % 3 === 1) world.set(body, Collider2D, { isSensor: true });
        if (i % 3 === 2) world.remove(body, RigidBody2D);
        s.app.step();
        follow();
      }
      expect([...open].some((pair) => pair.startsWith("sensor"))).toBe(true);
      for (const body of bodies) world.destroyImmediate(body);
      s.app.step();
      follow();
      expect([...open]).toEqual([]);
    });
  });
}
