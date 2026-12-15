import { describe, expect, test } from "bun:test";
import { ChildOf, Transform2D } from "@takten/transform";

import { Collider2D } from "../components";
import type { Contract } from "./scene";
import { box, capsule, circle } from "../shapes";

export function queryTests({ scene }: Contract): void {
  describe("queries", () => {
    test("raycast returns the nearest hit with point, normal and fraction; raycastAll all of them in order", () => {
      const s = scene();
      const far = s.fixed({ x: 200, y: 0 }, box(10, 10));
      const near = s.fixed({ x: 100, y: 0 }, circle(10));
      const pill = s.fixed({ x: 150, y: 0 }, capsule(10, 5));
      s.fixed({ x: 100, y: 100 }, box(10, 10));
      const hit = s.physics.raycast(0, 0, 400, 0)!;
      expect(hit.entity).toBe(near);
      expect(hit.x).toBeCloseTo(90);
      expect(hit.y).toBeCloseTo(0);
      expect(hit.nx).toBeCloseTo(-1);
      expect(hit.fraction).toBeCloseTo(90 / 400);
      const all = s.physics.raycastAll(0, 0, 400, 0);
      expect(all.map((h) => h.entity)).toEqual([near, pill, far]);
      expect(all[1]!.x).toBeCloseTo(145);
      expect(all[2]!.x).toBeCloseTo(190);
      expect(s.physics.raycast(0, 50, 400, 50)).toBeNull();
      expect(s.physics.raycast(0, 0, 80, 0)).toBeNull();
      // A ray ending exactly on the surface reaches it.
      expect(s.physics.raycast(0, 0, 90, 0)).toMatchObject({ entity: near, fraction: 1 });
      expect(s.physics.raycast(190, 50, 190, 10)).toMatchObject({ entity: far, fraction: 1 });
    });

    test("raycast hits a slanted face at the exact place", () => {
      const s = scene();
      s.fixed({ x: 0, y: 0, rotation: Math.PI / 4 }, box(10, 10));
      const hit = s.physics.raycast(-100, -5, 100, -5)!;
      expect(hit.x).toBeCloseTo(-(Math.SQRT2 * 10 - 5), 4);
      expect(hit.nx).toBeCloseTo(-Math.SQRT1_2);
      expect(hit.ny).toBeCloseTo(-Math.SQRT1_2);
    });

    test("filters: layers, sensors, exclude, and one-way platforms only from above", () => {
      const s = scene();
      const a = s.fixed({ x: 50, y: 0 }, { ...box(5, 5), layer: 0b01 });
      const b = s.fixed({ x: 100, y: 0 }, { ...box(5, 5), layer: 0b10 });
      const zone = s.fixed({ x: 20, y: 0 }, { ...box(5, 5), isSensor: true, layer: 0b100 });
      expect(s.physics.raycast(0, 0, 200, 0)?.entity).toBe(a);
      expect(s.physics.raycast(0, 0, 200, 0, { layers: 0b10 })?.entity).toBe(b);
      expect(s.physics.raycast(0, 0, 200, 0, { exclude: a })?.entity).toBe(b);
      expect(s.physics.raycast(0, 0, 200, 0, { sensors: true })?.entity).toBe(zone);
      const shelf = s.fixed({ x: 0, y: 300 }, { ...box(50, 5), oneWay: true });
      expect(s.physics.raycast(0, 200, 0, 400)?.entity).toBe(shelf);
      expect(s.physics.raycast(0, 400, 0, 200)).toBeNull();
      expect(s.physics.raycast(0, 200, 0, 400, { oneWay: false })).toBeNull();
    });

    test("a ray starting inside a collider hits it at fraction 0", () => {
      const s = scene();
      const e = s.fixed({ x: 0, y: 0 }, box(10, 10));
      expect(s.physics.raycast(2, 0, 100, 0)).toMatchObject({ entity: e, fraction: 0 });
    });

    test("overlap queries report entities in slot order", () => {
      const s = scene();
      const first = s.fixed({ x: 30, y: 0 }, circle(10));
      const second = s.fixed({ x: 0, y: 0 }, box(10, 10));
      const third = s.fixed({ x: 0, y: 30 }, capsule(10, 5));
      expect(s.physics.overlapPoint(9, 9)).toEqual([second]);
      expect(s.physics.overlapPoint(11, 0)).toEqual([]);
      expect(s.physics.overlapCircle(0, 0, 21)).toEqual([first, second, third]);
      // The corner of the box reaches into the circle's bounds, but not into the circle.
      expect(s.physics.overlapCircle(17, 17, 9)).toEqual([]);
      expect(s.physics.overlapAabb(-5, 5, 15, 20)).toEqual([second, third]);
      expect(s.physics.overlapShape(box(40, 1), 0, 0, 0)).toEqual([first, second]);
      expect(s.physics.overlapShape(box(40, 1), 0, 0, Math.PI / 2)).toEqual([second, third]);
    });

    test("penetrations give the shortest way out", () => {
      const s = scene();
      const floor = s.fixed({ x: 0, y: 0 }, box(50, 10));
      const [p] = s.physics.penetrations(circle(5), 0, -12, 0);
      expect(p).toMatchObject({ entity: floor });
      expect(p!.ny).toBeCloseTo(-1);
      expect(p!.depth).toBeCloseTo(3);
    });

    test("a swept shape stops at the first collider, even one far thinner than the motion", () => {
      const s = scene();
      const wall = s.fixed({ x: 500, y: 0 }, box(0.5, 50));
      s.fixed({ x: 800, y: 0 }, box(50, 50));
      const hit = s.physics.castShape(circle(10), 0, 0, 0, 1000, 0)!;
      expect(hit.entity).toBe(wall);
      expect(hit.fraction).toBeCloseTo(0.4895, 4);
      expect(hit.x).toBeCloseTo(499.5);
      expect(hit.nx).toBeCloseTo(-1);
      expect(s.physics.castShape(box(5, 5), 0, 0, 0, 1000, 0, { margin: 2 })!.fraction).toBeCloseTo(
        0.4925,
      );
      expect(s.physics.castShape(circle(10), 0, 61, 0, 1000, 0)).toBeNull();
    });

    test("a shape touching a surface can slide along it and leave it, but not move into it", () => {
      const s = scene();
      const floor = s.fixed({ x: 0, y: 10 }, box(500, 10));
      const cast = (dx: number, dy: number) => s.physics.castShape(box(10, 10), 0, -10, 0, dx, dy);
      expect(cast(100, 0)).toBeNull();
      expect(cast(0, -100)).toBeNull();
      expect(cast(100, 1)).toMatchObject({ entity: floor, fraction: 0 });
    });

    test("an entity's own collider as the shape skips itself and follows its layer and mask", () => {
      const s = scene();
      const e = s.fixed({ x: 0, y: 0 }, { ...circle(5), offsetX: 10, layer: 2, mask: 4 });
      s.fixed({ x: 50, y: 0 }, box(5, 5));
      const wall = s.fixed({ x: 100, y: 0 }, { ...box(5, 5), layer: 4 });
      const hit = s.physics.castShape(e, 0, 0, 0, 100, 0)!;
      expect(hit.entity).toBe(wall);
      expect(hit.fraction).toBeCloseTo(0.8);
    });

    test("a compound cast breaks equal-distance hits by the hit entity's slot", () => {
      const s = scene();
      const body = s.body({ x: 0, y: 0 }, circle(5));
      const child = s.fixed({ x: 0, y: 30 }, circle(5));
      s.app.world.relate(child, ChildOf, body);
      const first = s.fixed({ x: 100, y: 30 }, box(5, 5));
      s.fixed({ x: 100, y: 0 }, box(5, 5));

      expect(s.physics.castShape(body, 0, 0, 0, 200, 0)).toMatchObject({
        entity: first,
        fraction: 0.45,
      });
      s.dispose();
    });

    test("queries see transforms, shapes and entities as they are now", () => {
      const s = scene();
      const world = s.app.world;
      const e = s.fixed({ x: 0, y: 0 }, circle(5));
      expect(s.physics.overlapPoint(0, 0)).toEqual([e]);
      world.set(e, Transform2D, { x: 1000 });
      expect(s.physics.overlapPoint(0, 0)).toEqual([]);
      expect(s.physics.overlapPoint(1000, 0)).toEqual([e]);
      world.set(e, Collider2D, { radius: 50 });
      expect(s.physics.overlapPoint(1040, 0)).toEqual([e]);
      const other = s.fixed({ x: 1000, y: 0 }, box(5, 5));
      expect(s.physics.overlapPoint(1000, 0)).toEqual([e, other]);
      world.destroyImmediate(e);
      expect(s.physics.overlapPoint(1000, 0)).toEqual([other]);
    });

    test("queries agree with a brute-force check over a crowded random scene", () => {
      const s = scene({ gravityY: 0 });
      const rng = s.app.world.rng;
      const range = (min: number, max: number) => min + rng.nextFloat() * (max - min);
      const circles = Array.from({ length: 300 }, () => {
        const c = { x: range(-600, 600), y: range(-600, 600), r: range(2, 30) };
        return { ...c, e: s.fixed(c, circle(c.r)) };
      });
      // Too large for the cells its neighbours ask for.
      const slab = s.fixed({ x: 0, y: 700 }, box(5000, 10));
      for (let i = 0; i < 200; i++) {
        const [x, y, r] = [range(-600, 600), range(-600, 600), range(1, 80)];
        expect(s.physics.overlapCircle(x, y, r)).toEqual(
          circles.filter((c) => (c.x - x) ** 2 + (c.y - y) ** 2 <= (c.r + r) ** 2).map((c) => c.e),
        );
        const [dx, dy] = [range(-900, 900), range(-600, 600)];
        const steps = circles
          .map((c) => {
            const [fx, fy] = [x - c.x, y - c.y];
            const a = dx * dx + dy * dy;
            const b = fx * dx + fy * dy;
            const q = fx * fx + fy * fy - (c.r + 5) ** 2;
            if (q <= 0) return { e: c.e, t: b < 0 ? 0 : Infinity };
            const disc = b * b - a * q;
            const t = disc < 0 ? Infinity : (-b - Math.sqrt(disc)) / a;
            return { e: c.e, t: t >= 0 && t <= 1 ? t : Infinity };
          })
          .concat({ e: slab, t: dy > 0 && (685 - y) / dy <= 1 ? (685 - y) / dy : Infinity })
          .sort((p, q) => p.t - q.t);
        const hit = s.physics.castShape(circle(5), x, y, 0, dx, dy);
        if (steps[0]!.t === Infinity) expect(hit).toBeNull();
        else expect(hit!.fraction).toBeCloseTo(steps[0]!.t, 4);
      }
    });

    test("debug shapes outline every collider", () => {
      const s = scene();
      s.fixed({ x: 10, y: 20 }, circle(5));
      s.body({ x: 0, y: 0 }, capsule(10, 5));
      s.fixed({ x: 0, y: 0 }, { ...box(3, 4), isSensor: true });
      const [ball, pill, zone] = s.physics.debugShapes();
      expect(ball).toMatchObject({ kind: "circle", x: 10, y: 20, radius: 5, type: "static" });
      expect(zone).toMatchObject({
        kind: "path",
        isSensor: true,
        points: [-3, -4, 3, -4, 3, 4, -3, 4],
      });
      expect(pill).toMatchObject({ kind: "path", type: "dynamic" });
      if (pill?.kind !== "path") throw new Error("a capsule is drawn as a path");
      const xs = pill.points.filter((_, i) => i % 2 === 0);
      const ys = pill.points.filter((_, i) => i % 2 === 1);
      expect([Math.min(...xs), Math.max(...xs)].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([
        -5, 5,
      ]);
      expect([Math.min(...ys), Math.max(...ys)].map((v) => Math.round(v * 1e6) / 1e6)).toEqual([
        -15, 15,
      ]);
    });
  });
}
