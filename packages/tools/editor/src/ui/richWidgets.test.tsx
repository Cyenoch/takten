import type { ColorStop, Curve } from "@takten/tween";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { openWebView } from "@takten/tools-host";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { editorStyles } from "../styles";
import { compileEditorTestModule } from "./testBundle";
import type * as ColorPickerMod from "./colorPicker";
import type * as CurveInputMod from "./curveInput";
import type * as GradientInputMod from "./gradientInput";

setDefaultTimeout(30_000);

interface CompiledHelpers {
  readonly clearRecentColors: typeof ColorPickerMod.clearRecentColors;
  readonly getRecentColors: typeof ColorPickerMod.getRecentColors;
  readonly recordRecentColor: typeof ColorPickerMod.recordRecentColor;
  readonly CURVE_PRESETS: typeof CurveInputMod.CURVE_PRESETS;
  readonly flipCurveHorizontal: typeof CurveInputMod.flipCurveHorizontal;
  readonly invertCurveVertical: typeof CurveInputMod.invertCurveVertical;
  readonly GRADIENT_PRESETS: typeof GradientInputMod.GRADIENT_PRESETS;
  readonly reverseGradientStops: typeof GradientInputMod.reverseGradientStops;
  readonly distributeGradientStops: typeof GradientInputMod.distributeGradientStops;
}

