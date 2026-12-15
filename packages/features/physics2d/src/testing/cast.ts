import { describe, expect, test } from "bun:test";
import { isNullEntity } from "@takten/ecs";
import { ChildOf, Transform2D, addTransform } from "@takten/transform";

import { RayCast2D, ShapeCast2D, updateRayCast } from "../casts";
import { RigidBody2D } from "../components";
import { box, circle } from "../shapes";
import type { Contract } from "./scene";

export function castTests({ scene }: Contract): void {
  describe("cast components", () => {
    test("a ray on a child turns and moves with its body, ignores it, and sees where physics left things", () => {
      const s = scene({ gravityY: 0 });
      const world = s.app.world;
      const body = s.body({ x: 0, y: 0 }, box(10, 10), {}, { vx: 60 });
      const eye = world.spawn();
      addTransform(world, eye, { x: 5, y: 0 });
      world.relate(eye, ChildOf, body);
      world.add(eye, RayCast2D, { targetX: 100 });
      const wall = s.fixed({ x: 210, y: 0 }, box(10, 50));
      const ray = () => world.get(eye, RayCast2D);
      s.app.step();
      expect(ray()).toMatchObject({ hit: false, fraction: 1 });
      expect(isNullEntity(ray().entity)).toBe(true);
      s.app.stepN(119);
      expect(ray()).toMatchObject({ hit: true, entity: wall, body: wall, nx: -1 });
      expect(ray().x).toBeCloseTo(200, 3);
      expect(ray().fraction).toBeCloseTo((200 - 5 - s.at(body).x) / 100, 3);
      // Turned by a quarter it looks down.
      const below = s.fixed({ x: s.at(body).x, y: 60 }, circle(10));
      world.mutate(body, Transform2D, (t) => void (t.rotation = Math.PI / 2));
      expect(ray().entity).toBe(wall);
      updateRayCast(s.app, eye);
      expect(ray().entity).toBe(below);
      expect(ray().y).toBeCloseTo(50, 1);
    });

    test("a ray follows its layers, sees sensors and its own body on request, and rests while disabled", () => {
      const s = scene({ gravityY: 0 });
      const world = s.app.world;
      const body = s.body({ x: 0, y: 0 }, null);
      world.add(body, RayCast2D, { targetX: 100, layers: 2 });
      const arm = s.fixed({ x: 10, y: 0 }, { ...circle(2), layer: 2 });
      world.relate(arm, ChildOf, body);
      const sensor = s.fixed({ x: 30, y: 0 }, { ...circle(2), layer: 2, isSensor: true });
      s.fixed({ x: 50, y: 0 }, circle(2));
      const far = s.fixed({ x: 70, y: 0 }, { ...circle(2), layer: 2 });
      const seen = (change: object) => {
        world.set(body, RayCast2D, change);
        s.app.step();
        return world.get(body, RayCast2D).entity;
      };
      expect(seen({})).toBe(far);
      expect(seen({ sensors: true })).toBe(sensor);
      expect(seen({ hitOwnBody: true })).toBe(arm);
      expect(seen({ enabled: false, hitOwnBody: false })).toBe(arm);
    });

    test("a shape cast lists what is in its way, the nearest first", () => {
      const s = scene({ gravityY: 0 });
      const world = s.app.world;
      const caster = world.spawn();
      addTransform(world, caster, { x: 0, y: 0 });
      world.add(caster, ShapeCast2D, { ...circle(10), targetX: 100, margin: 1 });
      // Beside the line of a ray, in the way of the circle.
      const far = s.fixed({ x: 80, y: -12 }, box(5, 5));
      const near = s.body({ x: 50, y: 12 }, box(5, 5));
      s.app.step();
      const cast = world.get(caster, ShapeCast2D);
      expect(cast.hits).toBe(2);
      expect(cast.entities.slice(0, 2)).toEqual([near, far]);
      expect(cast.bodies.slice(0, 2)).toEqual([near, far]);
      expect(isNullEntity(cast.entities[2]!)).toBe(true);
      expect(cast.fraction).toBe(cast.fractions[0]!);
      // The circle touches the corner at (45, 7) when it is sqrt(11² - 7²) before it.
      expect(cast.fractions[0]!).toBeCloseTo((45 - Math.sqrt(72)) / 100, 2);
      world.destroyImmediate(near);
      world.destroyImmediate(far);
      s.app.step();
      expect(world.get(caster, ShapeCast2D)).toMatchObject({ hits: 0, fraction: 1 });
      expect(world.has(caster, RigidBody2D)).toBe(false);
    });
  });
}
