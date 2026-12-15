import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import type { DataRoot, DataSet } from "@takten/commands";
import type { Plugin } from "@takten/core";
import { Read } from "@takten/ecs";
import { ParticleEmitter, Particles, type ParticleEffectDef } from "@takten/particles";
import { headlessForTests } from "@takten/platform/testing";
import { FRAME_ORDER, headlessRender, Render, type DebugShape } from "@takten/render";
import { Sprite } from "@takten/sprite";
import { act, createElement } from "react";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import type { EditorService } from "../../client/editor";
import type { EditorProvider as EditorProviderType } from "../../client/hooks";
import type { Store as StoreType } from "../../client/store";
import type { EditCamera as EditCameraType } from "../../client/viewport/camera";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";
import type { TooltipProvider as TooltipProviderType } from "../../ui/tooltip";
import type { EffectView as EffectViewType } from "./effectView";
import type { EffectPreview as EffectPreviewType, PreviewSettings } from "./preview";

interface CompiledMods {
  readonly EffectView: typeof EffectViewType;
  readonly EffectPreview: typeof EffectPreviewType;
  readonly EditCamera: typeof EditCameraType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly Store: typeof StoreType;
  readonly TooltipProvider: typeof TooltipProviderType;
}

interface DrawOrderProbe {
  readonly gridSprites: Array<{
    readonly visible: boolean;
    readonly zIndex: number;
    readonly layer: number;
    readonly texture: number;
  }>;
  readonly emitterZIndices: number[];
  readonly foregroundDebugShapes: DebugShape[];
  readonly strokeSegments: Array<{
    readonly x0: number;
    readonly y0: number;
    readonly x1: number;
    readonly y1: number;
  }>;
  clearCount: number;
}

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

function makeCanvasRecorder(probe: DrawOrderProbe) {
  let moveX = 0;
  let moveY = 0;
  let lineX = 0;
  let lineY = 0;
  return (width: number, height: number) =>
    ({
      width,
      height,
      getContext: (kind: string) => {
        if (kind !== "2d") return null;
        return {
          strokeStyle: "",
          lineWidth: 1,
          setTransform: () => {},
          clearRect: () => {
            probe.clearCount += 1;
            probe.strokeSegments.length = 0;
          },
          beginPath: () => {},
          moveTo: (x: number, y: number) => {
            moveX = x;
            moveY = y;
          },
          lineTo: (x: number, y: number) => {
            lineX = x;
            lineY = y;
          },
          stroke: () => {
            probe.strokeSegments.push({ x0: moveX, y0: moveY, x1: lineX, y1: lineY });
          },
        };
      },
    }) as unknown as HTMLCanvasElement;
}

const SAMPLE_EFFECT: ParticleEffectDef = {
  max: 32,
  rate: 20,
  duration: 1,
  loop: false,
  lifetime: [0.4, 0.8],
  speed: [30, 80],
  direction: 0,
  spread: Math.PI,
  scale: [1, 2],
};