let tempDir = "";
let helpers: CompiledHelpers;
let bundleText = "";
let bundleCss = "";
let resetCss = "";

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "takten-rich-widgets-test-"));
  const uiDir = import.meta.dir;

  ({ mods: helpers } = await compileEditorTestModule<CompiledHelpers>({
    resolveFrom: uiDir,
    code: `
export { clearRecentColors, getRecentColors, recordRecentColor } from ${JSON.stringify(join(uiDir, "colorPicker.tsx"))};
export { CURVE_PRESETS, flipCurveHorizontal, invertCurveVertical } from ${JSON.stringify(join(uiDir, "curveInput.tsx"))};
export { distributeGradientStops, GRADIENT_PRESETS, reverseGradientStops } from ${JSON.stringify(join(uiDir, "gradientInput.tsx"))};
`,
  }));

  const entry = join(tempDir, "entry.tsx");
  await Bun.write(
    entry,
    `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { ColorInput, CurveInput, DraftRevision, GradientInput, TooltipProvider } from ${JSON.stringify(join(uiDir, "index.ts"))};
import { clearRecentColors, ColorPicker, getRecentColors, recordRecentColor } from ${JSON.stringify(join(uiDir, "colorPicker.tsx"))};

const logs = {
  colorChanges: [],
  opaqueChanges: [],
  colorDrags: [],
  curveChanges: [],
  gradientChanges: [],
  unhandledRejections: [],
};

window.addEventListener("unhandledrejection", (event) => {
  logs.unhandledRejections.push(String(event.reason));
});

const easingName = (name) => name;

function Harness() {
  const [color, setColor] = useState("#ff440080");
  const [revision, setRevision] = useState(0);
  const [opaqueColor, setOpaqueColor] = useState("#224466");
  const [showStandalone, setShowStandalone] = useState(true);
  const [curve, setCurve] = useState([
    { t: 0, v: 0, ease: "quadIn" },
    { t: 0.25, v: 0.8 },
    { t: 1, v: 1 },
  ]);
  const [stops, setStops] = useState([
    { t: 0, color: "#ff0000" },
    { t: 0.2, color: "#00ff00" },
    { t: 0.9, color: "#0000ff" },
    { t: 1, color: "#ffffff00" },
  ]);
  const [pickerKey, setPickerKey] = useState(0);

  const makeColorDrag = () => {
    const start = color;
    const entry = { start, updates: [], outcome: null };
    logs.colorDrags.push(entry);
    return {
      update(next) {
        entry.updates.push(next);
        setColor(next);
      },
      commit() {
        entry.outcome = "commit";
      },
      bail() {
        entry.outcome = "bail";
        setColor(start);
      },
    };
  };

  window.__rw = {
    logs,
    getState: () => ({ color, opaqueColor, showStandalone, curve, stops, recent: getRecentColors() }),
    setColor,
    receiveColor: (value) => flushSync(() => {
      setRevision((current) => current + 1);
      setColor(value);
    }),
    setOpaqueColor,
    setShowStandalone,
    setCurve,
    setStops,
    remountPicker: () => setPickerKey((k) => k + 1),
    clearRecent: () => clearRecentColors(),
    seedRecent: (list) => {
      clearRecentColors();
      for (const c of list) recordRecentColor(c);
    },
    resetAll: () => {
      logs.colorChanges.length = 0;
      logs.opaqueChanges.length = 0;
      logs.colorDrags.length = 0;
      logs.curveChanges.length = 0;
      logs.gradientChanges.length = 0;
      logs.unhandledRejections.length = 0;
      clearRecentColors();
      setShowStandalone(true);
      setColor("#ff440080");
      setOpaqueColor("#224466");
      setCurve([
        { t: 0, v: 0, ease: "quadIn" },
        { t: 0.25, v: 0.8 },
        { t: 1, v: 1 },
      ]);
      setStops([
        { t: 0, color: "#ff0000" },
        { t: 0.2, color: "#00ff00" },
        { t: 0.9, color: "#0000ff" },
        { t: 1, color: "#ffffff00" },
      ]);
      setPickerKey((k) => k + 1);
    },
  };

  return (
    <TooltipProvider>
      <div style={{ width: "300px", padding: "12px", display: "grid", gap: "16px" }}>
        <DraftRevision value={revision}>
        <div id="color-input-box">
          <ColorInput
            label="Tint"
            alphaLabel="Opacity"
            value={color}
            onChange={(next) => {
              logs.colorChanges.push(next);
              setColor(next);
            }}
            onDrag={makeColorDrag}
          />
        </div>
        </DraftRevision>
        <div id="opaque-picker">
          <ColorPicker
            key={"opaque-" + pickerKey}
            label="Base"
            alphaLabel={undefined}
            value={opaqueColor}
            onChange={(next) => {
              logs.opaqueChanges.push(next);
              setOpaqueColor(next);
            }}
            onDrag={() => ({
              update: setOpaqueColor,
              commit: () => {},
              bail: () => {},
            })}
          />
        </div>
        {showStandalone && (
          <div id="standalone-picker">
            <ColorPicker
              key={pickerKey}
              label="Accent"
              alphaLabel="Alpha"
              value={color}
              onChange={(next) => {
                logs.colorChanges.push(next);
                setColor(next);
              }}
              onDrag={makeColorDrag}
            />
          </div>
        )}
        <div id="curve-box">
          <CurveInput
            label="Size"
            words={{
              time: "Time",
              value: "Value",
              ease: "Ease",
              easeOf: easingName,
              noEase: "None",
            }}
            value={curve}
            onChange={(next) => {
              logs.curveChanges.push(next);
              setCurve(next);
            }}
            onDrag={() => ({
              update: setCurve,
              commit: () => {},
              bail: () => {},
            })}
          />
        </div>
        <div id="gradient-box">
          <GradientInput
            label="Palette"
            words={{ time: "Time", color: "Color", alpha: "Opacity" }}
            value={stops}
            onChange={(next) => {
              logs.gradientChanges.push(next);
              setStops(next);
            }}
            onDrag={() => ({
              update: setStops,
              commit: () => {},
              bail: () => {},
            })}
          />
        </div>
      </div>
    </TooltipProvider>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
`,
  );

  const styles = editorStyles();
  const resolveWorkspace: import("bun").BunPlugin = {
    name: "resolve-rw-browser-workspace",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
        try {
          return { path: Bun.resolveSync(args.path, uiDir) };
        } catch {
          return undefined;
        }
      });
    },
  };
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: join(tempDir, "browser"),
    naming: "bundle.js",
    target: "browser",
    plugins: [resolveWorkspace, styles.plugin],
  });
  if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
  bundleText = await Bun.file(join(tempDir, "browser", "bundle.js")).text();
  resetCss = await Bun.file(join(uiDir, "reset.css")).text();
  bundleCss = await styles.css();
});

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

