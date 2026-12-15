import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { DebugDraw } from "@takten/render";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import { navigationDebug } from "./debug";
import {
  NavAgent,
  NavAvoidance,
  NavigationGrid,
  gridNavigation,
  navigationPlugin,
  setDestination,
} from "./index";

/** An agent on its way through one of two doors. */
function scene() {
  const app = buildTestApp(
    createApp({ rollback: true })
      .use(transformPlugin)
      .use(
        navigationPlugin({
          backend: gridNavigation({
            cols: 20,
            rows: 20,
            cellSize: 10,
            areaOf: (c, r) => c !== 10 || r === 4 || r === 15,
          }),
        }),
      ),
  );
  const [agent] = [55, 75].map((y) => {
    const e = app.world.spawn();
    addTransform(app.world, e, { x: 25, y });
    app.world.add(e, NavAgent, { speed: 60 });
    app.world.add(e, NavAvoidance);
    setDestination(app.world, e, 175, y);
    return e;
  });
  return { app, agent: agent!, grid: app.get(NavigationGrid).grid };
}

test("the debug layer tells why an agent last searched, and changes nothing in the World", () => {
  const [a, b] = [scene(), scene()];
  const layer = navigationDebug.create(a.app)!;
  const why = () => layer.describe!(a.agent).find((r) => r.name === "last search")?.value;
  const watching = layer.watch!();
  const step = () => {
    a.app.step();
    b.app.step();
    layer.draw!(new DebugDraw());
    expect(a.app.world.stateHash()).toBe(b.app.world.stateHash());
  };
  step();
  expect(why()).toStartWith("new goal");
  expect(watching.rows()[0]?.value).toContain("2 searches");
  for (let i = 0; i < 10; i++) step();
  for (const { grid } of [a, b]) grid.setWalkable(10, 4, false);
  step();
  expect(why()).toStartWith("way closed");
  expect(a.app.world.get(a.agent, Transform2D).x).toBeGreaterThan(25);
  watching.stop();
  expect(why()).toBeUndefined();
});
