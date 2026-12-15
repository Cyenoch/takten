import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { arrange, complete } from "../layout/model";
import { PRESETS } from "../layout/presets";
import type {
  playCanvasCoordinates as PlayCanvasCoordsType,
  viewportOverlayLeft as LeftType,
  viewportOverlayRight as RightType,
} from "./plugin";

let playCanvasCoordinates: typeof PlayCanvasCoordsType;
let viewportOverlayLeft: typeof LeftType;
let viewportOverlayRight: typeof RightType;

beforeAll(async () => {
  const viewportDir = import.meta.dir;
  ({
    mods: { playCanvasCoordinates, viewportOverlayLeft, viewportOverlayRight },
  } = await compileEditorTestModule<{
    readonly playCanvasCoordinates: typeof PlayCanvasCoordsType;
    readonly viewportOverlayLeft: typeof LeftType;
    readonly viewportOverlayRight: typeof RightType;
  }>({
    resolveFrom: viewportDir,
    code: `export { playCanvasCoordinates, viewportOverlayLeft, viewportOverlayRight } from ${JSON.stringify(join(viewportDir, "plugin.tsx"))};\n`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

const PANELS = [
  { id: "entities", area: "left", isTool: false },
  { id: "files", area: "left", isTool: false },
  { id: "components", area: "right", isTool: true },
  { id: "problems", area: "bottom", isTool: false },
] as const;

describe("viewport overlay clearance for floating panels", () => {
  test("clears scaled left float width on wide viewports (>1920px)", () => {
    const layout = complete(PRESETS.default, PANELS);
    expect(layout.regions.left.size).toBe(256);

    // At 2221px width, arrange() scales left region width from 256 to 296px.
    const wideRegions = arrange(layout, {
      panels: PANELS,
      relevant: new Set(),
      empty: new Set(["entities"]),
      away: new Set(),
      choices: [],
      width: 2221,
      height: 1100,
    });
    expect(wideRegions.left.size).toBe(296);

    // Without left float, toolbar stays at standard 8px edge gap.
    expect(viewportOverlayLeft({ floats: {}, regions: wideRegions })).toBe(8);

    // With left float open, toolbar starts after scaled float width + 8px gap (304px), not raw 256 + 8.
    const leftOffset = viewportOverlayLeft({
      floats: { left: "files" },
      regions: wideRegions,
    });
    expect(leftOffset).toBe(304);
    expect(leftOffset).toBeGreaterThan(wideRegions.left.size);
  });

  test("clears standard 1920px left float and right float width", () => {
    const layout = complete(PRESETS.default, PANELS);
    const standardRegions = arrange(layout, {
      panels: PANELS,
      relevant: new Set(["components"]),
      empty: new Set(["entities"]),
      away: new Set(),
      choices: [],
      width: 1920,
      height: 1000,
    });
    expect(standardRegions.left.size).toBe(256);
    expect(viewportOverlayLeft({ floats: { left: "files" }, regions: standardRegions })).toBe(264);

    expect(viewportOverlayRight({ floats: {}, regions: standardRegions })).toBe(8);
    expect(
      viewportOverlayRight({
        floats: { right: "components" },
        regions: standardRegions,
      }),
    ).toBe(standardRegions.right.size + 8);
  });

  test("maps Fit 16:9 letterboxed pointer coordinates to the fitted Play canvas rather than outer container", () => {
    // Outer letterbox host is at (0, 0, 1280x900); centered 16:9 Play canvas sits at (0, 90, 1280x720).
    const outerHost = {
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 1280,
        bottom: 900,
        width: 1280,
        height: 900,
      }),
    } as unknown as HTMLElement;
    const fittedCanvas = {
      getBoundingClientRect: () => ({
        left: 0,
        top: 90,
        right: 1280,
        bottom: 810,
        width: 1280,
        height: 720,
      }),
    };
    const gameContainer = {
      querySelector: (selector: string) => (selector === "canvas" ? fittedCanvas : null),
      getBoundingClientRect: () => ({
        left: 0,
        top: 90,
        right: 1280,
        bottom: 810,
        width: 1280,
        height: 720,
      }),
    } as unknown as HTMLElement;

    expect(playCanvasCoordinates(250, 190, gameContainer, outerHost)).toEqual({ x: 250, y: 100 });

    // Standalone UiPickOverlay with null gameContainer falls back cleanly to event.currentTarget rect.
    expect(playCanvasCoordinates(250, 190, null, outerHost)).toEqual({ x: 250, y: 190 });
  });

  test("maps CSS-scaled Fit 16:9 Play canvas pointer coordinates back to logical viewSize pixels", () => {
    const outerHost = {
      getBoundingClientRect: () => ({
        left: 100,
        top: 80,
        right: 980,
        bottom: 575,
        width: 880,
        height: 495,
      }),
    } as unknown as HTMLElement;
    const scaledCanvas = {
      clientWidth: 1280,
      clientHeight: 720,
      getBoundingClientRect: () => ({
        left: 100,
        top: 80,
        right: 980,
        bottom: 575,
        width: 880,
        height: 495,
      }),
    };
    const gameContainer = {
      querySelector: (selector: string) => (selector === "canvas" ? scaledCanvas : null),
      clientWidth: 1280,
      clientHeight: 720,
      getBoundingClientRect: () => scaledCanvas.getBoundingClientRect(),
    } as unknown as HTMLElement;

    // Clicking the bottom-right corner of the visual 880x495 canvas yields logical (1280, 720).
    expect(playCanvasCoordinates(980, 575, gameContainer, outerHost)).toEqual({ x: 1280, y: 720 });
    // Clicking the center yields logical (640, 360).
    expect(playCanvasCoordinates(540, 327.5, gameContainer, outerHost)).toEqual({ x: 640, y: 360 });
  });
});
