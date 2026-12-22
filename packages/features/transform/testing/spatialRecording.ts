import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { detCos, detSin } from "@takten/math";

import { addTransform3D, ChildOf, sampleTransform3D, transform3D, Transform3D } from "../src";

function record() {
  const app = buildTestApp(
    createApp({ maxEntities: 8, seed: 173 })
      .use(transform3D())
      .system("update", "turn", ({ world }) => () => {
        const angle = world.tick / 23;
        world.set(child, Transform3D, {
          qy: detSin(angle),
          qw: detCos(angle),
          z: world.tick / 127,
        });
      }),
  );
  const world = app.world;
  const child = world.spawn(),
    group = world.spawn(),
    root = world.spawn();
  world.relate(group, ChildOf, root);
  world.relate(child, ChildOf, group);
  addTransform3D(world, root, { x: 5, scaleX: 3, scaleZ: -2 });
  addTransform3D(world, child, { x: 1 });
  const run = () =>
    Array.from({ length: 64 }, () => {
      app.step();
      return [world.stateHash(), sampleTransform3D(world, child, 0.35).m02];
    });
  const first = run();
  const saved = world.snapshot();
  const second = run();
  world.restore(saved);
  const restored = world.snapshot();
  if (!restored.every((value, index) => value === saved[index]))
    throw new Error("restore changed bytes");
  const replay = run();
  if (JSON.stringify(second) !== JSON.stringify(replay)) throw new Error("replay diverged");
  return { steps: [...first, ...second], restored: Array.from(restored) };
}

const recording = JSON.stringify(record());
if (typeof document === "undefined") process.stdout.write(recording);
else Object.assign(globalThis, { recording });