let mods: CompiledMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  const particlesDir = import.meta.dir;
  const srcDir = dirname(dirname(particlesDir));
  const clientDir = join(srcDir, "client");
  const uiDir = join(srcDir, "ui");
  ({ mods } = await compileEditorTestModule<CompiledMods>({
    resolveFrom: particlesDir,
    code: `
export { EffectView } from ${JSON.stringify(join(particlesDir, "effectView.tsx"))};
export { EffectPreview } from ${JSON.stringify(join(particlesDir, "preview.ts"))};
export { EditCamera } from ${JSON.stringify(join(clientDir, "viewport", "camera.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(uiDir, "tooltip.tsx"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

function makeFakeEditor(StoreCtor: typeof StoreType, file: string): EditorService {
  const data = new Map<string, DataRoot>([[file, SAMPLE_EFFECT as unknown as DataRoot]]) as DataSet;
  return {
    connection: new StoreCtor({
      connection: "open",
      documents: new Map(),
      data,
      assets: [file],
      history: [],
      status: {
        conflicts: [],
        diskProblems: [],
        unsaved: [],
        canUndo: false,
        canRedo: false,
      },
      source: {},
      generatedFiles: [],
    }),
    ui: new StoreCtor({ file, selection: [], propertySearch: "" }),
    running: new StoreCtor({ resolved: null, before: null }),
    extensions: new StoreCtor({
      panels: [],
      fileKinds: [],
      icons: [],
      dataFiles: [],
      actions: [],
    }),
    assetPathOf: (assetFile: string) =>
      assetFile.startsWith("assets/") ? assetFile.slice("assets/".length) : assetFile,
    assetFileOf: (name: string) => (name.startsWith("assets/") ? name : `assets/${name}`),
    report: (error: unknown) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
    attempt: (work: Promise<unknown>) => work,
    editData: () => {},
  } as unknown as EditorService;
}

function makeRenderBoundaryProbePlugin(probe: DrawOrderProbe): Plugin {
  return {
    name: "test.draw-order-probe",
    requires: ["render", "sprite", "particles"],
    build(b) {
      b.presentationFrame(
        "test.draw-order-probe",
        (app) => {
          const { world } = app;
          const sprites = world.query(Read(Sprite));
          const emitters = world.query(Read(ParticleEmitter));
          const [sprite] = sprites.cursors;
          const [emitter] = emitters.cursors;
          const render = app.get(Render);
          // Also validate ParticleEmitter is active via Particles resource.
          app.get(Particles);
          return () => {
            probe.gridSprites.length = 0;
            for (let i = 0, n = sprites.count(); i < n; i++) {
              sprites.seek(i);
              probe.gridSprites.push({
                visible: sprite.visible,
                zIndex: sprite.zIndex,
                layer: sprite.layer,
                texture: sprite.texture,
              });
            }
            probe.emitterZIndices.length = 0;
            for (let i = 0, n = emitters.count(); i < n; i++) {
              emitters.seek(i);
              probe.emitterZIndices.push(emitter.zIndex);
            }
            probe.foregroundDebugShapes.length = 0;
            for (const s of render.debug.shapes) {
              probe.foregroundDebugShapes.push({ ...s, points: [...s.points] });
            }
          };
        },
        FRAME_ORDER.draw - 1,
      );
    },
  };
}

async function openHeadlessPreview(
  editor: EditorService,
  file: string,
  camera: EditCameraType,
  settings: StoreType<PreviewSettings>,
  options: { readonly probe?: DrawOrderProbe; readonly autoStartTick?: boolean } = {},
) {
  const probe: DrawOrderProbe = options.probe ?? {
    gridSprites: [],
    emitterZIndices: [],
    foregroundDebugShapes: [],
    strokeSegments: [],
    clearCount: 0,
  };
  const platform = headlessForTests({ createCanvas: makeCanvasRecorder(probe) });
  const container = {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 640,
      bottom: 360,
      width: 640,
      height: 360,
    }),
  } as unknown as HTMLElement;
  const controller = new AbortController();
  const preview = await mods.EffectPreview.open(
    editor,
    container,
    editor.assetPathOf(file)!,
    camera,
    settings,
    controller.signal,
    {
      platform,
      renderPlugin: headlessRender({ size: { width: 640, height: 360, pixelRatio: 1 } }),
      particleRenderPlugin: makeRenderBoundaryProbePlugin(probe),
      autoStartTick: options.autoStartTick ?? false,
    },
  );
  return { preview, controller, probe };
}

function findButtonByLabel(root: Element, label: string): HTMLButtonElement | null {
  for (const el of root.querySelectorAll("button")) {
    if (el.getAttribute("aria-label") === label) {
      return el as HTMLButtonElement;
    }
  }
  return null;
}

function installCompareDocumentPosition(): () => void {
  const NodeCtor = globalThis.Node as unknown as {
    prototype: { compareDocumentPosition?: (other: unknown) => number };
    DOCUMENT_POSITION_FOLLOWING?: number;
  };
  const prevFlag = NodeCtor.DOCUMENT_POSITION_FOLLOWING;
  const prevMethod = NodeCtor.prototype.compareDocumentPosition;
  NodeCtor.DOCUMENT_POSITION_FOLLOWING = 4;
  NodeCtor.prototype.compareDocumentPosition = function (other: unknown) {
    if (this === other) return 0;
    const flatten = (node: unknown, out: unknown[] = []): unknown[] => {
      out.push(node);
      const kids = (node as { readonly childNodes?: readonly unknown[] }).childNodes ?? [];
      for (const k of kids) flatten(k, out);
      return out;
    };
    const order = flatten(globalThis.document.documentElement);
    const a = order.indexOf(this);
    const b = order.indexOf(other);
    if (a >= 0 && b >= 0) return a < b ? 4 : 2;
    return 4;
  };
  return () => {
    if (prevFlag === undefined) Reflect.deleteProperty(NodeCtor, "DOCUMENT_POSITION_FOLLOWING");
    else NodeCtor.DOCUMENT_POSITION_FOLLOWING = prevFlag;
    if (prevMethod === undefined)
      Reflect.deleteProperty(NodeCtor.prototype, "compareDocumentPosition");
    else NodeCtor.prototype.compareDocumentPosition = prevMethod;
  };
}

describe("Particle Preview ergonomics", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  test("MF-4: preview grid renders in a background world pass strictly behind particles while guides stay in foreground debug overlay", async () => {
    const file = "assets/sparks.particle.json";
    const editor = makeFakeEditor(mods.Store, file);
    const camera = new mods.EditCamera(makeMemoryStorage());
    const settings = new mods.Store<PreviewSettings>({
      playing: false,
      speed: 1,
      background: "dark",
      guides: false,
      grid: false,
    });
    const { preview, controller, probe } = await openHeadlessPreview(
      editor,
      file,
      camera,
      settings,
    );
    cleanups.push(() => {
      controller.abort();
      preview.dispose();
    });

    // With grid=false and guides=false: background grid Sprite is hidden and debug overlay is empty.
    preview.step();
    expect(probe.gridSprites).toHaveLength(1);
    expect(probe.gridSprites[0]!.visible).toBe(false);
    expect(probe.strokeSegments).toHaveLength(0);
    expect(probe.foregroundDebugShapes).toHaveLength(0);

    // Enable grid=true and guides=true:
    // - Background grid Sprite becomes visible with zIndex < ParticleEmitter zIndex (world pass behind particles).
    // - Grid strokes are drawn via EditCamera's viewport transform onto the background canvas texture.
    // - Foreground render.debug contains ONLY emitter guides (no grid lines in foreground overlay).
    settings.set({ grid: true, guides: true });
    preview.step();
    expect(probe.gridSprites[0]!.visible).toBe(true);
    expect(probe.gridSprites[0]!.texture).not.toBe(0);
    expect(probe.gridSprites[0]!.layer).toBe(0);
    expect(probe.emitterZIndices).toHaveLength(1);
    expect(probe.gridSprites[0]!.zIndex).toBeLessThan(probe.emitterZIndices[0]!);
    expect(probe.strokeSegments.length).toBeGreaterThan(0);
    expect(probe.foregroundDebugShapes).toHaveLength(2); // point guide crosshair only (2 lines)

    // Disabling grid hides background Sprite again without disturbing guides.
    settings.set({ grid: false });
    preview.step();
    expect(probe.gridSprites[0]!.visible).toBe(false);
    expect(probe.foregroundDebugShapes).toHaveLength(2);
  });

  test("locked seed produces deterministic particle state across replays while Reroll changes seed", async () => {
    const file = "assets/sparks.particle.json";
    const editor = makeFakeEditor(mods.Store, file);
    const camera = new mods.EditCamera(makeMemoryStorage());
    const settings = new mods.Store<PreviewSettings>({
      playing: false,
      speed: 1,
      background: "dark",
      guides: true,
      seedLocked: true,
    });
    const { preview, controller } = await openHeadlessPreview(editor, file, camera, settings);
    cleanups.push(() => {
      controller.abort();
      preview.dispose();
    });

    const lockedSeed = preview.seed.state.value;
    expect(Number.isInteger(lockedSeed)).toBe(true);
    expect(lockedSeed).toBeGreaterThan(0);

    for (let i = 0; i < 6; i++) preview.step();
    const firstQuads = preview.quads();
    expect(firstQuads.length).toBeGreaterThan(0);

    // Restart while locked keeps the exact same seed and reproduces identical particle positions.
    preview.restart();
    expect(preview.seed.state.value).toBe(lockedSeed);
    for (let i = 0; i < 6; i++) preview.step();
    expect(preview.quads()).toEqual(firstQuads);

    // Reroll generates a new integer seed even when locked, and changes particle outcomes.
    preview.reroll();
    const rerolledSeed = preview.seed.state.value;
    expect(Number.isInteger(rerolledSeed)).toBe(true);
    expect(rerolledSeed).not.toBe(lockedSeed);
    for (let i = 0; i < 6; i++) preview.step();
    const rerolledQuads = preview.quads();
    expect(rerolledQuads.length).toBeGreaterThan(0);
    expect(rerolledQuads).not.toEqual(firstQuads);

    // Unlocked restart also picks a fresh seed.
    settings.set({ seedLocked: false });
    preview.restart();
    expect(preview.seed.state.value).not.toBe(rerolledSeed);
  });

  test("MF-2: single-frame Step pauses playback and always advances +1 step even across non-looping replay boundaries", async () => {
    const file = "assets/sparks.particle.json";
    const editor = makeFakeEditor(mods.Store, file);
    const camera = new mods.EditCamera(makeMemoryStorage());
    const settings = new mods.Store<PreviewSettings>({
      playing: true,
      speed: 1,
      background: "dark",
      guides: true,
      seedLocked: false,
    });
    const { preview, controller } = await openHeadlessPreview(editor, file, camera, settings);
    cleanups.push(() => {
      controller.abort();
      preview.dispose();
    });

    const initialSeed = preview.seed.state.value;
    let expectedStep = preview.stepIndex;
    expect(settings.state.playing).toBe(true);

    // Step 250 fixed frames (~4.17s at 60Hz) covering duration=1s + max lifetime=0.8s + PAUSE=0.4s (~132 steps)
    // and beyond into the next replay: EVERY SINGLE click MUST advance stepIndex by +1 without skipping!
    for (let click = 0; click < 250; click++) {
      preview.step();
      expectedStep += 1;
      expect(settings.state.playing).toBe(false);
      expect(preview.stepIndex).toBe(expectedStep);
    }

    // Confirm a replay actually occurred across the 250 steps (unlocked seed changed on boundary replay).
    expect(preview.seed.state.value).not.toBe(initialSeed);
  });

  test("PreviewBar controls, cancelable wheel zoom clamping, zoom % reset, double-click reset, RAF cancel, and unmount cleanup", async () => {
    const dom = installTestDom({
      clientWidth: () => 640,
      clientHeight: () => 360,
      scrollWidth: () => 640,
      scrollHeight: () => 360,
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 640,
        bottom: 360,
        width: 640,
        height: 360,
      }),
      getComputedStyle: () => ({
        animationName: "none",
        animationDuration: "0s",
        transitionDuration: "0s",
      }),
    });
    cleanups.push(() => dom.cleanup());
    cleanups.push(installCompareDocumentPosition());

    // Control requestAnimationFrame/cancelAnimationFrame so we verify the continuous RAF tick lifecycle.
    const rafHandles = new Set<number>();
    let nextRafId = 1;
    const canceledRafIds: number[] = [];
    const prevRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const prevCaf = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
    Object.defineProperty(globalThis, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: () => {
        const id = nextRafId++;
        rafHandles.add(id);
        return id;
      },
    });
    Object.defineProperty(globalThis, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: (id: number) => {
        rafHandles.delete(id);
        canceledRafIds.push(id);
      },
    });
    cleanups.push(() => {
      if (prevRaf) Object.defineProperty(globalThis, "requestAnimationFrame", prevRaf);
      else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
      if (prevCaf) Object.defineProperty(globalThis, "cancelAnimationFrame", prevCaf);
      else Reflect.deleteProperty(globalThis, "cancelAnimationFrame");
    });

    const file = "assets/sparks.particle.json";
    const editor = makeFakeEditor(mods.Store, file);
    const camera = new mods.EditCamera(makeMemoryStorage());
    const settings = new mods.Store<PreviewSettings>({
      playing: true,
      speed: 1,
      background: "dark",
      guides: true,
    });

    let resolveOpened!: (p: EffectPreviewType) => void;
    const openedPromise = new Promise<EffectPreviewType>((res) => {
      resolveOpened = res;
    });
    const probe: DrawOrderProbe = {
      gridSprites: [],
      emitterZIndices: [],
      foregroundDebugShapes: [],
      strokeSegments: [],
      clearCount: 0,
    };
    const preOpenHandles = new Set<number>();
    const customOpen: typeof EffectPreviewType.open = async (ed, el, path, cam, sett, sig) => {
      for (const id of rafHandles) preOpenHandles.add(id);
      const p = await mods.EffectPreview.open(ed, el, path, cam, sett, sig, {
        platform: headlessForTests({ createCanvas: makeCanvasRecorder(probe) }),
        renderPlugin: headlessRender({ size: { width: 640, height: 360, pixelRatio: 1 } }),
        particleRenderPlugin: makeRenderBoundaryProbePlugin(probe),
        autoStartTick: true,
      });
      resolveOpened(p);
      return p;
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    await act(async () => {
      root.render(
        createElement(
          mods.TooltipProvider,
          null,
          createElement(
            mods.EditorProvider,
            { value: editor },
            createElement(mods.EffectView, {
              file,
              camera,
              settings,
              openPreview: customOpen,
            }),
          ),
        ),
      );
    });
    const preview = await openedPromise;
    await act(async () => {
      await Promise.resolve();
    });

    // Continuous RAF tick scheduled its own pending animation frame on open.
    const previewRafIds = [...rafHandles].filter((id) => !preOpenHandles.has(id));
    expect(previewRafIds).toHaveLength(1);

    const canvas = host.querySelector('[role="img"]')!;
    expect(canvas).not.toBeNull();

    const seedEl = host.querySelector("[data-preview-seed]")!;
    expect(seedEl.textContent).toBe(`#${preview.seed.state.value}`);

    const gridBtn = findButtonByLabel(host, "Toggle grid")!;
    expect(gridBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => gridBtn.click());
    expect(settings.state.grid).toBe(true);
    expect(gridBtn.getAttribute("aria-pressed")).toBe("true");

    const lockBtn = findButtonByLabel(host, "Lock seed")!;
    expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
    act(() => lockBtn.click());
    expect(settings.state.seedLocked).toBe(true);

    const rerollBtn = findButtonByLabel(host, "Reroll seed")!;
    const beforeReroll = preview.seed.state.value;
    act(() => rerollBtn.click());
    expect(preview.seed.state.value).not.toBe(beforeReroll);
    expect(seedEl.textContent).toBe(`#${preview.seed.state.value}`);

    const stepBtn = findButtonByLabel(host, "Step 1 frame")!;
    const stepBefore = preview.stepIndex;
    act(() => stepBtn.click());
    expect(settings.state.playing).toBe(false);
    expect(preview.stepIndex).toBe(stepBefore + 1);

    // Real cancelable wheel event verifies `defaultPrevented` becomes true (suppressing browser page zoom/scroll).
    const makeWheelEvent = (deltaY: number) => {
      const ev = {
        type: "wheel",
        deltaX: 0,
        deltaY,
        deltaMode: 0,
        clientX: 320,
        clientY: 180,
        cancelable: true,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      return ev;
    };

    const singleWheel = makeWheelEvent(-120);
    act(() => {
      canvas.dispatchEvent(singleWheel as unknown as Event);
    });
    expect(singleWheel.defaultPrevented).toBe(true);
    expect(camera.state.zoom).toBeGreaterThan(1);

    act(() => {
      for (let i = 0; i < 40; i++) {
        canvas.dispatchEvent(makeWheelEvent(-120) as unknown as Event);
      }
    });
    expect(camera.state.zoom).toBe(64);
    const resetZoomBtn = findButtonByLabel(host, "Reset zoom (6400%)")!;
    expect(resetZoomBtn.textContent).toBe("6400%");

    act(() => resetZoomBtn.click());
    expect(camera.state.zoom).toBe(1);
    expect(findButtonByLabel(host, "Reset zoom (100%)")?.textContent).toBe("100%");

    act(() => {
      for (let i = 0; i < 40; i++) {
        canvas.dispatchEvent(makeWheelEvent(120) as unknown as Event);
      }
    });
    expect(camera.state.zoom).toBe(0.02);
    expect(findButtonByLabel(host, "Reset zoom (2%)")?.textContent).toBe("2%");

    act(() => {
      canvas.dispatchEvent({ type: "dblclick" } as unknown as Event);
    });
    expect(camera.state.zoom).toBe(1);

    // Unmount removes wheel and dblclick listeners AND cancels the EffectPreview animation frame.
    const movesAtUnmount = camera.moves;
    act(() => root.unmount());
    for (const id of previewRafIds) {
      expect(canceledRafIds).toContain(id);
      expect(rafHandles.has(id)).toBe(false);
    }
    canvas.dispatchEvent(makeWheelEvent(-120) as unknown as Event);
    expect(camera.state.zoom).toBe(1);
    expect(camera.moves).toBe(movesAtUnmount);
  });
});
