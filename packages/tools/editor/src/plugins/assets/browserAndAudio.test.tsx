import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { openWebView } from "@takten/tools-host";
import { defineCommand, EditSession, projectCommands, type DataKind } from "@takten/commands";
import { describeCatalog } from "@takten/session";
import { dataSource } from "@takten/session/client";
import { ComponentRegistry } from "@takten/scene";
import { Schema } from "effect";

import { editorStyles } from "../../styles";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot } from "../../ui/testDomHarness";
import type { TooltipProvider as TooltipProviderType } from "../../ui";
import type { EditorService } from "../../client/editor";
import type { EditorProvider as EditorProviderType } from "../../client/hooks";
import type { Store as StoreType } from "../../client/store";
import type {
  AudioWaveformPreview as AudioWaveformPreviewType,
  claimAudioPreview as ClaimAudioPreviewType,
  clampSeekRatio as ClampSeekRatioType,
  extractWaveformPeaks as ExtractWaveformPeaksType,
  formatAudioDuration as FormatAudioDurationType,
  formatAudioTime as FormatAudioTimeType,
  releaseAudioPreview as ReleaseAudioPreviewType,
  WAVEFORM_BAR_COUNT as WaveformBarCountType,
} from "./audioPreview";
import type { Details as DetailsType } from "./details";
import type { FontSpecimenPreview as FontSpecimenPreviewType } from "./fontPreview";
import type {
  AssetsPanel as AssetsPanelType,
  buildFolderPaneRows as BuildFolderPaneRowsType,
} from "./panel";

setDefaultTimeout(30_000);

interface CompiledAssetsMods {
  readonly AssetsPanel: typeof AssetsPanelType;
  readonly buildFolderPaneRows: typeof BuildFolderPaneRowsType;
  readonly AudioWaveformPreview: typeof AudioWaveformPreviewType;
  readonly claimAudioPreview: typeof ClaimAudioPreviewType;
  readonly releaseAudioPreview: typeof ReleaseAudioPreviewType;
  readonly extractWaveformPeaks: typeof ExtractWaveformPeaksType;
  readonly formatAudioDuration: typeof FormatAudioDurationType;
  readonly formatAudioTime: typeof FormatAudioTimeType;
  readonly Details: typeof DetailsType;
  readonly FontSpecimenPreview: typeof FontSpecimenPreviewType;
  readonly clampSeekRatio: typeof ClampSeekRatioType;
  readonly WAVEFORM_BAR_COUNT: typeof WaveformBarCountType;
  readonly EditorProvider: typeof EditorProviderType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly Store: typeof StoreType;
}

let tempDir = "";
let mods: CompiledAssetsMods;
let createRoot: typeof import("react-dom/client").createRoot;

