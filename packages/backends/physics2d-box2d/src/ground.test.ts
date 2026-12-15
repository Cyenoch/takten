import { expect, test } from "bun:test";
import { StaticGround2D, box, circle, type StaticShape2D } from "@takten/physics2d";
import { Scene } from "@takten/physics2d/testing";
import { addTransform } from "@takten/transform";

import { box2dForTests } from "./testing";

test("what slides from a ledge onto solid ground at the same height does not catch on its side", () => {
  const block = (left: number, right: number, oneWay: boolean): StaticShape2D => ({
    ...box((right - left) / 2, 8),
    offsetX: (left + right) / 2,
    offsetY: 8,
    friction: 0,
    oneWay,
  });
  for (const shape of [box(8, 8), circle(8)]) {
    const s = new Scene(box2dForTests());
    const { world } = s.app;
    const shapes = [block(0, 256, true), block(256, 512, false)];
    const owner = world.spawn();
    addTransform(world, owner);
    s.app
      .get(StaticGround2D)
      .addSource({ shapesOf: () => shapes })
      .put(owner, 0, 0);
    const e = s.body({ x: 20, y: -8.05 }, { ...shape, friction: 0 }, {}, { vx: 400 });
    s.app.stepN(60);
    expect(s.velocity(e).vx).toBeCloseTo(400, 0);
    expect(s.at(e).y).toBeCloseTo(-8, 0);
  }
});