describe("Rich widget transform & palette contracts", () => {
  test("recent color LRU deduplicates, caps at 10 items, and promotes re-committed colors", () => {
    const { clearRecentColors, getRecentColors, recordRecentColor } = helpers;
    clearRecentColors();
    for (let i = 0; i < 12; i += 1) {
      const hex = `#${i.toString(16).padStart(2, "0")}0000`;
      recordRecentColor(hex);
    }
    expect(getRecentColors()).toHaveLength(10);
    expect(getRecentColors()[0]).toBe("#0b0000");
    expect(getRecentColors()[9]).toBe("#020000");

    // Re-committing an existing color moves it to the front without duplicating.
    recordRecentColor("#020000ff");
    expect(getRecentColors()).toHaveLength(10);
    expect(getRecentColors()[0]).toBe("#020000");
    clearRecentColors();
  });

  test("CurveInput transforms handle empty, 1-keyframe, overshoot easings, and non-[0, 1] ranges without mutating source", () => {
    const { CURVE_PRESETS, flipCurveHorizontal, invertCurveVertical } = helpers;
    expect(invertCurveVertical([])).toEqual([]);
    expect(flipCurveHorizontal([])).toEqual([]);

    const single: Curve = [{ t: 0.25, v: 0.3 }];
    expect(invertCurveVertical(single)).toEqual([{ t: 0.25, v: 0.7 }]);
    expect(flipCurveHorizontal(single)).toEqual([{ t: 0.75, v: 0.3 }]);

    const constant: Curve = [{ t: 0, v: 1 }];
    expect(invertCurveVertical(constant)).toEqual([{ t: 0, v: 0 }]);

    const overshoot: Curve = [
      { t: 0, v: 0, ease: "backOut" },
      { t: 1, v: 1 },
    ];
    expect(invertCurveVertical(overshoot)).toEqual([
      { t: 0, v: 1, ease: "backOut" },
      { t: 1, v: 0 },
    ]);

    const customRange: Curve = [
      { t: 0, v: 2 },
      { t: 1, v: 5 },
    ];
    const invertedRange = invertCurveVertical(customRange);
    expect(invertedRange).toEqual([
      { t: 0, v: 5 },
      { t: 1, v: 2 },
    ]);
    expect(invertCurveVertical(invertedRange)).toEqual(customRange);

    const source: Curve = Object.freeze([
      Object.freeze({ t: 0, v: 0, ease: "quadIn" }),
      Object.freeze({ t: 0.25, v: 0.8 }),
      Object.freeze({ t: 1, v: 1 }),
    ]);

    const flipped = flipCurveHorizontal(source);
    expect(flipped).toEqual([
      { t: 0, v: 1 },
      { t: 0.75, v: 0.8, ease: "quadOut" },
      { t: 1, v: 0 },
    ]);
    expect(source[0]?.t).toBe(0);
    expect(source[0]?.ease).toBe("quadIn");

    const inverted = invertCurveVertical(source);
    expect(inverted).toEqual([
      { t: 0, v: 1, ease: "quadIn" },
      { t: 0.25, v: 0.2 },
      { t: 1, v: 0 },
    ]);
    expect(source[1]?.v).toBe(0.8);
    expect(CURVE_PRESETS.map((p) => p.title)).toContain("Bell / Pulse");
  });

  test("GradientInput transforms handle empty, equal-position, and 1/2/4-stop gradients stably", () => {
    const { distributeGradientStops, GRADIENT_PRESETS, reverseGradientStops } = helpers;
    expect(reverseGradientStops([])).toEqual([]);
    expect(distributeGradientStops([])).toEqual([]);

    const equalPos: readonly ColorStop[] = [
      { t: 0.5, color: "#111111" },
      { t: 0.5, color: "#222222" },
    ];
    expect(reverseGradientStops(equalPos)).toEqual([
      { t: 0.5, color: "#222222" },
      { t: 0.5, color: "#111111" },
    ]);
    expect(distributeGradientStops(equalPos)).toEqual([
      { t: 0, color: "#111111" },
      { t: 1, color: "#222222" },
    ]);

    const one: readonly ColorStop[] = [{ t: 0.3, color: "#ffffff" }];
    expect(distributeGradientStops(one)).toBe(one);

    const two: readonly ColorStop[] = [
      { t: 0.2, color: "#000000" },
      { t: 0.8, color: "#ffffff" },
    ];
    expect(distributeGradientStops(two)).toEqual([
      { t: 0, color: "#000000" },
      { t: 1, color: "#ffffff" },
    ]);

    const four: readonly ColorStop[] = Object.freeze([
      Object.freeze({ t: 0, color: "#111111" }),
      Object.freeze({ t: 0.1, color: "#222222" }),
      Object.freeze({ t: 0.9, color: "#333333" }),
      Object.freeze({ t: 1, color: "#444444" }),
    ]);
    expect(distributeGradientStops(four)).toEqual([
      { t: 0, color: "#111111" },
      { t: 0.333, color: "#222222" },
      { t: 0.667, color: "#333333" },
      { t: 1, color: "#444444" },
    ]);
    expect(four[1]?.t).toBe(0.1);

    expect(reverseGradientStops(four)).toEqual([
      { t: 0, color: "#444444" },
      { t: 0.1, color: "#333333" },
      { t: 0.9, color: "#222222" },
      { t: 1, color: "#111111" },
    ]);
    expect(GRADIENT_PRESETS.map((p) => p.title)).toContain("Warm Glow");
  });
});

