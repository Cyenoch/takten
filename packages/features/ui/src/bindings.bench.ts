/**
 * Per-frame cost of moving every row of a list: a binding that changes `x` each frame against `animate`, at 500,
 * 1,000 and 2,000 nodes (each row is a box with a text and a bar).
 * Run: `bun run packages/features/ui/src/bindings.bench.ts`
 */
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { textPlugin } from "@takten/text";

import { batch, Box, Column, Row, signal, Text, UiApi, uiPlugin, type UiNode } from "./index";

const STEP = 1 / 60;
const FRAMES = 300;

function run(rows: number, mode: "bound" | "animate"): { median: number; p95: number } {
  const platform = headlessForTests({ viewport: { width: 1280, height: 720 } });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform })),
  );
  const ui = app.get(UiApi);
  const xs = Array.from({ length: rows }, (_, i) => signal(i % 64));
  const nodes: UiNode[] = [];
  ui.mount(
    () =>
      Column(
        {},
        xs.map((x, i) =>
          Row(
            mode === "bound"
              ? { x, width: 200, height: 2 }
              : { width: 200, height: 2, ref: (n) => void nodes.push(n) },
            [Text(`row ${i}`), Box({ width: 100, height: 1, background: "#334455" })],
          ),
        ),
      ),
    { safeArea: false },
  );
  ui.update(STEP);
  if (mode === "animate") {
    for (const n of nodes)
      n.animate({ x: [0, 64] }, { duration: 1, ease: "linear", loop: "alternate" });
  }
  const frame = (f: number) => {
    if (mode === "bound") batch(() => xs.forEach((x, i) => x.set((i + f) & 63)));
    ui.update(STEP);
  };
  for (let f = 0; f < 60; f++) frame(f);
  const times: number[] = [];
  for (let f = 0; f < FRAMES; f++) {
    const t0 = performance.now();
    frame(60 + f);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.min(times.length - 1, Math.floor(times.length * q))] ?? 0;
  return { median: at(0.5), p95: at(0.95) };
}

for (const rows of [166, 333, 666]) {
  for (const mode of ["bound", "animate"] as const) {
    const { median, p95 } = run(rows, mode);
    // oxlint-disable-next-line no-console
    console.log(
      `${rows * 3 + 1} nodes, ${mode}: median=${median.toFixed(3)} ms/frame, p95=${p95.toFixed(3)} ms/frame`,
    );
  }
}
