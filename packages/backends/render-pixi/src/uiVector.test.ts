import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { signal, UiApi, uiPlugin, Vector, type HudPath } from "@takten/ui";
import { Effect } from "effect";
import { boundsOf } from "./bounds";
import { InstructionSet, type Container } from "pixi.js";

import { pixiText } from "./text";
import { pixiUi } from "./ui";
import { UI_SDF_KIND, UiSdfNode } from "./uiSdfPipe";
import { UI_SDF_GL_FRAGMENT, UI_SDF_MAX_CHUNK_INSTANCES } from "./uiSdfShader";
import { uiSdfWgsl } from "./uiSdfShader.wgsl";
import {
  buildUiApp,
  collectOrderedLeaves,
  createRecordingRenderer,
  withHeadlessDom,
} from "./uiTestHarness";

describe("UiSdfPipe analytic arc/sector & retained Vector rendering (WebGL2 & WebGPU)", () => {
  test("GLSL fragment shader enforces precision highp float and WGSL hoists derivatives before conditionals", () => {
    expect(UI_SDF_GL_FRAGMENT.startsWith("#version 300 es\nprecision highp float;")).toBe(true);
    expect(UI_SDF_GL_FRAGMENT).toContain("float rIn = vRadii.x;");
    expect(UI_SDF_GL_FRAGMENT).toContain("float absSweep = abs(sweep);");

    const wgsl = uiSdfWgsl();
    expect(wgsl).toContain("let rIn = in.vRadii.x;");
    expect(wgsl).toContain("let absSweep = abs(sweep);");
    const dpdxIdx = wgsl.indexOf("dpdx(");
    const firstIfIdx = wgsl.indexOf("if (clipCov <= 0.0)");
    expect(dpdxIdx).toBeGreaterThan(0);
    expect(dpdxIdx).toBeLessThan(firstIfIdx);
  });

  test("splits >1024 arc instances across chunks preserving draw order on both WebGL2 and WebGPU", () => {
    withHeadlessDom(() => {
      const total = UI_SDF_MAX_CHUNK_INSTANCES + 37;
      for (const backend of ["webgl", "webgpu"] as const) {
        const rec = createRecordingRenderer(backend);
        const list = new InstructionSet();
        list.reset();

        for (let i = 0; i < total; i++) {
          const node = new UiSdfNode(`arc-${i}`);
          node.kind = UI_SDF_KIND.arc;
          node.quadX = 0;
          node.quadY = 0;
          node.quadW = 64;
          node.quadH = 64;
          node.boxW = 32;
          node.boxH = 32;
          node.rTL = 18;
          node.rTR = 24;
          node.rBR = 0;
          node.rBL = i === 0 ? 0 : i === 1 ? Math.PI * 2 : (i / total) * Math.PI * 2;
          node.bTop = 8;
          node.bRight = 4;
          node.bBottom = i * 0.25;
          node.fillColor = [255, 200, 80, 1];
          rec.sdfPipe.addRenderable(node, list);
        }

        expect(list.instructionSize).toBe(1);
        rec.sdfPipe.execute(list.instructions[0] as never);
        expect(rec.draws.length).toBe(2);
        expect(rec.draws[0]!.firstInstance).toBe(0);
        expect(rec.draws[0]!.instanceCount).toBe(UI_SDF_MAX_CHUNK_INSTANCES);
        expect(rec.draws[1]!.firstInstance).toBe(UI_SDF_MAX_CHUNK_INSTANCES);
        expect(rec.draws[1]!.instanceCount).toBe(37);
        for (const draw of rec.draws) {
          const data = draw.instances!;
          const stride = data.length / draw.instanceCount;
          for (const local of [0, 1, draw.instanceCount - 1]) {
            const index = draw.firstInstance + local;
            const offset = local * stride;
            expect(data[offset + 31]).toBe(UI_SDF_KIND.arc);
            expect(data[offset + 15]).toBeCloseTo(
              index === 1 ? Math.PI * 2 : (index / total) * Math.PI * 2,
            );
            expect(data[offset + 18]).toBe(index * 0.25);
          }
        }
        rec.sdfPipe.renderEnd();
        rec.sdfPipe.destroy();
      }
    });
  });

  test("UiSync retains vertex buffers across 600 arc sweep/tint/dash updates and path tint updates", async () => {
    await withHeadlessDom(async () => {
      const radius = signal(10);
      const sweepSig = signal(Math.PI);
      const colorSig = signal(0x38bdf8);
      const phaseSig = signal(0);
      const pathShape: HudPath = {
        kind: "path",
        d: "M 0 0 H 60 V 60 H 0 Z M 20 20 V 40 H 40 V 20 Z",
        fillRule: "nonzero",
      };

      const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
      await runTest(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp()
                .use(assetsPlugin)
                .use(transformPlugin)
                .use(spritePlugin)
                .use(renderPlugin)
                .use(textPlugin())
                .use(pixiText())
                .use(uiPlugin({ platform: basePlatform }))
                .use(pixiUi()),
            );
            const ui = app.get(UiApi);
            ui.mount(
              () => [
                Vector({
                  width: 80,
                  height: 80,
                  shape: () => ({
                    kind: "arc",
                    cx: 40,
                    cy: 40,
                    outer: radius(),
                    inner: 5,
                    start: -Math.PI / 2,
                    sweep: sweepSig,
                  }),
                  color: colorSig,
                  dash: [6, 4],
                  dashOffset: phaseSig,
                }),
                Vector({
                  width: 60,
                  height: 60,
                  shape: pathShape,
                  color: colorSig,
                }),
              ],
              { safeArea: false },
            );

            // Warmup frame.
            app.frame(1 / 60);
            const leaves: Container[] = [];
            collectOrderedLeaves(
              (getPixiRender() as unknown as { stage: Container }).stage,
              leaves,
            );
            const arc = leaves.find((c) => c instanceof UiSdfNode && c.kind === UI_SDF_KIND.arc)!;
            expect(boundsOf(arc)?.width).toBe(24);
            radius.set(100);
            app.frame(1 / 60);
            expect(boundsOf(arc)?.width).toBe(204);
            ui.resetDiagnostics();

            for (let i = 1; i <= 600; i++) {
              sweepSig.set((i / 600) * Math.PI * 2);
              colorSig.set(i % 2 === 0 ? 0x38bdf8 : 0xf97316);
              phaseSig.set(i * 0.5);
              app.frame(1 / 60);
            }

            const diag = ui.diagnostics;
            expect(diag.vectorRebuilds).toBe(0);
            expect(diag.vectorGeometryBytes).toBe(0);
            expect(diag.layouts).toBe(0);
          }),
        ),
      );
    });
  });
});
