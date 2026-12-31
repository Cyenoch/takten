// NODE_ENV=production bun packages/features/camera/bench/visibility.bench.ts
import assert from "node:assert/strict";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessRender, Render } from "@takten/render";
import { addTransform3D, transform3D, transformPlugin } from "@takten/transform";
import { Camera3D, camera3D, cameraPlugin, Visibility, VisibilityNotifier3D } from "../src/index";

const app = buildTestApp(
  createApp({ maxEntities: 512 })
    .use(transformPlugin)
    .use(transform3D())
    .use(headlessRender({ size: { width: 1280, height: 720, pixelRatio: 1 } }))
    .use(cameraPlugin)
    .use(camera3D()),
);
const { world } = app;
const cameras = [0, 10].map((x, order) => {
  const entity = world.spawn();
  addTransform3D(world, entity, { x, z: 20 });
  world.add(entity, Camera3D, {
    order,
    projection: "perspective",
    fovY: Math.PI / 3,
    near: 0.5,
    far: 100,
    viewportX: order * 0.5,
    viewportWidth: 0.5,
  });
  return { world: "game", entity, seat: 0 } as const;
});
const subjects = Array.from({ length: 200 }, (_, i) => {
  const entity = world.spawn();
  addTransform3D(world, entity, {
    x: ((i % 20) - 10) * 3,
    y: (Math.floor(i / 20) - 5) * 2,
    z: (i % 7) * 4 - 10,
  });
  world.add(entity, VisibilityNotifier3D, { hx: 0.5, hy: 0.5, hz: 0.5 });
  return { world: "game", entity } as const;
});
app.step();
const render = app.get(Render);
for (let i = 0; i < 100; i++) app.frame(0);
assert.equal(render.displayedViews.length, 2);

// Measure complete frames. Run this outside the parallel test workers so their
// scheduling delays do not count against the camera budget.
const batches = Array.from({ length: 7 }, () => {
  const start = performance.now();
  for (let i = 0; i < 100; i++) app.frame(0);
  const elapsed = performance.now() - start;
  assert.equal(render.lastFramePresents, 1);
  return elapsed / 100;
});
const visibility = app.get(Visibility);
const counts = cameras.map(
  (view) => subjects.filter((subject) => visibility.visible3D(subject, view)).length,
);
assert.deepEqual(counts, [62, 63]);
const median = batches.sort((a, b) => a - b)[3]!;
console.log("VisibilityNotifier3D: 200 boxes, 2 views, median " + median.toFixed(4) + " ms/frame");
assert.ok(median < 0.15, "Expected less than 0.15 ms/frame, measured " + median + " ms/frame");