function buildTestWavBytes(durationSec = 1.2, sampleRate = 8000): ArrayBuffer {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < numSamples; i++) {
    const env = i < numSamples / 2 ? 0.9 : 0.25;
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * env;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return buf;
}

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  tempDir = await mkdtemp(join(tmpdir(), "takten-assets-browser-audio-"));
  const assetsDir = import.meta.dir;
  const srcDir = dirname(dirname(assetsDir));
  const clientDir = join(srcDir, "client");
  ({ mods } = await compileEditorTestModule<CompiledAssetsMods>({
    resolveFrom: assetsDir,
    code: `
export { AssetsPanel, buildFolderPaneRows } from ${JSON.stringify(join(assetsDir, "panel.tsx"))};
export {
  AudioWaveformPreview,
  claimAudioPreview,
  releaseAudioPreview,
  extractWaveformPeaks,
  formatAudioDuration,
  formatAudioTime,
  clampSeekRatio,
  WAVEFORM_BAR_COUNT,
} from ${JSON.stringify(join(assetsDir, "audioPreview.tsx"))};
export { Details } from ${JSON.stringify(join(assetsDir, "details.tsx"))};
export { FontSpecimenPreview } from ${JSON.stringify(join(assetsDir, "fontPreview.tsx"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(srcDir, "ui/index.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

describe("Content Browser responsive multi-pane and AudioWaveformPreview", () => {
  let root: Root | null = null;
  let cleanupDom: (() => void) | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    cleanupDom?.();
    cleanupDom = null;
  });

  test("an asset without a custom inspector offers its registered command and uses the session validator", async () => {
    const { Details, Store, EditorProvider, TooltipProvider } = mods;
    cleanupDom = installTestDom().cleanup;
    const file = "assets/sample.demo.csv";
    const registry = new ComponentRegistry();
    const kind: DataKind = {
      suffix: ".demo.csv",
      normalize: () => ({ raw: "alpha,beta" }),
      serialize: JSON.stringify,
      commands: [
        defineCommand(
          "demo.replace",
          "Replace both columns.",
          Schema.Struct({ file: Schema.String, raw: Schema.String }),
          (draft, { file, raw }) => draft.replaceData(file, { raw }),
        ),
      ],
    };
    const commands = projectCommands({ registry, dataKinds: [kind] });
    const session = new EditSession({
      registry,
      kinds: [kind],
      commands,
      documents: new Map(),
      data: new Map([[file, { raw: "alpha,beta" }]]),
    });
    const catalog = {
      ...describeCatalog(registry, session.commands.values()),
      sources: { [file]: dataSource(file, kind, session.data.get(file)!) },
    };
    const errors: string[] = [];
    const editor = {
      connection: new Store({ documents: session.documents, data: session.data, catalog }),
      project: {},
      document: { kind: "none" },
      extensions: new Store({ documentInspectors: [] }),
      kindOf: () => undefined,
      assetPathOf: () => null,
      canOpen: () => false,
      service: {
        post: async (path: string) => (path.endsWith("Uses") ? { places: [], lines: [] } : 12),
      },
      run: (name: string, input: unknown) => session.run(name, input, "user:test"),
      report: (error: unknown) => errors.push(String(error)),
    } as unknown as EditorService;
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(
        createElement(
          EditorProvider,
          { value: editor },
          createElement(
            TooltipProvider,
            null,
            createElement(Details, {
              file,
              isFolder: false,
              owner: undefined,
              renamed: undefined,
              onRename() {},
              onDelete() {},
            }),
          ),
        ),
      ),
    );
    const click = async (label: string) =>
      act(async () => {
        const button = Array.from(host.querySelectorAll("button")).find(
          (item) => item.textContent === label,
        );
        expect(button).toBeDefined();
        button!.click();
      });
    await click("demo.replace");
    expect(host.textContent).toContain("raw: string");
    await click("Apply");
    expect(errors.join(" ")).toContain("raw");
    expect(errors.join(" ")).toContain(file);
    expect(session.history).toHaveLength(0);
  });

  test("buildFolderPaneRows, extractWaveformPeaks, formatAudioTime, and clampSeekRatio behave deterministically", () => {
    const {
      buildFolderPaneRows,
      extractWaveformPeaks,
      formatAudioTime,
      clampSeekRatio,
      WAVEFORM_BAR_COUNT,
    } = mods;

    const rows = buildFolderPaneRows(
      ["public/assets/audio/theme.wav", "public/assets/textures/hero.png", "scenes/main.scene"],
      {
        emptyFolders: new Set(["public/assets/empty-sfx"]),
        expanded: new Set(["public", "public/assets"]),
        activeFolder: "public/assets/audio",
        rootLabel: "Project",
      },
    );
    expect(rows.map((r) => `${r.depth}:${r.path}:${r.active}`)).toEqual([
      "0::false",
      "1:public:false",
      "2:public/assets:false",
      "3:public/assets/audio:true",
      "3:public/assets/empty-sfx:false",
      "3:public/assets/textures:false",
      "1:scenes:false",
    ]);

    // Active ancestor folders remain explicitly collapsible when omitted from expanded.
    const collapsedRows = buildFolderPaneRows(
      ["public/assets/audio/theme.wav", "scenes/main.scene"],
      {
        expanded: new Set(),
        activeFolder: "public/assets/audio",
        rootLabel: "Project",
      },
    );
    expect(collapsedRows.map((r) => r.path)).toEqual(["", "public", "scenes"]);

    const silent = extractWaveformPeaks(new Float32Array(64), 8);
    expect(silent).toHaveLength(8);
    expect(silent.every((v) => v > 0 && v < 0.3)).toBe(true);

    const dynamic = extractWaveformPeaks([0.2, -1.0, 0.5, 0.1], 2);
    expect(dynamic).toEqual([1, 0.5]);

    const defaultCount = extractWaveformPeaks([0.4, 0.8]);
    expect(defaultCount).toHaveLength(WAVEFORM_BAR_COUNT);

    expect(formatAudioTime(-5)).toBe("0:00");
    expect(formatAudioTime(Number.NaN)).toBe("0:00");
    expect(formatAudioTime(0)).toBe("0:00");
    expect(formatAudioTime(65.8)).toBe("1:05");

    expect(clampSeekRatio(50, { left: 100, width: 200 })).toBe(0);
    expect(clampSeekRatio(200, { left: 100, width: 200 })).toBe(0.5);
    expect(clampSeekRatio(450, { left: 100, width: 200 })).toBe(1);
    expect(clampSeekRatio(100, { left: 0, width: 0 })).toBe(0);
  });

  test("AudioWaveformPreview falls back cleanly without AudioContext and disposes audio/AudioContext/fetch on switch and unmount", async () => {
    const { AudioWaveformPreview, TooltipProvider, WAVEFORM_BAR_COUNT } = mods;
    const dom = installTestDom({
      getBoundingClientRect: () => ({
        left: 10,
        top: 0,
        right: 210,
        bottom: 28,
        width: 200,
        height: 28,
      }),
    });
    cleanupDom = dom.cleanup;

    // 1. Headless fallback with no AudioContext and no Audio global.
    const host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => {
      root = createRoot(host);
      root.render(
        createElement(
          TooltipProvider,
          null,
          createElement(AudioWaveformPreview, { url: "/assets/a.wav" }),
        ),
      );
    });
    expect(host.querySelector("[data-audio-preview]")).not.toBeNull();
    expect(host.querySelectorAll("[data-waveform-bar]")).toHaveLength(WAVEFORM_BAR_COUNT);
    expect(host.querySelector("[data-audio-duration]")?.textContent).toBe("0:00 / 0:00");

    // 2. With AudioContext, Audio, and fetch mocked: verify decode, seek, switch cleanup, and unmount cleanup.
    let closedContexts = 0;
    let abortedFetches = 0;
    const pausedAudio: Array<{ src: string; currentTime: number }> = [];

    const origFetch = globalThis.fetch;
    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    const origAudio = (globalThis as { Audio?: unknown }).Audio;

    class MockAudioContext {
      async decodeAudioData() {
        return {
          duration: 4,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array([0.1, 0.8, 0.4, 0.2]),
        };
      }
      async close() {
        closedContexts++;
      }
    }
    class MockAudio {
      src: string;
      currentTime = 0;
      duration = 4;
      readyState = 4;
      paused = true;
      onloadedmetadata: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(src: string) {
        this.src = src;
      }
      async play() {
        this.paused = false;
      }
      pause() {
        this.paused = true;
        pausedAudio.push({ src: this.src, currentTime: this.currentTime });
      }
    }

    globalThis.fetch = ((_input: unknown, init?: { signal?: AbortSignal }) => {
      init?.signal?.addEventListener("abort", () => {
        abortedFetches++;
      });
      return Promise.resolve(new Response(new ArrayBuffer(8), { status: 200 }));
    }) as typeof fetch;
    (globalThis as { AudioContext?: unknown }).AudioContext = MockAudioContext;
    (globalThis as { Audio?: unknown }).Audio = MockAudio;

    try {
      await act(async () => {
        root!.render(
          createElement(
            TooltipProvider,
            null,
            createElement(AudioWaveformPreview, { url: "/assets/b.wav" }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(host.querySelector("[data-audio-duration]")?.textContent).toBe("0:00 / 0:04");
      expect(closedContexts).toBeGreaterThanOrEqual(1);

      // Start playback, scrub via keyboard ArrowRight, then switch URL -> cleans up active audio.
      const playBtn = host.querySelector("button")!;
      await act(async () => {
        playBtn.click();
        await Promise.resolve();
      });
      const slider = host.querySelector('[role="slider"]') as HTMLElement;
      await act(async () => {
        slider.dispatchEvent({
          type: "keydown",
          key: "ArrowRight",
          bubbles: true,
          preventDefault() {},
        } as unknown as KeyboardEvent);
      });
      expect(host.querySelector("[data-audio-duration]")?.textContent).toBe("0:00 / 0:04");
      expect(Number(slider.getAttribute("aria-valuenow"))).toBeGreaterThan(0);

      // Switch to another asset while previous fetch is aborted on unmount.
      await act(async () => {
        root!.render(
          createElement(
            TooltipProvider,
            null,
            createElement(AudioWaveformPreview, { url: "/assets/c.wav" }),
          ),
        );
      });
      expect(pausedAudio.some((entry) => entry.src === "/assets/b.wav")).toBe(true);

      await act(async () => {
        root!.unmount();
        root = null;
      });
      expect(abortedFetches).toBeGreaterThanOrEqual(1);
    } finally {
      globalThis.fetch = origFetch;
      if (origAudioCtx === undefined) {
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      } else {
        (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }
      if (origAudio === undefined) {
        delete (globalThis as { Audio?: unknown }).Audio;
      } else {
        (globalThis as { Audio?: unknown }).Audio = origAudio;
      }
    }
  });

  test("AudioWaveformPreview preserves pre-metadata pending seek, ignores stale play rejections, and honors claimAudioPreview exclusion", async () => {
    const { AudioWaveformPreview, claimAudioPreview, releaseAudioPreview, TooltipProvider } = mods;
    const dom = installTestDom({
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 200,
        bottom: 28,
        width: 200,
        height: 28,
      }),
    });
    cleanupDom = dom.cleanup;

    const origFetch = globalThis.fetch;
    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    const origAudio = (globalThis as { Audio?: unknown }).Audio;

    interface DeferredPlay {
      resolve: () => void;
      reject: (err: unknown) => void;
    }
    interface MockDelayedAudioInstance {
      src: string;
      currentTime: number;
      duration: number;
      readyState: number;
      paused: boolean;
      onloadedmetadata: (() => void) | null;
      onended: (() => void) | null;
      onerror: (() => void) | null;
      play: () => Promise<void>;
      pause: () => void;
    }
    const deferredPlays: DeferredPlay[] = [];
    let latestAudio: MockDelayedAudioInstance | null = null;

    class MockFastDecodeAudioContext {
      async decodeAudioData() {
        return {
          duration: 4,
          numberOfChannels: 1,
          getChannelData: () => new Float32Array([0.2, 0.9, 0.4, 0.1]),
        };
      }
      async close() {}
    }

    function makeDelayedAudio(src: string): MockDelayedAudioInstance {
      const instance: MockDelayedAudioInstance = {
        src,
        currentTime: 0,
        duration: 4,
        readyState: 0,
        paused: true,
        onloadedmetadata: null,
        onended: null,
        onerror: null,
        play() {
          instance.paused = false;
          return new Promise<void>((resolve, reject) => {
            deferredPlays.push({ resolve, reject });
          });
        },
        pause() {
          instance.paused = true;
        },
      };
      latestAudio = instance;
      return instance;
    }

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(new ArrayBuffer(8), { status: 200 }),
      )) as unknown as typeof fetch;
    (globalThis as { AudioContext?: unknown }).AudioContext = MockFastDecodeAudioContext;
    (globalThis as { Audio?: unknown }).Audio = makeDelayedAudio;

    try {
      const host = document.createElement("div");
      document.body.appendChild(host);
      await act(async () => {
        root = createRoot(host);
        root.render(
          createElement(
            TooltipProvider,
            null,
            createElement(AudioWaveformPreview, { url: "/assets/delayed.wav" }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(host.querySelector("[data-audio-duration]")?.textContent).toBe("0:00 / 0:04");
      const slider = host.querySelector('[role="slider"]') as HTMLElement;
      const playBtn = host.querySelector("button")!;

      // Scrub to ~2.0s before Audio is instantiated (readyState === 0).
      await act(async () => {
        slider.dispatchEvent({
          type: "pointerdown",
          button: 0,
          clientX: 100,
          bubbles: true,
          preventDefault() {},
        } as unknown as PointerEvent);
        slider.dispatchEvent({
          type: "pointerup",
          button: 0,
          clientX: 100,
          bubbles: true,
        } as unknown as PointerEvent);
      });

      // Play (gen 1): pendingTime survives readyState === 0 until loadedmetadata fires.
      await act(async () => {
        playBtn.click();
      });
      expect(latestAudio).not.toBeNull();
      expect(latestAudio!.currentTime).toBe(0);
      await act(async () => {
        latestAudio!.readyState = 1;
        latestAudio!.onloadedmetadata?.();
      });
      expect(latestAudio!.currentTime).toBeCloseTo(2, 5);

      await act(async () => {
        playBtn.click(); // Stop -> gen 2
      });
      await act(async () => {
        playBtn.click(); // Play -> gen 3
      });
      expect(playBtn.getAttribute("aria-label")).toBe("Stop audio preview");

      // Stale rejection from the first play() attempt must NOT reset current playing state.
      await act(async () => {
        deferredPlays[0]!.reject(new Error("aborted"));
        await Promise.resolve();
      });
      expect(playBtn.getAttribute("aria-label")).toBe("Stop audio preview");

      // External claimAudioPreview halts AudioWaveformPreview playback cleanly.
      let externalStopped = false;
      const externalStop = () => {
        externalStopped = true;
      };
      await act(async () => {
        claimAudioPreview(externalStop);
      });
      expect(playBtn.getAttribute("aria-label")).toBe("Play audio preview");
      expect(latestAudio!.paused).toBe(true);

      // Starting AudioWaveformPreview halts the external claimant.
      await act(async () => {
        playBtn.click();
      });
      expect(externalStopped).toBe(true);
      releaseAudioPreview(externalStop);
    } finally {
      globalThis.fetch = origFetch;
      if (origAudioCtx === undefined) {
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      } else {
        (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      }
      if (origAudio === undefined) {
        delete (globalThis as { Audio?: unknown }).Audio;
      } else {
        (globalThis as { Audio?: unknown }).Audio = origAudio;
      }
    }
  });

  test("Browser Chromium: AssetsPanel switches cleanly between narrow, dual-pane, and tri-pane layouts and plays/seeks real WAV audio", async () => {
    const assetsDir = import.meta.dir;
    const srcDir = dirname(dirname(assetsDir));
    const clientDir = join(srcDir, "client");
    const browserDir = join(tempDir, "browser");
    const browserEntry = join(tempDir, "browser-entry.tsx");
    const wavBytes = buildTestWavBytes(1.4);

    await Bun.write(
      browserEntry,
      `
import React from "react";
import { createRoot } from "react-dom/client";
import { AssetsPanel } from ${JSON.stringify(join(assetsDir, "panel.tsx"))};
import { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
import { applyTheme, TooltipProvider } from ${JSON.stringify(join(srcDir, "ui/index.ts"))};
import { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};

const editor = {
  connection: new Store({
    connection: "open",
    documents: new Map([["scenes/main.scene", { kind: "scene", entities: {} }]]),
    data: new Map(),
    assets: ["audio/theme.wav", "audio/hit.wav", "textures/slime.png"],
    history: [],
    status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: false, canRedo: false },
    source: {},
    generatedFiles: [],
  }),
  ui: new Store({ file: "scenes/main.scene", selection: [], propertySearch: "", folds: {}, focus: null }),
  running: new Store({ resolved: null, before: null }),
  extensions: new Store({
    panels: [],
    cards: new Map(),
    fileKinds: [
      { files: /\\.(?:png|webp)$/i, asset: "texture", title: "Image", icon: "sprite", isPicture: true },
      { files: /\\.(?:wav|mp3|ogg)$/i, asset: "sound", title: "Sound", icon: "audioSource" },
      { files: ".scene", title: "Scene", icon: "scene" },
    ],
    icons: [],
    dataFiles: [],
    actions: [],
    fieldControls: [],
  }),
  focusedAsset: new Store({ current: null }),
  project: { assetsFolder: "public/assets/", generatedFiles: [], startScene: "scenes/main.scene" },
  registry: { list: () => [], get: () => undefined, preset: () => undefined },
  document: { kind: "none" },
  allDataKinds: [],
  problemsOf: () => [],
  assetNames: () => new Set(["audio/theme.wav", "audio/hit.wav", "textures/slime.png"]),
  assetFileOf: (p) => "public/assets/" + p,
  assetPathOf: (f) => (f.startsWith("public/assets/") ? f.slice("public/assets/".length) : null),
  assetUrl: (p) => "/assets/" + p,
  kindOf: (f) => {
    if (f.endsWith(".scene")) return { files: ".scene", title: "Scene", icon: "scene" };
    if (f.endsWith(".png")) return { files: /\\.(?:png|webp)$/i, asset: "texture", title: "Image", icon: "sprite", isPicture: true };
    if (f.endsWith(".wav")) return { files: /\\.(?:wav|mp3|ogg)$/i, asset: "sound", title: "Sound", icon: "audioSource" };
    return undefined;
  },
  canOpen: (f) => f.endsWith(".scene"),
  nameOf: (_f, entity) => entity ?? "",
  service: {
    post: async (path) => {
      if (path === "/_editor/assetUses") {
        return {
          places: Array.from({ length: 30 }, (_, idx) => ({
            file: "scenes/main.scene",
            path: "entities.hero-" + idx + ".AudioSource.clip",
            entity: "hero-" + idx,
            field: "AudioSource.clip",
          })),
          lines: [],
        };
      }
      if (path === "/_editor/assetSize") return 2048;
      if (path === "/_editor/owners") return {};
      if (path === "/_editor/code/tree") return { entries: [] };
      return {};
    },
    get: async () => ({}),
  },
  attempt: (p) => p,
  report: () => {},
  open: () => {},
  showPanel: () => {},
  goTo: () => {},
};

applyTheme("dark", "compact");
window.__setBrowserWidth = (w) => {
  document.getElementById("assets-wrap").style.width = w + "px";
};

createRoot(document.getElementById("root")).render(
  <EditorProvider value={editor}>
    <TooltipProvider>
      <div id="assets-wrap" style={{ width: "280px", height: "520px" }}>
        <AssetsPanel />
      </div>
    </TooltipProvider>
  </EditorProvider>
);
`,
    );

    const styles = editorStyles();
    const resolveWorkspace: import("bun").BunPlugin = {
      name: "resolve-assets-browser-workspace",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("node:") || args.path.startsWith("bun:")) return undefined;
          try {
            return { path: Bun.resolveSync(args.path, clientDir) };
          } catch {
            return undefined;
          }
        });
      },
    };
    const built = await Bun.build({
      entrypoints: [browserEntry],
      outdir: browserDir,
      naming: "bundle.js",
      target: "browser",
      plugins: [resolveWorkspace, styles.plugin],
    });
    if (!built.success) throw new Error(built.logs.map((l) => l.message).join("\n"));
    const bundleText = await Bun.file(join(browserDir, "bundle.js")).text();
    const resetCss = await Bun.file(join(srcDir, "ui", "reset.css")).text();
    const bundleCss = await styles.css();

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/bundle.js") {
          return new Response(bundleText, { headers: { "content-type": "text/javascript" } });
        }
        if (url.pathname.startsWith("/assets/")) {
          const range = req.headers.get("range");
          if (range) {
            const [, rawStart, rawEnd] = /bytes=(\d+)-(\d*)/.exec(range) ?? [];
            const start = Number(rawStart ?? 0);
            const total = wavBytes.byteLength;
            const end = rawEnd ? Math.min(total - 1, Number(rawEnd)) : total - 1;
            return new Response(wavBytes.slice(start, end + 1), {
              status: 206,
              headers: {
                "content-type": "audio/wav",
                "accept-ranges": "bytes",
                "content-range": `bytes ${start}-${end}/${total}`,
              },
            });
          }
          return new Response(wavBytes, {
            headers: { "content-type": "audio/wav", "accept-ranges": "bytes" },
          });
        }
        return new Response(
          `<!doctype html><html><head><meta charset="utf-8"><style>${resetCss}\n${bundleCss}</style></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    const view = await openWebView({ width: 1040, height: 620 });
    const waitFor = async (expr: string, label: string, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await view.evaluate(`Boolean(${expr})`)) return;
        await Bun.sleep(25);
      }
      const diag = await view.evaluate(
        `document.getElementById('root')?.innerHTML?.slice(0, 300) ?? '<none>'`,
      );
      throw new Error(`Timed out waiting for ${label}; root=${diag}`);
    };
    try {
      await view.navigate(`http://127.0.0.1:${server.port}/`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio"]')`,
        "audio folder rendered",
      );

      // Expand audio folder and select theme.wav.
      await view.evaluate(`(() => {
        const row = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio"]');
        row.querySelector('span').click();
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/theme.wav"]')`,
        "theme.wav rendered",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/theme.wav"]').click();
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [data-audio-duration]')?.textContent?.includes("0:01")`,
        "audio duration decoded",
      );

      // 1. Narrow (280px): folder pane hidden, horizontal divider (height = 1), details stacked at bottom.
      const narrow = (await view.evaluate(`(() => {
        const folderPane = document.querySelector('#assets-wrap [data-assets-folder-pane]');
        const divider = document.querySelector('#assets-wrap [data-assets-divider]');
        return {
          folderDisplay: getComputedStyle(folderPane).display,
          dividerHeight: divider.getBoundingClientRect().height,
        };
      })()`)) as { folderDisplay: string; dividerHeight: number };
      expect(narrow.folderDisplay).toBe("none");
      expect(narrow.dividerHeight).toBe(1);

      // 2. Dual-pane (640px): folder pane visible on left, 30 use rows keep list > 0 and details capped at <= 46% with scroll.
      await view.evaluate(`window.__setBrowserWidth(640)`);
      await waitFor(
        `document.querySelector('#assets-wrap section[aria-label="theme.wav"] button[title^="scenes/main.scene"]')`,
        "30 asset uses rendered",
      );
      await waitFor(
        `getComputedStyle(document.querySelector('#assets-wrap [data-assets-folder-pane]')).display !== "none"`,
        "dual-pane folder pane visible",
      );
      const dual = (await view.evaluate(`(() => {
        const wrap = document.querySelector('#assets-wrap');
        const folderPane = document.querySelector('#assets-wrap [data-assets-folder-pane]');
        const list = document.querySelector('#assets-wrap [role="tree"]');
        const divider = document.querySelector('#assets-wrap [data-assets-divider]');
        const details = document.querySelector('#assets-wrap section[aria-label="theme.wav"]');
        const useBtn = details.querySelector('button[title^="scenes/main.scene"]');
        const body = useBtn ? useBtn.parentElement : null;
        return {
          wrapHeight: wrap.getBoundingClientRect().height,
          folderDisplay: getComputedStyle(folderPane).display,
          folderWidth: folderPane.getBoundingClientRect().width,
          listHeight: list.getBoundingClientRect().height,
          detailsHeight: details.getBoundingClientRect().height,
          bodyScrolls: body ? body.scrollHeight > body.clientHeight : false,
          dividerHeight: divider.getBoundingClientRect().height,
        };
      })()`)) as {
        wrapHeight: number;
        folderDisplay: string;
        folderWidth: number;
        listHeight: number;
        detailsHeight: number;
        bodyScrolls: boolean;
        dividerHeight: number;
      };
      expect(dual.folderDisplay).not.toBe("none");
      expect(dual.folderWidth).toBeGreaterThan(150);
      expect(dual.dividerHeight).toBe(1);
      expect(dual.listHeight).toBeGreaterThan(180);
      expect(dual.detailsHeight).toBeLessThanOrEqual(dual.wrapHeight * 0.46 + 2);
      expect(dual.bodyScrolls).toBe(true);

      // Folder pane collapse: home (public/assets) starts expanded, can collapse while active, and re-expands.
      const initiallyHasAudioFolder = (await view.evaluate(
        `Boolean(document.querySelector('#assets-wrap [data-folder-tree-row="public/assets/audio"]'))`,
      )) as boolean;
      expect(initiallyHasAudioFolder).toBe(true);
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [data-folder-tree-row="public/assets"] button[aria-label="Collapse assets"]').click();
      })()`);
      await waitFor(
        `!document.querySelector('#assets-wrap [data-folder-tree-row="public/assets/audio"]')`,
        "active home folder collapsed in folder pane",
      );
      await view.evaluate(`(() => {
        document.querySelector('#assets-wrap [data-folder-tree-row="public/assets"] button[aria-label="Expand assets"]').click();
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [data-folder-tree-row="public/assets/audio"]'))`,
        "active home folder re-expanded in folder pane",
      );

      // 3. Tri-pane (960px): folder pane (left), content (center), vertical divider (width = 1), details (right).
      await view.evaluate(`window.__setBrowserWidth(960)`);
      await waitFor(
        `document.querySelector('#assets-wrap [data-assets-divider]').getBoundingClientRect().width === 1`,
        "tri-pane vertical divider laid out",
      );
      const tri = (await view.evaluate(`(() => {
        const folderPane = document.querySelector('#assets-wrap [data-assets-folder-pane]');
        const list = document.querySelector('#assets-wrap [role="tree"]');
        const divider = document.querySelector('#assets-wrap [data-assets-divider]');
        const details = document.querySelector('#assets-wrap section[aria-label="theme.wav"]');
        const fRect = folderPane.getBoundingClientRect();
        const lRect = list.getBoundingClientRect();
        const dRect = divider.getBoundingClientRect();
        const detRect = details.getBoundingClientRect();
        return {
          folderRight: fRect.right,
          listLeft: lRect.left,
          listRight: lRect.right,
          dividerWidth: dRect.width,
          dividerHeight: dRect.height,
          detailsLeft: detRect.left,
          detailsHeight: detRect.height,
        };
      })()`)) as {
        folderRight: number;
        listLeft: number;
        listRight: number;
        dividerWidth: number;
        dividerHeight: number;
        detailsLeft: number;
        detailsHeight: number;
      };
      expect(tri.folderRight).toBeLessThanOrEqual(tri.listLeft + 1);
      expect(tri.dividerWidth).toBe(1);
      expect(tri.dividerHeight).toBeGreaterThan(300);
      expect(tri.detailsLeft).toBeGreaterThanOrEqual(tri.listRight - 1);
      expect(tri.detailsHeight).toBeGreaterThan(300);

      // 4. Bidirectional audio mutual exclusion between inline tree row and Details AudioWaveformPreview, plus seek.
      await view.evaluate(`(() => {
        const hitRow = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/hit.wav"]');
        hitRow.querySelector('button[aria-label="Play audio preview"]').click();
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/hit.wav"] button[aria-label="Stop audio preview"]')`,
        "inline hit.wav audio button toggled to Stop",
      );

      // Playing theme.wav in Details waveform stops inline hit.wav playback.
      await view.evaluate(`(() => {
        const waveformPlay = document.querySelector('#assets-wrap [data-audio-preview] button[aria-label="Play audio preview"]');
        waveformPlay.click();
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [data-audio-preview] button[aria-label="Stop audio preview"]') && document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/hit.wav"] button[aria-label="Play audio preview"]')`,
        "waveform Play stopped inline hit.wav playback",
      );

      // Playing inline hit.wav again stops Details AudioWaveformPreview playback.
      await view.evaluate(`(() => {
        const hitRow = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/hit.wav"]');
        hitRow.querySelector('button[aria-label="Play audio preview"]').click();
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/hit.wav"] button[aria-label="Stop audio preview"]') && document.querySelector('#assets-wrap [data-audio-preview] button[aria-label="Play audio preview"]')`,
        "inline hit.wav Play stopped Details waveform playback",
      );
      await view.evaluate(`(() => {
        const hitRow = document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/hit.wav"]');
        hitRow.querySelector('button[aria-label="Stop audio preview"]').click();
      })()`);
      await waitFor(
        `document.querySelector('#assets-wrap [role="treeitem"][title="public/assets/audio/hit.wav"] button[aria-label="Play audio preview"]')`,
        "inline audio button toggled back to Play",
      );

      await waitFor(
        `Number(document.querySelector('#assets-wrap [data-audio-waveform]')?.getAttribute('aria-valuemax')) > 0`,
        "theme.wav duration decoded before scrub",
      );
      await view.evaluate(`(() => {
        const slider = document.querySelector('#assets-wrap [data-audio-waveform]');
        const rect = slider.getBoundingClientRect();
        slider.dispatchEvent(new PointerEvent("pointerdown", {
          button: 0,
          clientX: rect.left + rect.width * 0.75,
          bubbles: true,
        }));
        slider.dispatchEvent(new PointerEvent("pointerup", {
          button: 0,
          clientX: rect.left + rect.width * 0.75,
          bubbles: true,
        }));
      })()`);
      await waitFor(
        `Boolean(document.querySelector('#assets-wrap [data-audio-playhead]'))`,
        "audio playhead visible after scrub",
      );
      const scrubResult = (await view.evaluate(`(() => {
        const slider = document.querySelector('#assets-wrap [data-audio-waveform]');
        return {
          valuenow: Number(slider.getAttribute("aria-valuenow")),
          hasPlayhead: !!document.querySelector('#assets-wrap [data-audio-playhead]'),
        };
      })()`)) as { valuenow: number; hasPlayhead: boolean };
      expect(scrubResult.valuenow).toBeGreaterThan(0.8);
      expect(scrubResult.hasPlayhead).toBe(true);
    } finally {
      view.close();
      server.stop(true);
    }
  });

  test("B-18: formats sub-second audio durations, renders font specimen and skinset previews, and refines unused wording", async () => {
    const {
      AudioWaveformPreview,
      Details,
      Store,
      EditorProvider,
      TooltipProvider,
      formatAudioDuration,
    } = mods;
    expect(formatAudioDuration(0.408)).toBe("0:01");
    expect(formatAudioDuration(0)).toBe("0:00");

    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const origFetch = globalThis.fetch;
    const origAudio = globalThis.Audio;
    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    const origFontFace = (globalThis as { FontFace?: unknown }).FontFace;
    globalThis.fetch = (async () =>
      new Response(buildTestWavBytes(0.408, 8000), { status: 200 })) as unknown as typeof fetch;
    (globalThis as { FontFace?: unknown }).FontFace = class {
      loaded = Promise.resolve(this);
      load() {
        return this.loaded;
      }
    };
    (globalThis as { AudioContext?: unknown }).AudioContext = class {
      decodeAudioData() {
        const len = Math.floor(0.408 * 8000);
        const samples = new Float32Array(len).fill(0.5);
        return Promise.resolve({ duration: 0.408, getChannelData: () => samples });
      }
      close() {
        return Promise.resolve();
      }
    };
    globalThis.Audio = class {
      preload = "";
      currentTime = 0;
      duration = 0.408;
      src = "";
      ondurationchange: (() => void) | null = null;
      ontimeupdate: (() => void) | null = null;
      onended: (() => void) | null = null;
      constructor(url: string) {
        this.src = url;
      }
      play() {
        return Promise.resolve();
      }
      pause() {}
    } as unknown as typeof Audio;

    try {
      const host = dom.doc.createElement("div");
      dom.doc.body.appendChild(host);
      root = createRoot(host as unknown as Element);

      // 1. Sub-second AudioWaveformPreview displays 0:00 / 0:01 instead of 0:00 / 0:00
      await act(async () => {
        root!.render(
          createElement(
            TooltipProvider,
            null,
            createElement(AudioWaveformPreview, { url: "/assets/sfx.mp3" }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector("[data-audio-duration]")?.textContent).toBe("0:00 / 0:01");

      // 2. Details renders font specimen preview & hides unused notice when code lines exist; shows new unused copy otherwise
      const connection = new Store({
        documents: new Map(),
        data: new Map<string, unknown>([
          [
            "assets/hero.skinset.json",
            { parts: { hat: { texture: "textures/hat.png" }, cape: { skin: "blue" } } },
          ],
        ]),
        assets: [],
      });
      let codeLines: readonly { file: string; line: number; text: string }[] = [
        { file: "src/hud.ts", line: 12, text: "loadFont('font.woff2')" },
      ];
      const editor = {
        connection,
        document: { kind: "none" as const },
        project: { startScene: "scenes/main.scene" },
        extensions: new Store({ documentInspectors: [] }),
        kindOf: (file: string) =>
          file.endsWith(".woff2")
            ? { id: "font", asset: "font" }
            : file.endsWith(".skinset.json")
              ? { id: "skinset", asset: "skinSet" }
              : undefined,
        assetPathOf: (file: string) => (file.startsWith("assets/") ? file.slice(7) : null),
        assetUrl: (path: string) => `/assets/${path}`,
        canOpen: () => false,
        documentInspectorsFor: () => [],
        service: {
          post: async (path: string) => {
            if (path === "/_editor/assetUses") return { places: [], lines: codeLines };
            if (path === "/_editor/assetSize") return 1024;
            return null;
          },
        },
      } as unknown as EditorService;

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(
              TooltipProvider,
              null,
              createElement(Details, {
                file: "assets/font.woff2",
                isFolder: false,
                owner: undefined,
                renamed: undefined,
                onRename: () => {},
                onDelete: () => {},
              }),
            ),
          ),
        );
      });
      const waitForHost = async (predicate: () => boolean, label: string, timeoutMs = 2_000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate() && Date.now() < deadline) {
          await act(async () => {
            await new Promise((r) => setTimeout(r, 10));
          });
        }
        if (!predicate()) throw new Error(`Timed out waiting for ${label}`);
      };
      await waitForHost(
        () =>
          Boolean(host.querySelector("[data-font-preview]")?.textContent?.includes("AaBbCc")) &&
          host.querySelector('button[aria-label="src/hud.ts:12"]') !== null,
        "font preview and code usage loaded",
      );
      expect(host.querySelector("[data-font-preview]")?.textContent).toContain("AaBbCc");
      expect(host.querySelector('button[aria-label="src/hud.ts:12"]')).not.toBeNull();
      expect(host.textContent).not.toContain("Not referenced");
      expect(host.textContent).not.toContain("Not used");

      // Unused asset shows "Not referenced in scenes or prefabs" when zero code lines exist
      codeLines = [];
      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(
              TooltipProvider,
              null,
              createElement(Details, {
                file: "assets/hero.skinset.json",
                isFolder: false,
                owner: undefined,
                renamed: undefined,
                onRename: () => {},
                onDelete: () => {},
              }),
            ),
          ),
        );
      });
      await waitForHost(
        () =>
          Boolean(host.querySelector("[data-skinset-preview]")?.textContent?.includes("hat")) &&
          Boolean(host.textContent?.includes("Not referenced in scenes or prefabs")),
        "skinset preview loaded",
      );
      expect(host.querySelector("[data-skinset-preview]")?.textContent).toContain("hat");
      expect(host.textContent).toContain("Not referenced in scenes or prefabs");
    } finally {
      globalThis.fetch = origFetch;
      if (origAudio === undefined) delete (globalThis as { Audio?: unknown }).Audio;
      else (globalThis as { Audio?: unknown }).Audio = origAudio;
      if (origAudioCtx === undefined)
        delete (globalThis as { AudioContext?: unknown }).AudioContext;
      else (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      if (origFontFace === undefined) delete (globalThis as { FontFace?: unknown }).FontFace;
      else (globalThis as { FontFace?: unknown }).FontFace = origFontFace;
    }
  });
});
