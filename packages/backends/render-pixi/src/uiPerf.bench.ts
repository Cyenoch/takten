/**
 * Benchmark for steady-state UI update + sync, changing labels and layout, draw-call batching, and 500-node inspect(ui.root).
 * Run: `bun run packages/backends/render-pixi/src/uiPerf.bench.ts`
 */
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { spritePlugin } from "@takten/sprite";
import { fixedGlyphs, textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  Box,
  Column,
  Icon,
  inspect,
  Row,
  Scroll,
  signal,
  Text as UiText,
  type TextValue,
  UiApi,
  uiPlugin,
} from "@takten/ui";
import { Effect } from "effect";
import { Container } from "pixi.js";

import { DiagnosticSession } from "./diagnostics";
import { pixiText } from "./text";
import { pixiUi } from "./ui";
import { buildUiApp, makeTestMsdfFont, withHeadlessDom } from "./uiTestHarness";

const percentile = (sorted: readonly number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;

function countInspected(node: ReturnType<typeof inspect>): number {
  let count = 1;
  for (let i = 0; i < node.children.length; i++) count += countInspected(node.children[i]!);
  return count;
}

const msdf = makeTestMsdfFont();
try {
  await withHeadlessDom(() =>
    // oxlint-disable-next-line no-restricted-properties
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp(
            "webgl",
            undefined,
            undefined,
            { width: 1280, height: 720 },
          );

          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          yield* assets.whenLoaded();
          const pixiRender = getPixiRender();

          const ui = app.get(UiApi);
          const makeCard = (i: number, labelFor: (i: number) => TextValue) =>
            Row(
              {
                height: 44,
                padding: 8,
                gap: 8,
                radius: [10, 6, 10, 2],
                borderWidth: [1, 1, 2, 1],
                borderColor: "border",
                background: {
                  kind: i % 2 === 0 ? "linear" : "radial",
                  angle: 135,
                  stops: [
                    { at: 0, color: "#2b3038" },
                    { at: 1, color: "#1a1d23" },
                  ],
                },
                shadow: { color: "#00000066", y: 3, blur: 10, spread: 1 },
              },
              [
                ...(i < 10 ? [Icon({ name: "check", size: 16 })] : []),
                ...(i < 30
                  ? [
                      UiText(labelFor(i), {
                        font: fontHandle,
                        fontSize: 18,
                        color: "text",
                        textOutline: { color: "#000000", width: 1 },
                      }),
                    ]
                  : []),
              ],
            );

          const mountHud = (labelFor: (i: number) => TextValue) =>
            ui.mount(
              () =>
                Row({ gap: 16, width: 1200, height: 680 }, [
                  Scroll(
                    {
                      width: 580,
                      height: 640,
                      radius: 16,
                      borderWidth: 1,
                      borderColor: "border",
                      gap: 6,
                    },
                    Array.from({ length: 50 }, (_, i) => makeCard(i, labelFor)),
                  ),
                  Scroll(
                    {
                      width: 580,
                      height: 640,
                      radius: [16, 16, 8, 8],
                      borderWidth: 1,
                      borderColor: "border",
                      gap: 6,
                    },
                    Array.from({ length: 50 }, (_, i) => makeCard(50 + i, labelFor)),
                  ),
                ]),
              { safeArea: false },
            );
          const unmountHud = mountHud((i) => `Card ${i}`);

          // Warmup & verify draw call + stencil invariants.
          for (let i = 0; i < 5; i++) app.frame(1 / 60);
          rec.resetCounts();
          const diag = new DiagnosticSession(rec.renderer, undefined);
          const stage = (pixiRender as unknown as { stage: Container }).stage;
          diag.beginPass("ui", "canvas", "rgba8unorm", 1280, 720, 0, undefined, undefined);
          rec.renderUiRoot(stage);
          diag.endPass();
          diag.dispose();

          const draws = rec.draws.length;
          if (draws > 4) throw new Error(`Expected <= 4 UI draw calls, got ${draws}`);
          if (diag.uiStencilMasks !== 0) {
            throw new Error(`Expected 0 stencil masks, got ${diag.uiStencilMasks}`);
          }

          const uiSync = (
            pixiRender as unknown as {
              syncs: { update(alpha: number): void }[];
            }
          ).syncs.find((s) => s.constructor.name === "UiSync");
          if (!uiSync) throw new Error("UiSync not registered");

          const steadyTimes: number[] = [];
          for (let i = 0; i < 200; i++) {
            const t0 = performance.now();
            ui.update(1 / 60);
            uiSync.update(1);
            steadyTimes.push(performance.now() - t0);
          }
          steadyTimes.sort((a, b) => a - b);

          unmountHud();
          app.frame(1 / 60);

          // 500-node inspect(ui.root) benchmark (Root + Content + View + 25 rows * 19 boxes + 22 extra = 500).
          const unmountInspect = ui.mount(
            () =>
              Column(
                { width: 1200, height: 700, gap: 2 },
                Array.from({ length: 24 }, (_, r) =>
                  Row(
                    { gap: 2 },
                    Array.from({ length: r === 23 ? 16 : 20 }, () =>
                      Box({ width: 20, height: 20, padding: 2, radius: 4, borderWidth: 1 }),
                    ),
                  ),
                ),
              ),
            { safeArea: false },
          );
          app.frame(1 / 60);
          const nodeCount = countInspected(inspect(ui.root));
          if (nodeCount < 500) throw new Error(`Expected >= 500 nodes, got ${nodeCount}`);

          for (let i = 0; i < 30; i++) inspect(ui.root);
          const inspectTimes: number[] = [];
          for (let i = 0; i < 200; i++) {
            const t0 = performance.now();
            inspect(ui.root);
            inspectTimes.push(performance.now() - t0);
          }
          inspectTimes.sort((a, b) => a - b);

          unmountInspect();
          const score = signal(0);
          const unmountChangingHud = mountHud((i) => () => `Card ${i} score ${score()}`);
          app.frame(1 / 60);
          const layoutTimes: number[] = [];
          for (let i = 1; i <= 300; i++) {
            const t0 = performance.now();
            score.set(i);
            ui.update(1 / 60);
            uiSync.update(1);
            if (i > 100) layoutTimes.push(performance.now() - t0);
          }
          layoutTimes.sort((a, b) => a - b);
          unmountChangingHud();

          // oxlint-disable-next-line no-console
          console.log(
            `100-node HUD + 2 rounded Scrolls + 30 MSDF labels: draws=${draws}, stencilMasks=${diag.uiStencilMasks}, Ui.update+UiSync.update median=${percentile(steadyTimes, 0.5).toFixed(3)} ms, p95=${percentile(steadyTimes, 0.95).toFixed(3)} ms, p99=${percentile(steadyTimes, 0.99).toFixed(3)} ms`,
          );
          // oxlint-disable-next-line no-console
          console.log(
            `500-node inspect(ui.root) (${nodeCount} nodes): median=${percentile(inspectTimes, 0.5).toFixed(3)} ms, p95=${percentile(inspectTimes, 0.95).toFixed(3)} ms, p99=${percentile(inspectTimes, 0.99).toFixed(3)} ms`,
          );
          // oxlint-disable-next-line no-console
          console.log(
            `30 changing MSDF labels, layout + sync: median=${percentile(layoutTimes, 0.5).toFixed(3)} ms, p95=${percentile(layoutTimes, 0.95).toFixed(3)} ms, p99=${percentile(layoutTimes, 0.99).toFixed(3)} ms`,
          );
        }),
      ),
    ),
  );
} finally {
  msdf.pageTexture.destroy(true);
}
