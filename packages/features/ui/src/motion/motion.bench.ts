/**
 * Benchmark for 500 concurrent UI presentation tweens/springs (numeric, Oklab color, UiNode transforms)
 * and zero-Promise allocation verification when `.finished` is not accessed.
 * Run: `bun run packages/features/ui/src/motion/motion.bench.ts`
 */
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import { Box, Column, UiApi, uiPlugin, type UiNode } from "../index";

const STEP = 1 / 60;
const NODE_COUNT = 200;
const FRAMES = 60;

const platform = headlessForTests({ viewport: { width: 1280, height: 720 } });
const app = buildTestApp(
  createApp().use(assetsPlugin).use(headlessRender()).use(textPlugin()).use(uiPlugin({ platform })),
);
const ui = app.get(UiApi);

const nodes: UiNode[] = [];
ui.mount(
  () =>
    Column(
      {},
      Array.from({ length: NODE_COUNT }, () =>
        Box({
          width: 40,
          height: 20,
          background: "#334455",
          ref: (n) => {
            nodes.push(n);
          },
        }),
      ),
    ),
  { safeArea: false },
);
ui.update(STEP);

let promiseAllocations = 0;
const OriginalPromise = globalThis.Promise;
const TrackedPromise = function (
  executor: (resolve: (value: unknown) => void, reject: (reason?: unknown) => void) => void,
) {
  promiseAllocations++;
  return new OriginalPromise(executor);
} as unknown as PromiseConstructor;
Object.setPrototypeOf(TrackedPromise, OriginalPromise);
Object.defineProperty(TrackedPromise, "prototype", { value: OriginalPromise.prototype });
TrackedPromise.resolve = OriginalPromise.resolve.bind(OriginalPromise);
TrackedPromise.reject = OriginalPromise.reject.bind(OriginalPromise);
TrackedPromise.all = OriginalPromise.all.bind(OriginalPromise);
TrackedPromise.race = OriginalPromise.race.bind(OriginalPromise);
TrackedPromise.allSettled = OriginalPromise.allSettled.bind(OriginalPromise);
TrackedPromise.any = OriginalPromise.any.bind(OriginalPromise);

const colorOut: [number, number, number, number] = [0, 0, 0, 1];
let sink = 0;
const times: number[] = [];

globalThis.Promise = TrackedPromise;
try {
  // 166 numeric tweens + 167 Oklab color tweens + 167 UiNode transform springs/tweens = 500 concurrent motions.
  for (let i = 0; i < 166; i++) {
    ui.motionPool.to(
      0,
      100 + i,
      (v) => {
        sink = v;
      },
      { duration: 1.5, ease: "quadOut" },
    );
  }
  for (let i = 0; i < 167; i++) {
    ui.motionPool.color(
      [255, 64, 32, 1],
      [32, 192, 255, 1],
      (c) => {
        sink = c[0];
      },
      { duration: 1.5, ease: "linear", colorSpace: "oklab", out: colorOut },
    );
  }
  for (let i = 0; i < 167; i++) {
    const node = nodes[i]!;
    if (i % 2 === 0) {
      node.animate({ x: 80 + (i % 10) }, { duration: 1.5, bounce: 0.4 });
    } else {
      node.animate({ rotate: 0.5 }, { duration: 1.5, ease: "cubicInOut" });
    }
  }

  for (let i = 0; i < 3; i++) ui.update(STEP);
  for (let i = 0; i < FRAMES; i++) {
    const t0 = performance.now();
    ui.update(STEP);
    times.push(performance.now() - t0);
  }
} finally {
  globalThis.Promise = OriginalPromise;
}

if (promiseAllocations !== 0) {
  throw new Error(
    `Expected 0 Promise allocations when .finished is unread, got ${promiseAllocations}`,
  );
}
times.sort((a, b) => a - b);
const percentile = (p: number) =>
  (times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0).toFixed(3);

// oxlint-disable-next-line no-console
console.log(
  `500 concurrent motions (166 numeric, 167 Oklab color, 167 UiNode transforms): median=${percentile(0.5)} ms/frame, p95=${percentile(0.95)} ms/frame, p99=${percentile(0.99)} ms/frame, promises=${promiseAllocations}, active=${ui.motionPool.activeCount}, sink=${sink.toFixed(1)}`,
);
