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
import { authoring as animationAuthoring } from "@takten/animation/authoring";
import type { ClipDoc } from "@takten/animation/documents";
import type { DataRoot } from "@takten/commands";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import type { ClientState, SessionClient } from "@takten/session/client";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Effect } from "effect";

import type { EditorService } from "../../client/editor";
import type { EditorProvider as EditorProviderType } from "../../client/hooks";
import type { ServiceClient } from "../../client/service";
import type { Store as StoreType } from "../../client/store";
import type { EditableProject } from "../../project";
import type { TooltipProvider as TooltipProviderType } from "../../ui";
import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../../ui/testBundle";
import { installTestDom, loadTestCreateRoot, type MiniDomNode } from "../../ui/testDomHarness";
import type {
  ClipEditing as ClipEditingType,
  openClipInAnimationEditing as OpenClipFnType,
} from "./editing";
import type { AnimationPanel as AnimationPanelType } from "./panel";

setDefaultTimeout(30_000);

interface CompiledAnimationMods {
  readonly AnimationPanel: typeof AnimationPanelType;
  readonly ClipEditing: typeof ClipEditingType;
  readonly openClipInAnimationEditing: typeof OpenClipFnType;
  readonly EditorService: typeof EditorService;
  readonly EditorProvider: typeof EditorProviderType;
  readonly TooltipProvider: typeof TooltipProviderType;
  readonly Store: typeof StoreType;
}

let tempDir = "";
let mods: CompiledAnimationMods;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  createRoot = await loadTestCreateRoot();
  tempDir = await mkdtemp(join(tmpdir(), "takten-animation-ux-"));
  const animDir = import.meta.dir;
  const srcDir = dirname(dirname(animDir));
  const clientDir = join(srcDir, "client");
  ({ mods } = await compileEditorTestModule<CompiledAnimationMods>({
    resolveFrom: animDir,
    code: `
export { AnimationPanel } from ${JSON.stringify(join(animDir, "panel.tsx"))};
export { ClipEditing, openClipInAnimationEditing } from ${JSON.stringify(join(animDir, "editing.ts"))};
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { TooltipProvider } from ${JSON.stringify(join(srcDir, "ui/index.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

afterAll(() => (tempDir ? rm(tempDir, { recursive: true, force: true }) : Promise.resolve()));

describe("Animation timeline UX (B-12)", () => {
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

  test("auto-selects newly assigned AnimationPlayer.clip and exposes Open Clip… in AnimationPanel", async () => {
    const {
      AnimationPanel,
      ClipEditing,
      openClipInAnimationEditing,
      EditorService: EditorServiceCtor,
      EditorProvider,
      TooltipProvider,
      Store,
    } = mods;
    const dom = installTestDom();
    cleanupDom = dom.cleanup;
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const memStorage = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => memStorage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStorage.set(k, String(v));
        },
        removeItem: (k: string) => {
          memStorage.delete(k);
        },
      },
    });

    const FILE = "prefabs/hero.prefab";
    const STRIKE_CLIP = "strike.clip.json";
    const IDLE_CLIP = "idle.clip.json";
    const strikeDoc: ClipDoc = { length: 0.18, loop: "none", tracks: {} };
    const idleDoc: ClipDoc = { length: 0.4, loop: "loop", tracks: {} };
    const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
      transformAuthoring,
      spriteAuthoring,
      animationAuthoring,
    );

    const makePrefabDoc = (clip?: string) =>
      parseDocument(
        JSON.stringify({
          root: "hero",
          entities: {
            hero: {
              Transform2D: {},
              AnimationPlayer: clip ? { clip } : {},
            },
          },
        }),
        FILE,
        registry,
      );

    const connectionStore = new Store<ClientState>({
      connection: "open",
      source: "user:test",
      documents: new Map([[FILE, makePrefabDoc()]]),
      assets: [STRIKE_CLIP, IDLE_CLIP],
      data: new Map<string, DataRoot>([
        [`assets/${STRIKE_CLIP}`, strikeDoc as unknown as DataRoot],
        [`assets/${IDLE_CLIP}`, idleDoc as unknown as DataRoot],
      ]),
      startScene: FILE,
      assetsFolder: "assets",
      catalog: { commands: [], definitions: {}, components: {}, presets: [] },
      history: [],
      status: {
        unsaved: [],
        conflicts: [],
        diskProblems: [],
        canUndo: false,
        canRedo: false,
        undoLabel: null,
        redoLabel: null,
        depth: 0,
        revision: 0,
        busy: null,
      },
    });
    const connection = Object.assign(connectionStore, {
      ready: async () => {},
      dispose: () => {},
      run: async () => ({}),
      drag: () => ({ update: () => {}, commit: async () => {}, bail: () => {} }),
      request: async () => ({}),
    }) as unknown as SessionClient;
    const project: EditableProject = {
      name: "test-game",
      assetsFolder: "assets/",
      startScene: FILE,
      codeHash: "h",
      viewSize: { width: 640, height: 360 },
      playedByCode: [],
      services: [],
      generatedFiles: [],
      commands: new Set(),
      registry,
      dataKinds: [],
      animationEvents: [],
      game: { inputs: [], configure: () => Effect.die("unused") },
    };
    const service = {
      get: async () => ({}),
      post: async () => ({}),
      requestJson: async () => ({}),
    } as unknown as ServiceClient;

    const editor = new EditorServiceCtor({ connection, project, service });
    editor.extensions.set({
      fileKinds: [{ id: "clip", asset: "animation", files: ".clip.json" } as never],
    });
    editor.open(FILE);
    editor.select(["hero"]);

    const editing = new ClipEditing(editor);
    const stop = editing.follow();
    try {
      const host = (dom.doc as unknown as { createElement(t: string): MiniDomNode }).createElement(
        "div",
      );
      (dom.doc.body as MiniNodeWithAppend).appendChild(host);
      root = createRoot(host as unknown as Element);

      await act(async () => {
        root!.render(
          createElement(
            EditorProvider,
            { value: editor },
            createElement(TooltipProvider, null, createElement(AnimationPanel, { editing })),
          ),
        );
      });

      // When entity has no clip attached, AnimationPanel still offers "Open Clip…" alongside "+ New".
      expect(editing.state.state.clip).toBeNull();
      const openClipBtn = host
        .querySelectorAll("button")
        .find(
          (b) =>
            b.textContent.includes("Open Clip") ||
            (b.getAttribute("aria-label") ?? "").includes("Open Clip"),
        );
      expect(openClipBtn).toBeDefined();

      // Assigning a clip to AnimationPlayer.clip in Inspector automatically selects it in the timeline.
      await act(async () => {
        connectionStore.set({
          documents: new Map([[FILE, makePrefabDoc(STRIKE_CLIP)]]),
        });
      });
      expect(editing.state.state.clip).toBe(STRIKE_CLIP);
      expect(editing.doc).toEqual(strikeDoc);

      // Explicit Open in Animation selects another unattached clip cleanly.
      await act(async () => {
        openClipInAnimationEditing(editor, IDLE_CLIP);
      });
      expect(editing.state.state.clip).toBe(IDLE_CLIP);
      expect(editing.doc).toEqual(idleDoc);
    } finally {
      await act(stop);
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});

interface MiniNodeWithAppend extends MiniDomNode {
  appendChild<T extends MiniDomNode>(child: T): T;
}