describe("Browser interaction: ColorPicker, ColorInput, CurveInput, and GradientInput", () => {
  test("EyeDropper, Old/New swatch restore, Hex<->RGB mode, recent LRU swatches, drag lifecycle, CurveInput, and GradientInput work end-to-end", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const view = await openWebView({ width: 520, height: 920 });
    const evalWait = async (expr: string, label: string) => {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        if (await view.evaluate(expr)) return;
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await evalWait(`Boolean(window.__rw)`, "harness mounted");

      // 1. EyeDropper absent -> button hidden cleanly (Chromium provides native EyeDropper, so clear it first)
      await view.evaluate(`(() => { delete window.EyeDropper; window.__rw.resetAll(); })()`);
      await evalWait(
        `!document.querySelector('#standalone-picker button[aria-label="Pick color from screen"]')`,
        "EyeDropper button removed after resetAll",
      );

      // 2. EyeDropper present -> sample color, preserve alpha (and keep 6-digit on opaque picker), handle AbortError silently, and surface real errors
      await view.evaluate(`(() => {
        window.__rw.resetAll();
        window.EyeDropper = class {
          open(opts) {
            if (window.__eyeMode === "pending") {
              return new Promise((resolve, reject) => {
                window.__pendingEye = { signal: opts?.signal, resolve, reject };
              });
            }
            if (window.__eyeMode === "abort") {
              const err = new Error("User cancelled");
              err.name = "AbortError";
              return Promise.reject(err);
            }
            if (window.__eyeMode === "fail") {
              return Promise.reject(new Error("Screen permission denied"));
            }
            return Promise.resolve({ sRGBHex: "#12ab34" });
          }
        };
        window.__eyeMode = "pick";
        window.__rw.remountPicker();
      })()`);
      await evalWait(
        `Boolean(document.querySelector('#standalone-picker button[aria-label="Pick color from screen"]'))`,
        "eyedropper button mounted",
      );

      // Pick #12ab34 while alpha is 80 -> commits #12ab3480; opaque picker commits #12ab34
      await view.evaluate(
        `document.querySelector('#standalone-picker button[aria-label="Pick color from screen"]').click()`,
      );
      await evalWait(`window.__rw.getState().color === "#12ab3480"`, "eyedropper color applied");
      expect(await view.evaluate(`window.__rw.getState().recent[0]`)).toBe("#12ab3480");

      await view.evaluate(
        `document.querySelector('#opaque-picker button[aria-label="Pick color from screen"]').click()`,
      );
      await evalWait(
        `window.__rw.getState().opaqueColor === "#12ab34"`,
        "opaque eyedropper color applied without alpha",
      );

      // AbortError cancel -> no error alert, no unhandled rejection, color stays #12ab3480
      await view.evaluate(`(() => {
        window.__eyeMode = "abort";
        document.querySelector('#standalone-picker button[aria-label="Pick color from screen"]').click();
      })()`);
      await Bun.sleep(40);
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe("#12ab3480");
      expect(
        await view.evaluate(`Boolean(document.querySelector('#standalone-picker [role="alert"]'))`),
      ).toBe(false);
      expect(await view.evaluate(`window.__rw.logs.unhandledRejections`)).toEqual([]);

      // Real error -> surfaced explicitly via role="alert"
      await view.evaluate(`(() => {
        window.__eyeMode = "fail";
        document.querySelector('#standalone-picker button[aria-label="Pick color from screen"]').click();
      })()`);
      await evalWait(
        `Boolean(document.querySelector('#standalone-picker [role="alert"]'))`,
        "eyedropper error surfaced",
      );
      expect(
        await view.evaluate(
          `document.querySelector('#standalone-picker [role="alert"]').textContent`,
        ),
      ).toContain("Screen permission denied");

      // 3. Old/New comparison swatch -> clicking old half restores initial #ff440080
      await view.evaluate(
        `document.querySelector('#standalone-picker button[aria-label="Restore previous color #ff440080"]').click()`,
      );
      await evalWait(`window.__rw.getState().color === "#ff440080"`, "old swatch restored");

      // 4. Hex <-> RGB mode toggle, validation, Enter commit, and Escape revert
      const setInputAndKey = (
        selector: string,
        text: string,
        key: "Enter" | "Escape",
        expectInvalid = false,
      ) =>
        view.evaluate(`(async () => {
          const input = document.querySelector(${JSON.stringify(selector)});
          input.focus();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, ${JSON.stringify(text)});
          input.dispatchEvent(new Event("input", { bubbles: true }));
          const deadline = Date.now() + 2000;
          if (${JSON.stringify(expectInvalid)}) {
            while (input.getAttribute("aria-invalid") !== "true" && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 5));
            }
          } else {
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          }
          const invalidBeforeKey = input.getAttribute("aria-invalid");
          input.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true }));
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return { invalidBeforeKey, valueAfter: input.value, invalidAfterKey: input.getAttribute("aria-invalid") };
        })()`);

      // Invalid hex shows aria-invalid, Enter refuses commit with alert, Escape reverts
      const badHex = (await setInputAndKey(
        '#standalone-picker input[aria-label="Accent hex value"]',
        "#zzzzzz",
        "Enter",
        true,
      )) as { invalidBeforeKey: string; invalidAfterKey: string };
      expect(badHex.invalidBeforeKey).toBe("true");
      expect(badHex.invalidAfterKey).toBe("true");
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe("#ff440080");

      await view.evaluate(`(() => {
        const input = document.querySelector('#standalone-picker input[aria-label="Accent hex value"]');
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      })()`);
      await evalWait(
        `document.querySelector('#standalone-picker input[aria-label="Accent hex value"]').value === "#ff440080"`,
        "hex escaped back to committed value",
      );

      // Valid hex Enter commit
      await setInputAndKey(
        '#standalone-picker input[aria-label="Accent hex value"]',
        "#3366ccff",
        "Enter",
      );
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe("#3366ccff");

      // Switch to RGB mode -> shows 51, 102, 204, 100
      await view.evaluate(`(() => {
        const btn = [...document.querySelectorAll('#standalone-picker [role="group"][aria-label="Accent format"] button')]
          .find((el) => el.textContent === "RGB");
        btn.click();
      })()`);
      await evalWait(
        `Boolean(document.querySelector('#standalone-picker input[aria-label="Accent R"]'))`,
        "RGB inputs rendered",
      );
      expect(
        await view.evaluate(`({
          r: document.querySelector('#standalone-picker input[aria-label="Accent R"]').value,
          g: document.querySelector('#standalone-picker input[aria-label="Accent G"]').value,
          b: document.querySelector('#standalone-picker input[aria-label="Accent B"]').value,
          a: document.querySelector('#standalone-picker input[aria-label="Accent A"]').value,
        })`),
      ).toEqual({ r: "51", g: "102", b: "204", a: "100" });

      // Invalid R > 255 flagged, Escape reverts to 51; valid R=255 Enter commits #ff66ccff
      const badR = (await setInputAndKey(
        '#standalone-picker input[aria-label="Accent R"]',
        "300",
        "Enter",
        true,
      )) as { invalidBeforeKey: string };
      expect(badR.invalidBeforeKey).toBe("true");
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe("#3366ccff");

      await view.evaluate(`(() => {
        document.querySelector('#standalone-picker input[aria-label="Accent R"]')
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      })()`);
      await evalWait(
        `document.querySelector('#standalone-picker input[aria-label="Accent R"]').value === "51"`,
        "RGB R reverted on Escape",
      );

      await setInputAndKey('#standalone-picker input[aria-label="Accent R"]', "255", "Enter");
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe("#ff66ccff");

      // Switch back to Hex -> converted #ff66ccff is shown
      await view.evaluate(`(() => {
        const btn = [...document.querySelectorAll('#standalone-picker [role="group"][aria-label="Accent format"] button')]
          .find((el) => el.textContent === "Hex");
        btn.click();
      })()`);
      await evalWait(
        `document.querySelector('#standalone-picker input[aria-label="Accent hex value"]').value === "#ff66ccff"`,
        "Hex input shows converted RGB color",
      );

      // 5. Recent swatch click applies immediately & moves to front
      await view.evaluate(
        `document.querySelector('#standalone-picker button[aria-label="Recent color #12ab3480"]').click()`,
      );
      await evalWait(`window.__rw.getState().color === "#12ab3480"`, "recent swatch applied");
      expect(await view.evaluate(`window.__rw.getState().recent[0]`)).toBe("#12ab3480");

      // 5b. Continuous pointer drag does not spam recent colors mid-drag, pushes once on pointerup, and pushes 0 on pointercancel
      await view.evaluate(`(() => {
        window.__rw.clearRecent();
        window.__rw.setColor("#ff000080");
        window.__rw.logs.colorDrags.length = 0;
      })()`);
      await evalWait(
        `window.__rw.getState().color === "#ff000080" && window.__rw.getState().recent.length === 0`,
        "drag baseline ready",
      );
      await view.evaluate(`(() => {
        const slider = document.querySelector('#standalone-picker [role="slider"][aria-label="Accent"]');
        const captured = new Set();
        slider.setPointerCapture = (id) => captured.add(id);
        slider.hasPointerCapture = (id) => captured.has(id);
        slider.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 200, height: 140, right: 200, bottom: 140 });
        slider.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, button: 0, clientX: 20, clientY: 70, bubbles: true }));
        slider.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 60, clientY: 70, bubbles: true }));
        slider.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
        slider.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 100, clientY: 70, bubbles: true }));
        slider.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 150, clientY: 70, bubbles: true }));
        window.__midDragRecentCount = window.__rw.getState().recent.length;
        slider.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 150, clientY: 70, bubbles: true }));
      })()`);
      expect(await view.evaluate(`window.__midDragRecentCount`)).toBe(0);
      expect(await view.evaluate(`window.__rw.getState().recent.length`)).toBe(1);
      expect(await view.evaluate(`window.__rw.logs.colorDrags[0]?.outcome`)).toBe("commit");

      const committedAfterDrag = (await view.evaluate(`window.__rw.getState().color`)) as string;
      await view.evaluate(`(() => {
        const slider = document.querySelector('#standalone-picker [role="slider"][aria-label="Accent"]');
        slider.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 2, button: 0, clientX: 10, clientY: 120, bubbles: true }));
        slider.dispatchEvent(new PointerEvent("pointermove", { pointerId: 2, clientX: 180, clientY: 20, bubbles: true }));
        slider.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 2, bubbles: true }));
      })()`);
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe(committedAfterDrag);
      expect(await view.evaluate(`window.__rw.getState().recent.length`)).toBe(1);
      expect(await view.evaluate(`window.__rw.logs.colorDrags[1]?.outcome`)).toBe("bail");

      for (const cancel of ["Escape", "lostpointercapture"]) {
        await view.evaluate(`(() => {
          const slider = document.querySelector('#standalone-picker [role="slider"][aria-label="Accent"]');
          const pointer = { pointerId: 3, button: 0, clientX: 75, clientY: 20, bubbles: true };
          slider.dispatchEvent(new PointerEvent("pointerdown", pointer));
          slider.dispatchEvent("${cancel}" === "Escape"
            ? new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
            : new PointerEvent("lostpointercapture", pointer));
          slider.dispatchEvent(new PointerEvent("pointermove", pointer));
          slider.dispatchEvent(new PointerEvent("pointerup", pointer));
        })()`);
        expect(await view.evaluate(`window.__rw.logs.colorDrags.at(-1).outcome`)).toBe("bail");
        expect(await view.evaluate(`window.__rw.getState().color`)).toBe(committedAfterDrag);
        expect(await view.evaluate(`window.__rw.getState().recent.length`)).toBe(1);
      }

      // 5c. ColorInput Popover: Escape on dirty Hex and RGB drafts keeps popover open past the 120ms transition,
      //     reopening after an external color change refreshes Old swatch, and closing aborts pending EyeDropper!
      await view.evaluate(`window.__rw.setColor("#12ab3480")`);
      await evalWait(
        `window.__rw.getState().color === "#12ab3480"`,
        "color set before popover open",
      );
      await view.evaluate(
        `document.querySelector('#color-input-box button[aria-label="Tint"]').click()`,
      );
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input[aria-label="Tint hex value"]'))`,
        "ColorInput popover opened",
      );
      expect(
        await view.evaluate(
          `Boolean(document.querySelector('[role="dialog"] button[aria-label="Restore previous color #12ab3480"]'))`,
        ),
      ).toBe(true);

      // First Escape in Hex mode reverts draft and keeps popover open cleanly past 120ms transition
      const hexEsc = (await setInputAndKey(
        '[role="dialog"] input[aria-label="Tint hex value"]',
        "#bad",
        "Escape",
        true,
      )) as { invalidBeforeKey: string };
      expect(hexEsc.invalidBeforeKey).toBe("true");
      await Bun.sleep(160);
      expect(
        await view.evaluate(`(() => {
          const dialog = document.querySelector('[role="dialog"]');
          const input = dialog?.querySelector('input[aria-label="Tint hex value"]');
          return {
            open: dialog?.hasAttribute("data-open") ?? false,
            ending: dialog?.hasAttribute("data-ending-style") ?? false,
            value: input?.value ?? null,
          };
        })()`),
      ).toEqual({ open: true, ending: false, value: "#12ab3480" });

      const replaceDuringInput = (label: string, draft: string, incoming: string, enter: boolean) =>
        view.evaluate(`(async () => {
          const input = document.querySelector('[role="dialog"] input[aria-label="Tint ${label}"]');
          const count = window.__rw.logs.colorChanges.length;
          input.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "${draft}");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          await new Promise(requestAnimationFrame);
          window.__rw.receiveColor("${incoming}");
          const focused = document.activeElement === input;
          if (${enter}) input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          input.blur();
          await new Promise(requestAnimationFrame);
          return [focused, window.__rw.getState().color, window.__rw.logs.colorChanges.length - count];
        })()`);
      expect(await replaceDuringInput("hex value", "#33445580", "#12bb6680", true)).toEqual([
        true,
        "#12bb6680",
        0,
      ]);

      // First Escape in RGB mode also reverts draft and keeps popover open past 120ms transition
      await view.evaluate(`(() => {
        const btn = [...document.querySelectorAll('[role="dialog"] [role="group"][aria-label="Tint format"] button')]
          .find((el) => el.textContent === "RGB");
        btn.click();
      })()`);
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] input[aria-label="Tint R"]'))`,
        "ColorInput popover switched to RGB",
      );
      const rgbEsc = (await setInputAndKey(
        '[role="dialog"] input[aria-label="Tint R"]',
        "300",
        "Escape",
        true,
      )) as { invalidBeforeKey: string };
      expect(rgbEsc.invalidBeforeKey).toBe("true");
      await Bun.sleep(160);
      expect(
        await view.evaluate(`(() => {
          const dialog = document.querySelector('[role="dialog"]');
          const input = dialog?.querySelector('input[aria-label="Tint R"]');
          return {
            open: dialog?.hasAttribute("data-open") ?? false,
            ending: dialog?.hasAttribute("data-ending-style") ?? false,
            value: input?.value ?? null,
          };
        })()`),
      ).toEqual({ open: true, ending: false, value: "18" });

      expect(await replaceDuringInput("R", "35", "#12ab3480", false)).toEqual([
        true,
        "#12ab3480",
        0,
      ]);

      // Pending EyeDropper inside ColorInput popover is aborted and ignored when popover closes (even during 120ms exit anim)
      await view.evaluate(`(() => {
        window.__eyeMode = "pending";
        window.__pendingEye = null;
        document.querySelector('[role="dialog"] button[aria-label="Pick color from screen"]').click();
      })()`);
      await evalWait(`Boolean(window.__pendingEye)`, "popover EyeDropper pending");
      expect(await view.evaluate(`window.__pendingEye.signal.aborted`)).toBe(false);

      // Dismiss popover with Escape -> aborts immediately while dialog is still in exit transition; late resolve is ignored
      await view.evaluate(`(() => {
        document.querySelector('[role="dialog"] input[aria-label="Tint R"]')
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      })()`);
      await Bun.sleep(30);
      expect(await view.evaluate(`window.__pendingEye.signal.aborted`)).toBe(true);
      await view.evaluate(`window.__pendingEye.resolve({ sRGBHex: "#00ff00" })`);
      await Bun.sleep(40);
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe("#12ab3480");
      await evalWait(
        `!document.querySelector('[role="dialog"]')`,
        "ColorInput popover finished closing",
      );

      // Reopening ColorInput popover after external color change refreshes Old comparison swatch
      await view.evaluate(`window.__rw.setColor("#445566ff")`);
      await evalWait(`window.__rw.getState().color === "#445566ff"`, "external color updated");
      await view.evaluate(
        `document.querySelector('#color-input-box button[aria-label="Tint"]').click()`,
      );
      await evalWait(
        `Boolean(document.querySelector('[role="dialog"] button[aria-label="Restore previous color #445566ff"]'))`,
        "reopened popover refreshed Old comparison swatch",
      );
      await view.evaluate(`(() => {
        document.querySelector('[role="dialog"] input[aria-label="Tint hex value"]')
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      })()`);
      await evalWait(`!document.querySelector('[role="dialog"]')`, "reopened popover closed");

      // Unmounting standalone ColorPicker aborts pending EyeDropper and ignores late resolve
      await view.evaluate(`(() => {
        window.__eyeMode = "pending";
        window.__pendingEye = null;
        document.querySelector('#standalone-picker button[aria-label="Pick color from screen"]').click();
      })()`);
      await evalWait(`Boolean(window.__pendingEye)`, "standalone EyeDropper pending");
      await view.evaluate(`window.__rw.setShowStandalone(false)`);
      await evalWait(
        `!document.querySelector('#standalone-picker')`,
        "standalone picker unmounted",
      );
      await evalWait(`window.__pendingEye.signal.aborted`, "unmounted EyeDropper aborted");
      await view.evaluate(`window.__pendingEye.resolve({ sRGBHex: "#00ff00" })`);
      await Bun.sleep(40);
      expect(await view.evaluate(`window.__rw.getState().color`)).toBe("#445566ff");
      expect(await view.evaluate(`window.__rw.logs.unhandledRejections`)).toEqual([]);

      // 6. CurveInput Presets, Flip Horizontal, Invert Vertical in real UI
      await view.evaluate(
        `document.querySelector('#curve-box button[aria-label="Size presets"]').click()`,
      );
      await evalWait(
        `[...document.querySelectorAll('[role="menuitem"]')].some((el) => el.textContent.includes("Bell / Pulse"))`,
        "curve preset menu opened",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Bell / Pulse")).click()`,
      );
      await evalWait(
        `window.__rw.getState().curve.length === 3 && window.__rw.getState().curve[1]?.v === 1`,
        "Bell / Pulse preset applied",
      );

      await view.evaluate(
        `window.__rw.setCurve([{ t: 0, v: 0, ease: "quadIn" }, { t: 0.25, v: 0.8 }, { t: 1, v: 1 }])`,
      );
      await evalWait(`window.__rw.getState().curve[1]?.t === 0.25`, "curve reset");
      await view.evaluate(
        `document.querySelector('#curve-box button[aria-label="Flip horizontal"]').click()`,
      );
      await evalWait(`window.__rw.getState().curve[1]?.t === 0.75`, "curve flipped horizontally");
      expect(await view.evaluate(`window.__rw.getState().curve`)).toEqual([
        { t: 0, v: 1 },
        { t: 0.75, v: 0.8, ease: "quadOut" },
        { t: 1, v: 0 },
      ]);

      await view.evaluate(
        `document.querySelector('#curve-box button[aria-label="Invert vertical"]').click()`,
      );
      await evalWait(`window.__rw.getState().curve[0]?.v === 0`, "curve inverted vertically");
      expect(await view.evaluate(`window.__rw.getState().curve`)).toEqual([
        { t: 0, v: 0 },
        { t: 0.75, v: 0.2, ease: "quadOut" },
        { t: 1, v: 1 },
      ]);

      // 7. GradientInput Presets, Reverse, Distribute Evenly (4 stops, 2 stops, and 1 stop no-op)
      await view.evaluate(
        `document.querySelector('#gradient-box button[aria-label="Palette presets"]').click()`,
      );
      await evalWait(
        `[...document.querySelectorAll('[role="menuitem"]')].some((el) => el.textContent.includes("Cool Sky"))`,
        "gradient preset menu opened",
      );
      await view.evaluate(
        `[...document.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent.includes("Cool Sky")).click()`,
      );
      await evalWait(
        `window.__rw.getState().stops[1]?.color === "#38bdd2"`,
        "Cool Sky gradient preset applied",
      );

      await view.evaluate(`window.__rw.setStops([
        { t: 0, color: "#111111" },
        { t: 0.1, color: "#222222" },
        { t: 0.9, color: "#333333" },
        { t: 1, color: "#444444" },
      ])`);
      await evalWait(
        `window.__rw.getState().stops.length === 4 && window.__rw.getState().stops[1]?.t === 0.1`,
        "4 stops loaded",
      );

      await view.evaluate(
        `document.querySelector('#gradient-box button[aria-label="Reverse gradient"]').click()`,
      );
      await evalWait(`window.__rw.getState().stops[0]?.color === "#444444"`, "gradient reversed");
      expect(await view.evaluate(`window.__rw.getState().stops`)).toEqual([
        { t: 0, color: "#444444" },
        { t: 0.1, color: "#333333" },
        { t: 0.9, color: "#222222" },
        { t: 1, color: "#111111" },
      ]);

      await view.evaluate(
        `document.querySelector('#gradient-box button[aria-label="Distribute evenly"]').click()`,
      );
      await evalWait(
        `window.__rw.getState().stops[1]?.t === 0.333`,
        "gradient distributed across 4 stops",
      );
      expect(await view.evaluate(`window.__rw.getState().stops`)).toEqual([
        { t: 0, color: "#444444" },
        { t: 0.333, color: "#333333" },
        { t: 0.667, color: "#222222" },
        { t: 1, color: "#111111" },
      ]);

      // 2 stops distribute -> 0, 1
      await view.evaluate(
        `window.__rw.setStops([{ t: 0.25, color: "#000000" }, { t: 0.75, color: "#ffffff" }])`,
      );
      await evalWait(`window.__rw.getState().stops.length === 2`, "2 stops loaded");
      await view.evaluate(
        `document.querySelector('#gradient-box button[aria-label="Distribute evenly"]').click()`,
      );
      await evalWait(`window.__rw.getState().stops[0]?.t === 0`, "2 stops distributed");
      expect(await view.evaluate(`window.__rw.getState().stops`)).toEqual([
        { t: 0, color: "#000000" },
        { t: 1, color: "#ffffff" },
      ]);

      // 1 stop -> Distribute evenly is a safe no-op
      await view.evaluate(`(() => {
        window.__rw.logs.gradientChanges.length = 0;
        window.__rw.setStops([{ t: 0.4, color: "#abcdef" }]);
      })()`);
      await evalWait(`window.__rw.getState().stops.length === 1`, "1 stop loaded");
      await view.evaluate(
        `document.querySelector('#gradient-box button[aria-label="Distribute evenly"]').click()`,
      );
      await Bun.sleep(30);
      expect(await view.evaluate(`window.__rw.getState().stops`)).toEqual([
        { t: 0.4, color: "#abcdef" },
      ]);
      expect(await view.evaluate(`window.__rw.logs.gradientChanges`)).toEqual([]);
    } finally {
      view.close();
      server.stop(true);
    }
  });
});
