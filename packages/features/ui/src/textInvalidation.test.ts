import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render } from "@takten/render";
import {
  Text as TextService,
  type TextApi,
  type TextGlyph,
  type TextLayout,
  type TextOptions,
  type TextStyle,
} from "@takten/text";

import { Column, Row, signal, Text, textLayoutOf, UiApi, uiPlugin, type UiNode } from "./index";

/** Deterministic mock TextApi supporting a taller fallback glyph (`★`) and ellipsis truncation. */
function makeMetricTestTextApi(): TextApi {
  const primaryFace = { kind: "canvas", family: "sans", weight: "normal", italic: false } as const;
  const fallbackFace = {
    kind: "canvas",
    family: "fallback-tall",
    weight: "normal",
    italic: false,
  } as const;
  return {
    version: 1,
    message: (k) => k,
    layout(
      text: string,
      style: TextStyle,
      maxWidth = Number.POSITIVE_INFINITY,
      options: TextOptions = {},
    ): TextLayout {
      const charW = style.size * 0.6;
      const baseLineH = Math.round(style.size * (style.lineHeight ?? 1.25));
      const hasFallback = text.includes("★");
      const lineH = hasFallback ? baseLineH + 10 : baseLineH;
      const baselineY = hasFallback ? style.size + 6 : style.size;
      const run = { size: style.size, effects: [] as const };

      let outText = text;
      let truncated = false;
      if (
        Number.isFinite(maxWidth) &&
        text.length * charW > maxWidth &&
        (options.overflow === "ellipsis" || options.overflow === "clip")
      ) {
        const fit = Math.max(0, Math.floor(maxWidth / charW));
        truncated = true;
        if (options.overflow === "ellipsis" && fit > 0) {
          outText = text.slice(0, Math.max(0, fit - 1)) + "…";
        } else {
          outText = text.slice(0, fit);
        }
      }

      const glyphs: TextGlyph[] = [];
      let x = 0;
      for (let i = 0; i < outText.length; i++) {
        const ch = outText[i]!;
        const isEllipsis = truncated && ch === "…";
        glyphs.push({
          text: ch,
          start: i,
          length: 1,
          x,
          y: baselineY,
          advance: charW,
          shift: 0,
          rtl: false,
          inked: ch !== " ",
          run,
          face: (ch === "★" ? fallbackFace : primaryFace) as unknown as TextGlyph["face"],
          ...(isEllipsis ? { mark: true as const } : {}),
        });
        x += charW;
      }

      return {
        width: x,
        minWidth: x,
        height: lineH,
        boxWidth: Number.isFinite(maxWidth) ? maxWidth : x,
        text: outText,
        lines: [
          {
            start: 0,
            end: outText.length,
            width: x,
            x: 0,
            y: 0,
            height: lineH,
            rtl: false,
            boxX: 0,
            boxWidth: Number.isFinite(maxWidth) ? maxWidth : x,
            firstGlyph: 0,
            endGlyph: glyphs.length,
          },
        ],
        glyphs,
        boxes: [],
        truncated,
      };
    },
  };
}

describe("Dependency-aware HUD text updates (Change #11 · Task 3.1)", () => {
  test("Count down and switch fonts (100 fixed counters skip layout; fallback height/baseline and ellipsis propagate immediately)", () => {
    const platform = headlessForTests({
      viewport: {
        width: 1000,
        height: 800,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
      },
    });
    const customText = makeMetricTestTextApi();
    const app = buildTestApp(
      createApp()
        .use(assetsPlugin)
        .use(headlessRender())
        .use({
          name: "text",
          build(b) {
            b.provide(TextService, {
              backend: "test",
              capabilities: { deterministic: true, rollback: true },
              layer: awaitLayer(customText),
            });
          },
        })
        .use(uiPlugin({ platform, scale: 1 })),
    );
    app.get(Render).resize(1000, 800, 1);

    const counters = Array.from({ length: 100 }, (_, i) => signal(`${100 + i}`));
    const nodes: UiNode[] = [];
    let autoParent!: UiNode;

    const ui = app.get(UiApi);
    ui.mount(
      () =>
        (autoParent = Column(
          { position: "absolute", left: 0, top: 0, gap: 2 },
          counters.map((sig, i) =>
            Row(
              { align: "baseline" },
              (nodes[i] = Text(sig, {
                width: 60,
                fontSize: 16,
                textWrap: "none",
                textOverflow: "ellipsis",
              })),
            ),
          ),
        )),
      { safeArea: false },
    );

    // Initial layout & render settle.
    app.frame(1 / 60);
    for (const node of nodes) textLayoutOf(node);
    const parentHeightBefore = autoParent.box.height;
    const node0HeightBefore = nodes[0]!.box.height;

    // Reset diagnostics and tick all 100 fixed-width counters down for 5 frames.
    ui.resetDiagnostics();
    for (let tick = 1; tick <= 5; tick++) {
      for (let i = 0; i < 100; i++) {
        counters[i]!.set(`${99 - tick + i}`);
      }
      app.frame(1 / 60);
      expect(ui.lastPlacements).toBe(0);
    }
    expect(ui.diagnostics.layouts).toBe(0);
    expect(ui.diagnostics.textMeasures).toBe(500);
    expect(autoParent.box.height).toBe(parentHeightBefore);

    // Switch counter 0 to a taller fallback glyph ("★") -> MUST propagate height, baseline, and auto-sized parent on the first frame!
    ui.resetDiagnostics();
    counters[0]!.set("★9");
    app.frame(1 / 60);
    expect(ui.diagnostics.layouts).toBeGreaterThan(0);
    expect(nodes[0]!.box.height).toBe(node0HeightBefore + 10);
    expect(autoParent.box.height).toBe(parentHeightBefore + 10);
    const fallbackLayout = textLayoutOf(nodes[0]!);
    expect(fallbackLayout.glyphs[0]!.y).toBe(22); // shifted baseline!

    // Switch counter 1 to an overly long string that becomes ellipsized -> MUST propagate truncation & layout on the first frame!
    ui.resetDiagnostics();
    counters[1]!.set("999999999999");
    app.frame(1 / 60);
    expect(ui.diagnostics.layouts).toBeGreaterThan(0);
    const ellipsized = textLayoutOf(nodes[1]!);
    expect(ellipsized.truncated).toBe(true);
    expect(ellipsized.text.endsWith("…")).toBe(true);
  });
});

import { Layer } from "effect";
function awaitLayer(api: TextApi) {
  return Layer.succeed(TextService, api);
}
