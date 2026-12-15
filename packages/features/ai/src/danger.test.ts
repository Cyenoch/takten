import { expect, test } from "bun:test";

import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  gridNavigation,
  meshNavigation,
  NavAgent,
  NavObstacle,
  navigationPlugin,
} from "@takten/navigation";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import { Ai, AiAgent, aiPlugin, defineBrain, walkTo } from "./index";

const FIRE = 5;
const walker = defineBrain({
  name: "walker",
  board: {},
  actions: { go: walkTo(() => ({ x: 380, y: 100 })) },
  checks: {},
});

const backends = {
  grid: () => gridNavigation({ cols: 40, rows: 20, cellSize: 10 }),
  mesh: () =>
    meshNavigation({
      agentRadii: [5],
      source: { polygons: [{ points: [0, 0, 400, 0, 400, 200, 0, 200] }] },
    }),
};

test.each(["grid", "mesh"] as const)(
  "on a %s a walker goes around a fire, through one that closes the way, and straight on when it is out",
  (backend) => {
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(navigationPlugin({ backend: backends[backend](), areas: { [FIRE]: { cost: 6 } } }))
        .use(aiPlugin({ brains: [walker] })),
    );
    const { world } = app;
    const e = world.spawn();
    addTransform(world, e, { x: 20, y: 100 });
    world.add(e, NavAgent, { speed: 200, radius: 5 });
    world.add(e, AiAgent, { tree: app.get(Ai).define("go", walker, walker.act("go")) });
    /** How far it strays from the straight line on its way from the left to the right. */
    const strays = () => {
      world.set(e, Transform2D, { x: 20, y: 100 });
      let most = 0;
      for (let i = 0; i < 400 && world.getField(e, Transform2D, "x") < 370; i++) {
        app.step();
        most = Math.max(most, Math.abs(world.getField(e, Transform2D, "y") - 100));
      }
      expect(world.getField(e, Transform2D, "x")).toBeGreaterThanOrEqual(370);
      return most;
    };
    expect(strays()).toBeLessThan(8);

    const fire = world.spawn();
    addTransform(world, fire, { x: 200, y: 100 });
    world.add(fire, NavObstacle, { radius: 50, carve: true, avoid: false, area: FIRE });
    expect(strays()).toBeGreaterThan(45);
    // From wall to wall.
    const wide = [-50, -130, 50, -130, 50, 130, -50, 130];
    world.set(fire, NavObstacle, { points: wide, pointCount: 4 });
    expect(strays()).toBeLessThan(45);

    world.set(fire, NavObstacle, { pointCount: 0 });
    expect(strays()).toBeGreaterThan(45);
    world.destroyImmediate(fire);
    expect(strays()).toBeLessThan(8);
  },
);
