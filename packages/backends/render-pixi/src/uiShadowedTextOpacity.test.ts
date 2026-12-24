import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { spritePlugin } from "@takten/sprite";
import { fixedGlyphs, textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { Box, Text, signal, UiApi, uiPlugin, type UiNode } from "@takten/ui";
import { Effect } from "effect";

import { pixiText } from "./text";
import { pixiUi } from "./ui";
import { compositeCombinedShadowOver, UI_TEXT_GL_FRAGMENT, UI_TEXT_LAYOUT } from "./uiTextShader";
import { uiTextWgsl } from "./uiTextShader.wgsl";
import type { Container } from "pixi.js";
import { UiTextView } from "./uiTextPipe";
import { buildUiApp, collectOrderedLeaves, withHeadlessDom } from "./uiTestHarness";

/** Exact isolated CanvasGroup RT reference: fg over sh in transparent RT, then RT * groupAlpha over bg. */
function isolatedGroupReference(
  fg: readonly [number, number, number, number],
  sh: readonly [number, number, number, number],
  groupAlpha: number,
  bg: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  // Draw sh onto cleared transparent RT (0,0,0,0)
  const rtR0 = sh[0];
  const rtG0 = sh[1];
  const rtB0 = sh[2];
  const rtA0 = sh[3];
  // Draw fg over sh inside RT
  const invFgA = 1 - fg[3];
  const rtR = fg[0] + rtR0 * invFgA;
  const rtG = fg[1] + rtG0 * invFgA;
  const rtB = fg[2] + rtB0 * invFgA;
  const rtA = fg[3] + rtA0 * invFgA;
  // Composite RT * groupAlpha over bg
  const srcR = rtR * groupAlpha;
  const srcG = rtG * groupAlpha;
  const srcB = rtB * groupAlpha;
  const srcA = rtA * groupAlpha;
  const invSrcA = 1 - srcA;
  return [
    srcR + bg[0] * invSrcA,
    srcG + bg[1] * invSrcA,
    srcB + bg[2] * invSrcA,
    srcA + bg[3] * invSrcA,
  ];
}

/** Explicit cascade reference: sh * groupAlpha over bg, then fg * groupAlpha over that result. */
function cascadeReference(
  fg: readonly [number, number, number, number],
  sh: readonly [number, number, number, number],
  groupAlpha: number,
  bg: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  const sR = sh[0] * groupAlpha;
  const sG = sh[1] * groupAlpha;
  const sB = sh[2] * groupAlpha;
  const sA = sh[3] * groupAlpha;
  const midR = sR + bg[0] * (1 - sA);
  const midG = sG + bg[1] * (1 - sA);
  const midB = sB + bg[2] * (1 - sA);
  const midA = sA + bg[3] * (1 - sA);
  const fR = fg[0] * groupAlpha;
  const fG = fg[1] * groupAlpha;
  const fB = fg[2] * groupAlpha;
  const fA = fg[3] * groupAlpha;
  return [fR + midR * (1 - fA), fG + midG * (1 - fA), fB + midB * (1 - fA), fA + midA * (1 - fA)];
}

describe("Shadowed text group opacity & real group diagnostics (Change #11 · Task 3.2)", () => {
  test("UI_TEXT_LAYOUT fits 16-attribute floor and GLSL/WGSL enforce highp & derivative uniformity", () => {
    // 1 (aPosition) + 15 instanced attributes = 16 total (WebGL2/WebGPU floor).
    expect(1 + Object.keys(UI_TEXT_LAYOUT).length).toBeLessThanOrEqual(16);
    expect(UI_TEXT_GL_FRAGMENT.startsWith("#version 300 es\nprecision highp float;")).toBe(true);
    expect(UI_TEXT_GL_FRAGMENT).toContain("col = (fg + sh * (1.0 - fg.a)) * vShadowShift.z;");

    const wgsl = uiTextWgsl();
    expect(wgsl).toContain("col = (fg + sh * (1.0 - fg.a)) * in.vShadowShift.z;");
    const dpdxIdx = wgsl.indexOf("dpdx(");
    const firstIfIdx = wgsl.indexOf("if (clipCov <= 0.0)");
    expect(dpdxIdx).toBeGreaterThan(0);
    expect(dpdxIdx).toBeLessThan(firstIfIdx);
  });

  test("Half-opacity label matches isolated reference within 2/255 over black, white, and transparent with 0 extra RTs", async () => {
    // Verify channel-by-channel premultiplied agreement over black, white, and transparent backgrounds.
    const backgrounds: readonly (readonly [number, number, number, number])[] = [
      [0, 0, 0, 1], // black
      [1, 1, 1, 1], // white
      [0, 0, 0, 0], // transparent
    ];
    const samples: readonly {
      readonly fg: readonly [number, number, number, number];
      readonly sh: readonly [number, number, number, number];
    }[] = [
      { fg: [1, 0.2, 0.2, 1], sh: [0, 0, 0, 0.85] }, // opaque glyph over shadow
      { fg: [0, 0, 0, 0], sh: [0, 0, 0, 0.85] }, // shadow-only tail
      { fg: [0.5, 0.1, 0.1, 0.5], sh: [0, 0, 0, 0.85] }, // antialiased glyph edge over shadow
    ];
    for (const bg of backgrounds) {
      for (const { fg, sh } of samples) {
        const combined = compositeCombinedShadowOver(fg, sh, 0.5, bg);
        const ref = isolatedGroupReference(fg, sh, 0.5, bg);
        for (let ch = 0; ch < 4; ch++) {
          const diff255 = Math.abs(Math.round(combined[ch]! * 255) - Math.round(ref[ch]! * 255));
          expect(diff255).toBeLessThanOrEqual(2);
        }
      }
    }
    // Verify cascade differs visibly on opaque glyph over shadow (retaining per-item multiplication).
    const isoWhite = isolatedGroupReference([1, 0, 0, 1], [0, 0, 0, 0.8], 0.5, [1, 1, 1, 1]);
    const casWhite = cascadeReference([1, 0, 0, 1], [0, 0, 0, 0.8], 0.5, [1, 1, 1, 1]);
    expect(Math.abs(isoWhite[0]! - casWhite[0]!) * 255).toBeGreaterThan(30);

    // Mount a single ordinary shadowed label at opacity 0.5 in UiSync and verify 0 CanvasGroup targets!
    await withHeadlessDom(async () => {
      const { basePlatform, renderPlugin, getPixiRender, rec } = buildUiApp(
        "webgl",
        undefined,
        undefined,
        { trackMasksAndGroups: true },
      );
      await runTest(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp()
                .use(assetsPlugin)
                .use(transformPlugin)
                .use(spritePlugin)
                .use(renderPlugin)
                .use(textPlugin({ glyphs: fixedGlyphs }))
                .use(pixiText())
                .use(uiPlugin({ platform: basePlatform }))
                .use(pixiUi()),
            );
            const ui = app.get(UiApi);
            const mode = signal<"group" | "cascade">("group");
            let label!: UiNode;
            let parent!: UiNode;
            ui.mount(
              () => [
                (parent = Box(
                  { opacity: 0.5, opacityMode: mode },
                  Text("A", { fontSize: 20, textShadow: { x: 1, y: 1, color: "#000000cc" } }),
                )),
                (label = Text("HP 100", {
                  letterSpacing: 5,
                  fontSize: 20,
                  color: "#ffffff",
                  opacity: 0.5,
                  textShadow: { x: 1, y: 1, color: "#000000cc" },
                })),
              ],
              { safeArea: false },
            );

            app.frame(1 / 60);
            const stage = (getPixiRender() as unknown as { stage: Container }).stage;
            rec.renderUiRoot(stage);
            const leaves: Container[] = [];
            collectOrderedLeaves(stage, leaves);
            const texts = leaves.filter((c) => c instanceof UiTextView);
            expect(texts).toHaveLength(2);
            for (const text of texts) {
              expect(text.segments).toHaveLength(1);
              expect(text.segments[0]!.data[26]).toBe(1);
              expect(text.groupColorAlpha >>> 24).toBe(128);
            }
            const draw = rec.draws.find((d) => d.instances?.[42] === 1)!;
            expect(draw.instances![41]).toBeCloseTo(128 / 255, 5);
            expect(parent.canvasGroup).toBe(false);
            expect(ui.diagnostics.groups).toEqual([]);
            expect(label.canvasGroup).toBe(false);
            mode.set("cascade");
            app.frame(1 / 60);
            expect(texts[0]!.segments).toHaveLength(2);
            expect(texts[0]!.segments[0]!.data[26]).toBe(0);
            mode.set("group");
            app.frame(1 / 60);
            expect(texts[0]!.segments).toHaveLength(1);
            expect(ui.diagnostics.groupBytes).toBe(0);
          }),
        ),
      );
    });
  });

  test("Overlapping glyphs and blur allocate isolated CanvasGroups with visible bytes & reason while adjacent cascade stays ungrouped", async () => {
    await withHeadlessDom(async () => {
      const { basePlatform, renderPlugin, getPixiRender, rec } = buildUiApp(
        "webgl",
        undefined,
        undefined,
        { trackMasksAndGroups: true },
      );
      await runTest(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp()
                .use(assetsPlugin)
                .use(transformPlugin)
                .use(spritePlugin)
                .use(renderPlugin)
                .use(textPlugin({ glyphs: fixedGlyphs }))
                .use(pixiText())
                .use(uiPlugin({ platform: basePlatform }))
                .use(pixiUi()),
            );
            const ui = app.get(UiApi);
            let overlapping!: UiNode;
            let offscreen!: UiNode;
            let ancestor!: UiNode;
            let blurredGroup!: UiNode;
            let cascadeLabel!: UiNode;
            ui.mount(
              () => [
                (offscreen = Box(
                  {
                    position: "absolute",
                    left: 2000,
                    width: 200,
                    height: 100,
                    background: 1,
                    opacity: 0.5,
                  },
                  Box({ width: 100, height: 50, background: 2 }),
                )),
                (ancestor = Box(
                  { opacity: 0.5 },
                  Text("WW", {
                    fontSize: 20,
                    letterSpacing: -5,
                    textShadow: { x: 3, y: 2, color: "#000000cc" },
                  }),
                )),
                // Overlapping shadowed label (huge shadow shift overlapping neighboring glyph).
                (overlapping = Text("WWWW", {
                  fontSize: 20,
                  letterSpacing: -6,
                  color: "#ffffff",
                  opacity: 0.5,
                  textShadow: { x: 6, y: 2, color: "#000000cc" },
                })),
                // Backdrop-blur group with multi-part children.
                (blurredGroup = Box(
                  {
                    width: 120,
                    height: 60,
                    background: "#112233aa",
                    backdropBlur: 8,
                    opacity: 0.6,
                  },
                  Text("Blur", { fontSize: 16 }),
                )),
                // Adjacent explicit cascade label retains per-item multiplication with 0 CanvasGroup RT.
                (cascadeLabel = Text("CASCADE", {
                  fontSize: 20,
                  color: "#ffffff",
                  opacity: 0.5,
                  opacityMode: "cascade",
                  textShadow: { x: 2, y: 2, color: "#000000cc" },
                })),
              ],
              { safeArea: false },
            );

            app.frame(1 / 60);

            expect(overlapping.canvasGroup).toBe(true);
            expect(blurredGroup.canvasGroup).toBe(true);
            expect(cascadeLabel.canvasGroup).toBe(false);

            expect(ancestor.canvasGroup).toBe(true);
            expect(ui.diagnostics.groupBytes).toBe(0);
            const stage = (getPixiRender() as unknown as { stage: Container }).stage;
            rec.renderUiRoot(stage);
            const diag = ui.diagnostics;
            expect(diag.groups.some((g) => g.nodeId === offscreen.id)).toBe(false);
            expect(diag.groups.some((g) => g.nodeId === ancestor.id)).toBe(true);
            for (const group of diag.groups)
              expect(group.bytes).toBe(group.width * group.height * 4);
            expect(diag.groupBytes).toBeGreaterThan(0);
            const overlapEntry = diag.groups.find((g) => g.nodeId === overlapping.id);
            const blurEntry = diag.groups.find((g) => g.nodeId === blurredGroup.id);
            const cascadeEntry = diag.groups.find((g) => g.nodeId === cascadeLabel.id);

            expect(overlapEntry).toBeDefined();
            expect(overlapEntry!.reason).toBe("overlapping-glyphs");
            expect(overlapEntry!.bytes).toBeGreaterThan(0);

            expect(blurEntry).toBeDefined();
            expect(blurEntry!.reason).toBe("backdrop-blur");
            expect(blurEntry!.bytes).toBeGreaterThan(0);

            expect(cascadeEntry).toBeUndefined();
          }),
        ),
      );
    });
  });
});
