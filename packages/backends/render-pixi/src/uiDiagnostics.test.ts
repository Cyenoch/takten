import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Render } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { fixedGlyphs, textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  Box,
  Column,
  resolveClipMode,
  Row,
  Text as UiText,
  UiApi,
  uiPlugin,
  type UiNode,
} from "@takten/ui";
import { Effect } from "effect";

import { DiagnosticSession } from "./diagnostics";
import { pixiText } from "./text";
import { pixiUi } from "./ui";
import { buildUiApp, makeTestMsdfFont, withHeadlessDom } from "./uiTestHarness";

describe("Deliverable 4: DiagnosticSession & UiSync UI attribution", () => {
  test("records exact uiSdfDraws, uiTextDraws, uiStencilMasks, uiCanvasGroups, uiPlacements, and uiSyncMs", async () => {
    const msdf = makeTestMsdfFont();
    try {
      await withHeadlessDom(() =>
        runTest(
          Effect.gen(function* () {
            const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp(
              "webgl",
              undefined,
              undefined,
              {
                uid: 101,
                viewportWidth: 800,
                viewportHeight: 600,
                imageSize: 64,
                trackMasksAndGroups: true,
                renderOnFrame: true,
              },
            );
            const { renderer } = rec;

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
            const render = app.get(Render);
            let roundedClip!: UiNode;
            let stencilClip!: UiNode;
            let cgNode!: UiNode;

            const unmountSimple = ui.mount(
              () =>
                Row({ width: 600, height: 200, gap: 8 }, [
                  Box(
                    {
                      width: 120,
                      height: 80,
                      radius: 12,
                      overflow: "hidden",
                      background: "#203040",
                      ref: (n) => {
                        roundedClip = n;
                      },
                    },
                    Box({ width: 160, height: 100, background: "#304050" }),
                  ),
                  UiText("Hello UI", { font: fontHandle, fontSize: 18, color: "#ffffff" }),
                ]),
              { safeArea: false },
            );

            // Steady-state frame without requestFrameDiagnostic produces no diagnostic.
            app.frame(1 / 60);
            expect(render.consumeFrameDiagnostic()).toBeUndefined();

            // Frame 1: Batched SDF + MSDF text + rounded SDF clip (0 stencil masks, 0 CanvasGroups).
            unmountSimple();
            for (let i = 0; i < 20; i++) app.frame(1 / 60);
            ui.mount(
              () =>
                Row({ width: 600, height: 200, gap: 8 }, [
                  Box(
                    {
                      width: 120,
                      height: 80,
                      radius: 12,
                      overflow: "hidden",
                      background: "#203040",
                      ref: (n) => {
                        roundedClip = n;
                      },
                    },
                    Box({ width: 160, height: 100, background: "#304050" }),
                  ),
                  UiText("Hello UI", { font: fontHandle, fontSize: 18, color: "#ffffff" }),
                ]),
              { safeArea: false },
            );
            render.requestFrameDiagnostic();
            app.frame(1 / 60);

            const diag1 = render.consumeFrameDiagnostic();
            expect(diag1?.ui).toBeDefined();
            expect(diag1!.ui!.sdfDraws).toBeGreaterThanOrEqual(1);
            expect(diag1!.ui!.textDraws).toBeGreaterThanOrEqual(1);
            expect(diag1!.ui!.stencilMasks).toBe(0);
            expect(diag1!.ui!.canvasGroups).toBe(0);
            expect(diag1!.ui!.placements).toBe(ui.lastPlacements);
            expect(diag1!.ui!.placements).toBeGreaterThan(0);
            expect(diag1!.ui!.syncMs).toBeGreaterThanOrEqual(0);
            expect(roundedClip.clipMode).toBe("sdf");
            expect(pixiRender.lastUiDiagnostics?.uiPlacements).toBe(ui.lastPlacements);
            expect(pixiRender.lastUiDiagnostics?.uiSyncMs).toBe(diag1!.ui!.syncMs);

            // Frame 2: Add rotated stencil mask clip + CanvasGroup offscreen RT.
            ui.mount(
              () =>
                Column({ width: 400, height: 200, gap: 8 }, [
                  Box(
                    {
                      width: 80,
                      height: 80,
                      overflow: "hidden",
                      rotate: 0.4,
                      ref: (n) => {
                        stencilClip = n;
                      },
                    },
                    Box({ width: 100, height: 100, background: "#ff0000" }),
                  ),
                  Box(
                    {
                      width: 80,
                      height: 80,
                      opacity: 0.5,
                      background: "#112233",
                      ref: (n) => {
                        cgNode = n;
                      },
                    },
                    Box({ width: 40, height: 40, background: "#445566" }),
                  ),
                ]),
              { safeArea: false },
            );
            render.requestFrameDiagnostic();
            app.frame(1 / 60);

            const diag2 = render.consumeFrameDiagnostic();
            expect(diag2?.ui).toBeDefined();
            expect(diag2!.ui!.stencilMasks).toBeGreaterThanOrEqual(1);
            expect(diag2!.ui!.canvasGroups).toBeGreaterThanOrEqual(1);
            expect(diag2!.ui!.placements).toBe(ui.lastPlacements);
            expect(diag2!.ui!.syncMs).toBeGreaterThanOrEqual(0);
            expect(stencilClip.clipMode).toBe("mask");
            expect(cgNode.canvasGroup).toBe(true);
            expect(pixiRender.lastUiDiagnostics).toEqual({
              uiSdfDraws: diag2!.ui!.sdfDraws,
              uiTextDraws: diag2!.ui!.textDraws,
              uiStencilMasks: diag2!.ui!.stencilMasks,
              uiCanvasGroups: diag2!.ui!.canvasGroups,
              uiBackdropBlurs: diag2!.ui!.backdropBlurs,
              uiBackdropBlurPasses: diag2!.ui!.backdropBlurPasses,
              uiPlacements: diag2!.ui!.placements,
              uiSyncMs: diag2!.ui!.syncMs,
            });

            // MF-6: Headless resolveClipMode agrees with Pixi UiSync clipMode across square, contained, rounded, rotated, and visible boxes.
            let sqOver!: UiNode;
            let sqInner!: UiNode;
            let rndOver!: UiNode;
            let rotBox!: UiNode;
            let visBox!: UiNode;
            ui.mount(
              () =>
                Column({ width: 400, height: 300 }, [
                  Box(
                    { width: 80, height: 60, overflow: "hidden", ref: (n) => (sqOver = n) },
                    Box({ width: 140, height: 80, background: "#112233" }),
                  ),
                  Box(
                    { width: 80, height: 60, overflow: "hidden", ref: (n) => (sqInner = n) },
                    Box({ width: 40, height: 30, background: "#223344" }),
                  ),
                  Box(
                    {
                      width: 80,
                      height: 60,
                      radius: 10,
                      overflow: "hidden",
                      ref: (n) => (rndOver = n),
                    },
                    Box({ width: 120, height: 80, background: "#334455" }),
                  ),
                  Box(
                    {
                      width: 80,
                      height: 60,
                      overflow: "hidden",
                      rotate: 0.25,
                      ref: (n) => (rotBox = n),
                    },
                    Box({ width: 120, height: 80, background: "#445566" }),
                  ),
                  Box(
                    { width: 80, height: 60, overflow: "visible", ref: (n) => (visBox = n) },
                    Box({ width: 120, height: 80, background: "#556677" }),
                  ),
                ]),
              { safeArea: false },
            );
            app.frame(1 / 60);
            expect(sqOver.clipMode).toBe("sdf");
            expect(sqInner.clipMode).toBe("nothing");
            expect(rndOver.clipMode).toBe("sdf");
            expect(rotBox.clipMode).toBe("mask");
            expect(visBox.clipMode).toBe("nothing");

            ui.renderSynced = false;
            expect(resolveClipMode(sqOver)).toBe("sdf");
            expect(resolveClipMode(sqInner)).toBe("nothing");
            expect(resolveClipMode(rndOver)).toBe("sdf");
            expect(resolveClipMode(rotBox)).toBe("mask");
            expect(resolveClipMode(visBox)).toBe("nothing");

            // R3-MF-3: Ancestor rotation falls back to "mask" identically in Pixi UiSync and headless resolveClipMode.
            let ancestorRotChildClip!: UiNode;
            ui.mount(
              () =>
                Box(
                  { width: 200, height: 200, rotate: 0.25 },
                  Box(
                    {
                      width: 80,
                      height: 80,
                      overflow: "hidden",
                      ref: (n) => (ancestorRotChildClip = n),
                    },
                    Box({ width: 110, height: 110, background: "#667788" }),
                  ),
                ),
              { safeArea: false },
            );
            app.frame(1 / 60);
            expect(ancestorRotChildClip.clipMode).toBe("mask");
            ui.renderSynced = false;
            expect(resolveClipMode(ancestorRotChildClip)).toBe("mask");

            // MF-7: DiagnosticSession accumulates uiSyncMs across multiple same-frame syncs / resizes.
            const session = new DiagnosticSession(renderer, undefined);
            session.onUiSync(ui.lastPlacements, 1.25);
            session.onUiSync(ui.lastPlacements + 2, 0.75);
            const diagAccum = session.finish("webgl2", "high", diag2!.stats);
            session.dispose();
            expect(diagAccum.ui).toEqual({
              sdfDraws: 0,
              textDraws: 0,
              stencilMasks: 0,
              canvasGroups: 0,
              backdropBlurs: 0,
              backdropBlurPasses: 0,
              placements: ui.lastPlacements + 2,
              syncMs: 2,
            });
          }),
        ),
      );
    } finally {
      msdf.pageTexture.destroy(true);
    }
  });
});
