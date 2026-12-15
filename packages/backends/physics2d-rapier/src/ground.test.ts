import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import {
  RigidBody2D,
  StaticGround2D,
  SurfaceVelocity2D,
  box,
  chain,
  circle,
  type StaticChunks2D,
  type StaticShape2D,
} from "@takten/physics2d";
import { Scene } from "@takten/physics2d/testing";
import { addTransform } from "@takten/transform";

import { backendOf } from "./backend";
import { newInstance } from "./testing/instances";

const rapier = newInstance();

class Level extends Scene {
  readonly owner: EntityId;
  private readonly chunks: StaticChunks2D;
  private readonly shapes = new Map<number, readonly StaticShape2D[]>();

  constructor() {
    super(backendOf(rapier));
    const { world } = this.app;
    this.chunks = this.app
      .get(StaticGround2D)
      .addSource({ shapesOf: (_owner, cx) => this.shapes.get(cx)! });
    this.owner = world.spawn();
    addTransform(world, this.owner);
  }

  /** A box by its edges. */
  put(cx: number, left: number, top: number, right: number, bottom: number, oneWay = false): void {
    const shape = box((right - left) / 2, (bottom - top) / 2);
    const [offsetX, offsetY] = [(left + right) / 2, (top + bottom) / 2];
    this.putShapes(cx, [{ ...shape, offsetX, offsetY, friction: 0, oneWay }]);
  }

  putShapes(cx: number, shapes: readonly StaticShape2D[]): void {
    this.shapes.set(cx, shapes);
    this.chunks.put(this.owner, cx, 0);
  }

  isAsleep(body: EntityId): boolean {
    return this.app.world.get(body, RigidBody2D).sleeping;
  }
}

test("what slides from static ground over a static collider and back does not catch on it", () => {
  for (const shape of [box(8, 8), circle(8)]) {
    const s = new Level();
    s.put(0, 0, 0, 128, 64);
    s.put(1, 192, 0, 512, 64);
    const door = s.fixed({ x: 160, y: 32 }, { ...box(32, 32), friction: 0 });
    const body = s.body({ x: 20, y: -8.05 }, { ...shape, friction: 0 }, {}, { vx: 300 });
    s.app.stepN(60);
    expect(s.velocity(body).vx).toBeCloseTo(300, 0);
    // Without the door its neighbours have sides again.
    s.app.world.destroyImmediate(door);
    const inside = s.body({ x: 160, y: 30 }, circle(8), {}, { vx: 200 });
    s.app.stepN(20);
    expect(s.at(inside).x).toBeLessThan(185);
  }
});

test("a sleeping body wakes for ground that comes into it, and not for the next chunk", () => {
  const s = new Level();
  s.put(0, 0, 0, 128, 16);
  const body = s.body({ x: 110, y: -8 }, box(8, 8));
  s.app.stepN(120);
  expect(s.isAsleep(body)).toBe(true);
  s.put(1, 128, 0, 256, 16);
  s.app.stepN(2);
  expect(s.isAsleep(body)).toBe(true);
  s.put(2, 114, -20, 140, 0);
  s.app.stepN(60);
  expect(s.at(body).x).toBeCloseTo(106, 0);
  expect(s.log).toHaveLength(1);
});

test("a static sensor does not report a static collider whose surface moves", () => {
  const s = new Level();
  s.app.world.add(s.fixed({ x: 0, y: 0 }, box(50, 8)), SurfaceVelocity2D, { vx: 50 });
  s.fixed({ x: 0, y: 0 }, { ...box(20, 20), isSensor: true });
  s.app.stepN(3);
  expect(s.log).toEqual([]);
});

test("a wall between two rooms, and a block on a line that is open from below, stop a body", () => {
  const room = (left: number) =>
    chain([left, 0, left, 100, left + 100, 100, left + 100, 0], { closed: true });
  const rooms = new Level();
  rooms.putShapes(0, [...room(0), ...room(100)]);
  const ball = rooms.body({ x: 50, y: 50 }, circle(5), { gravityScale: 0 }, { vx: 300 });
  rooms.app.stepN(60);
  expect(rooms.at(ball).x).toBeCloseTo(95, 0);

  const line = new Level();
  line.put(0, -32, -32, 32, 0);
  line.putShapes(1, chain([-200, 0, 200, 0]));
  const rising = line.body({ x: 0, y: 40 }, circle(5), { gravityScale: 0 }, { vy: -300 });
  line.app.stepN(60);
  expect(line.at(rising).y).toBeCloseTo(5, 0);
});

test("a heavy pile that has sunk into a one-way platform slides on to the next without falling", () => {
  const s = new Level();
  for (let cx = 0; cx < 4; cx++) s.put(cx, cx * 100, 0, cx * 100 + 100, 8, true);
  const pile = Array.from({ length: 6 }, (_, i) => {
    const collider = { ...box(8, 8), density: i === 0 ? 1 : 100 };
    return s.body({ x: 32, y: -8 - 16 * i }, collider, {}, { vx: 60 });
  });
  s.app.stepN(30);
  // Otherwise it would not show anything.
  expect(s.at(pile[0]!).y).toBeGreaterThan(-7);
  s.app.stepN(150);
  expect(s.at(pile[0]!).x).toBeGreaterThan(200);
  expect(s.at(pile[0]!).y).toBeLessThan(0);
});
