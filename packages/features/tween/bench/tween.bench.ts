import { defineComponent, f32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import { parallel, tween, tweenPlugin } from "../src/index";

const Value = defineComponent("BenchValue", { value: f32(0), other: f32(0) });
const COUNT = 1000;
const app = buildTestApp(
  createApp({ maxEntities: 2048, deterministic: true, rollback: true })
    .component(Value)
    .use(tweenPlugin({ targets: [Value], capacity: { tweens: COUNT } })),
);
const { world } = app;
const first = world.spawn();
world.add(first, Value);
parallel(app, [
  tween(app, first, Value, "value", { to: 100, duration: 2, repeat: -1 }),
  tween(app, first, Value, "other", { to: -100, duration: 2, repeat: -1 }),
]);
for (let i = 2; i < COUNT; i++) {
  const entity = world.spawn();
  world.add(entity, Value);
  tween(app, entity, Value, "value", {
    to: 100 + i,
    duration: 2,
    ease: "cubicInOut",
    yoyo: true,
    repeat: -1,
  });
}

app.stepN(500);
const snapshot = world.snapshot();
const times = new Float64Array(600);
for (let i = 0; i < times.length; i++) {
  const start = performance.now();
  app.step();
  times[i] = performance.now() - start;
}
const hash = world.stateHash();
world.restore(snapshot);
app.stepN(times.length);
if (world.stateHash() !== hash) throw new Error("tween replay diverged after restore");
times.sort();
console.log(
  `${COUNT} simulation tweens: median=${times[300]!.toFixed(3)} ms p99=${times[594]!.toFixed(3)} ms replay hash=0x${hash.toString(16).padStart(8, "0")}`,
);
