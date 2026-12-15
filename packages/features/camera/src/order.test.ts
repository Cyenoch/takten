import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { PathFollow, Paths, followPath, pathPlugin } from "@takten/path";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import { Camera2D, cameraPlugin } from "./index";

/** Writes `PathFollow.distance` after `update`, as an animation clip does: 1 unit per step. */
const animate: Plugin = {
  name: "test.animate",
  build(b) {
    b.system("postUpdate", "test.animate", ({ world }) => {
      const q = world.query(PathFollow);
      const [follow] = q.cursors;
      return () => {
        for (let i = 0, n = q.count(); i < n; i++) {
          q.seek(i);
          follow.distance += 1;
        }
      };
    });
  },
};

for (const order of ["camera first", "path first"]) {
  test(`the camera is on a follower whose distance is animated in the same step (${order})`, () => {
    const plugins = [cameraPlugin, pathPlugin()];
    if (order === "path first") plugins.reverse();
    const builder = createApp({ rollback: true, deterministic: true })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(animate);
    for (const plugin of plugins) builder.use(plugin);
    const app = buildTestApp(builder);
    const { world } = app;
    const rail = app.get(Paths).define({
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
    });
    const rider = world.spawn();
    addTransform(world, rider);
    followPath(app, rider, rail, { speed: 0, rotate: false });
    const camera = world.spawn();
    addTransform(world, camera);
    world.add(camera, Camera2D, { follow: rider });
    for (let step = 1; step <= 10; step++) {
      app.step();
      expect(world.getField(rider, Transform2D, "x")).toBeCloseTo(step, 9);
      expect(world.getField(camera, Transform2D, "x")).toBeCloseTo(step, 9);
    }
  });
}
