import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComponentRegistry, entitiesOf, parseDocument } from "@takten/scene";
import { serveSession } from "@takten/session";
import {
  openWebSocket,
  SessionClient,
  SOCKET_PATH,
  type HistoryItem,
} from "@takten/session/client";
import { createHostEffect } from "@takten/tools-host";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Transform2D } from "@takten/transform";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import { compileEditorTestModule, EDITOR_TEST_BUILD_TIMEOUT_MS } from "../ui/testBundle";
import { installTestDom } from "../ui/testDomHarness";
import type { CodeLspBridge as CodeLspBridgeType } from "./code/lspBridge";
import type { CodeWorkspaceStore as CodeWorkspaceStoreType } from "./code/store";
import type { createCommandDialogStore as CreateCommandDialogStoreType } from "./commandDialog";
import type { EditorService as EditorServiceType } from "./editor";
import type { EditorServiceKey as EditorServiceKeyType } from "./editor";
import type { createDocumentPlugin as CreateDocumentPluginType } from "./main";
import type { runShortcut as RunShortcutType } from "./shortcuts";
import type { travel as TravelType } from "./steps";

let EditorService: typeof EditorServiceType;
let EditorServiceKey: typeof EditorServiceKeyType;
let travel: typeof TravelType;
let createDocumentPlugin: typeof CreateDocumentPluginType;
let CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
let CodeLspBridge: typeof CodeLspBridgeType;
let createCommandDialogStore: typeof CreateCommandDialogStoreType;
let runShortcut: typeof RunShortcutType;
let cleanup: (() => void) | null = null;

beforeAll(async () => {
  const clientDir = import.meta.dir;
  ({
    mods: {
      EditorService,
      EditorServiceKey,
      travel,
      createDocumentPlugin,
      CodeWorkspaceStore,
      CodeLspBridge,
      createCommandDialogStore,
      runShortcut,
    },
  } = await compileEditorTestModule<{
    readonly EditorService: typeof EditorServiceType;
    readonly EditorServiceKey: typeof EditorServiceKeyType;
    readonly travel: typeof TravelType;
    readonly createDocumentPlugin: typeof CreateDocumentPluginType;
    readonly CodeWorkspaceStore: typeof CodeWorkspaceStoreType;
    readonly CodeLspBridge: typeof CodeLspBridgeType;
    readonly createCommandDialogStore: typeof CreateCommandDialogStoreType;
    readonly runShortcut: typeof RunShortcutType;
  }>({
    resolveFrom: clientDir,
    code: `
export { EditorService, EditorServiceKey } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { travel } from ${JSON.stringify(join(clientDir, "steps.ts"))};
export { createDocumentPlugin } from ${JSON.stringify(join(clientDir, "main.tsx"))};
export { CodeWorkspaceStore } from ${JSON.stringify(join(clientDir, "code/store.ts"))};
export { CodeLspBridge } from ${JSON.stringify(join(clientDir, "code/lspBridge.ts"))};
export { createCommandDialogStore } from ${JSON.stringify(join(clientDir, "commandDialog/index.ts"))};
export { runShortcut } from ${JSON.stringify(join(clientDir, "shortcuts.ts"))};
`,
  }));
}, EDITOR_TEST_BUILD_TIMEOUT_MS);

afterEach(() => {
  cleanup?.();
  cleanup = null;
});

const FILE = "scenes/main.scene";

/** A session whose only step is `command`, which added `added` to the scene; undo and redo take it back and forth. */
function editorWithStep(
  command: { readonly name: string; readonly input: object },
  added: string,
): EditorServiceType {
  const dom = installTestDom();
  const storage = new Map<string, string>();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  } as Storage;
  cleanup = () => {
    globalThis.localStorage = prevStorage;
    dom.cleanup();
  };
  const registry = new ComponentRegistry();
  const parse = (entities: Record<string, object>) =>
    new Map([[FILE, parseDocument(JSON.stringify({ entities }), FILE, registry)]]);
  const before = parse({ post: {}, wall: {} });
  const after = parse({ post: {}, [added]: {}, wall: {} });
  const step = (applied: boolean): HistoryItem => ({
    id: 1,
    source: "user:test",
    label: command.name,
    time: 0,
    commands: [command],
    applied,
    moves: [],
    values: [],
    changes: 1,
  });
  const state = {
    connection: "open",
    source: "user:test",
    documents: after,
    startScene: FILE,
    data: new Map(),
    assets: [],
    history: [step(true)],
    status: { conflicts: [], diskProblems: [], unsaved: [], canUndo: true, canRedo: false },
  };
  const connection = {
    subscribe: () => () => {},
    state,
    async run() {},
    async request({ type }: { readonly type: "undo" | "redo" }) {
      const undo = type === "undo";
      state.documents = undo ? before : after;
      state.history = [step(!undo)];
      state.status = { ...state.status, canUndo: !undo, canRedo: undo };
      return {};
    },
  } as unknown as SessionClient;
  const editor = new EditorService({
    connection,
    project: {
      name: "test",
      startScene: FILE,
      codeHash: "h",
      assetsFolder: "assets/",
      playedByCode: [],
      generatedFiles: [],
      viewSize: { width: 800, height: 600 },
      registry,
      dataKinds: [],
      commands: new Set(),
      animationEvents: [],
      game: {} as never,
    },
    service: { get: async () => ({}), post: async () => ({}) } as never,
  });
  editor.open(FILE);
  return editor;
}

test("undo of a duplicate selects the original instead of the removed copy", async () => {
  const duplicate = { name: "entity.duplicate", input: { file: FILE, entities: ["post"] } };
  const editor = editorWithStep(duplicate, "post-2");
  editor.select(["post-2"]);

  await travel(editor, "undo");

  expect(editor.ui.state.selection).toEqual(["post"]);
  expect(editor.selected.map(({ id }) => id)).toEqual(["post"]);
});

test("undo of a create keeps the rest of the selection and drops the entity that is gone", async () => {
  const create = { name: "entity.create", input: { file: FILE, entity: "crate" } };
  const editor = editorWithStep(create, "crate");
  editor.select(["crate", "wall"]);

  await travel(editor, "undo");

  expect(editor.ui.state.selection).toEqual(["wall"]);
});

test("undo keeps a selection that is still there instead of jumping to the changed entity", async () => {
  const duplicate = { name: "entity.duplicate", input: { file: FILE, entities: ["post"] } };
  const editor = editorWithStep(duplicate, "post-2");
  editor.select(["wall"]);

  await travel(editor, "undo");

  expect(editor.ui.state.selection).toEqual(["wall"]);
});

test("redo selects what the step brings back", async () => {
  const create = { name: "entity.create", input: { file: FILE, entity: "crate" } };
  const editor = editorWithStep(create, "crate");
  await travel(editor, "undo");

  await travel(editor, "redo");

  expect(editor.ui.state.selection).toEqual(["crate"]);
});

test("Editor undo/redo actions and shortcuts hydrate from @takten/session across simulated reload", async () => {
  const dom = installTestDom();
  const root = await mkdtemp(join(tmpdir(), "takten-editor-undo-"));
  const storage = new Map<string, string>();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  } as Storage;

  const sceneFile = "scenes/main.scene";
  const reg = new ComponentRegistry().register(Transform2D);
  const initialScene = `${JSON.stringify({ entities: { hero: { Transform2D: { x: 1, y: 2 } } } }, null, 2)}\n`;
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "editor-undo" }));
  await Bun.write(join(root, "src/main.ts"), "");
  await Bun.write(join(root, sceneFile), initialScene);

  const hostScope = Effect.runSync(Scope.make());
  const host = await Effect.runPromise(createHostEffect().pipe(Scope.provide(hostScope)));
  await Effect.runPromise(host.project.open(root));
  const live = await Effect.runPromise(
    serveSession(host, { port: 0, authoring: { registry: reg } }),
  );
  const wsUrl = new URL(SOCKET_PATH, live.url);
  wsUrl.protocol = "ws:";
  const origin = new URL(live.url).origin;

  const mountClientEditor = async (previous: `user:${string}` | null = null) => {
    const connection = new SessionClient(
      openWebSocket(
        wsUrl,
        live.token,
        (href, protocols) =>
          new WebSocket(href, {
            headers: { Origin: origin },
            protocols: [...protocols],
          } as never),
      ),
      previous,
    );
    await connection.ready();
    const editor = new EditorService({
      connection,
      project: {
        name: "editor-undo",
        startScene: sceneFile,
        codeHash: "h",
        assetsFolder: "assets/",
        playedByCode: [],
        generatedFiles: [],
        viewSize: { width: 800, height: 600 },
        registry: reg,
        dataKinds: [],
        commands: new Set(),
        animationEvents: [],
        game: {} as never,
      },
      service: { get: async () => ({}), post: async () => ({}) } as never,
    });
    editor.open(sceneFile);
    const codeStore = new CodeWorkspaceStore();
    const codeBridge = new CodeLspBridge(live.token, editor, codeStore);
    const commandDialog = createCommandDialogStore();
    const pluginScope = Effect.runSync(Scope.make());
    const pluginCtx = await Effect.runPromise(
      Layer.build(PluginHost.layer).pipe(Scope.provide(pluginScope)),
    );
    const pluginHost = Context.get(pluginCtx, PluginHost);
    await Effect.runPromise(
      pluginHost.loadAll([
        {
          plugin: definePlugin({
            name: "editor-service",
            provides: [EditorServiceKey],
            layer: () => Layer.succeed(EditorServiceKey, editor),
          }),
        },
        { plugin: createDocumentPlugin(commandDialog, codeBridge) },
      ]),
    );
    return {
      connection,
      editor,
      dispose: async () => {
        await Effect.runPromise(Scope.close(pluginScope, Exit.void));
        connection.dispose();
      },
    };
  };

  let first: Awaited<ReturnType<typeof mountClientEditor>> | undefined;
  let reloaded: Awaited<ReturnType<typeof mountClientEditor>> | undefined;
  try {
    first = await mountClientEditor(null);
    await first.editor.run("component.set", {
      file: sceneFile,
      entity: "hero",
      component: "Transform2D",
      fields: { x: 42 },
    });
    expect(first.connection.state.status).toMatchObject({
      canUndo: true,
      canRedo: false,
      undoLabel: "component.set",
      redoLabel: null,
      depth: 1,
    });
    await first.dispose();
    first = undefined;
    await Bun.sleep(10);

    // Reload with a fresh client (no previous source id): Editor hydrates server undo stack and tooltip!
    reloaded = await mountClientEditor(null);
    const undoAction = reloaded.editor.extensions.state.actions.find((a) => a.id === "undo")!;
    const redoAction = reloaded.editor.extensions.state.actions.find((a) => a.id === "redo")!;
    expect(reloaded.editor.blocked(undoAction)).toBeNull();
    expect(reloaded.editor.blocked(redoAction)).not.toBeNull();
    expect(
      typeof undoAction.tooltip === "function" ? undoAction.tooltip() : undoAction.tooltip,
    ).toBe("Undo: component.set");

    // Trigger Mod+Z keyboard shortcut -> undoes pre-reload edit via @takten/session.
    const isMac = /Mac|iP(?:hone|ad|od)/.test(globalThis.navigator?.platform ?? "");
    const makeKey = (shiftKey: boolean) =>
      ({
        key: "z",
        code: "KeyZ",
        metaKey: isMac,
        ctrlKey: !isMac,
        shiftKey,
        altKey: false,
        defaultPrevented: false,
        isComposing: false,
        target: document.body,
        preventDefault() {},
      }) as unknown as KeyboardEvent;
    const matchedUndo = runShortcut(makeKey(false), reloaded.editor);
    expect(matchedUndo?.id).toBe("undo");
    await reloaded.editor.perform(matchedUndo!);
    await reloaded.connection.settled();

    expect(
      entitiesOf(reloaded.connection.state.documents.get(sceneFile)!)["hero"]?.["Transform2D"],
    ).toEqual({ x: 1, y: 2 });
    expect(reloaded.connection.state.status).toMatchObject({
      canUndo: false,
      canRedo: true,
      undoLabel: null,
      redoLabel: "component.set",
      depth: 0,
    });
    expect(reloaded.editor.blocked(undoAction)).not.toBeNull();
    expect(reloaded.editor.blocked(redoAction)).toBeNull();

    // Trigger Mod+Shift+Z keyboard shortcut -> redoes via @takten/session.
    const matchedRedo = runShortcut(makeKey(true), reloaded.editor);
    expect(matchedRedo?.id).toBe("redo");
    await reloaded.editor.perform(matchedRedo!);
    await reloaded.connection.settled();

    expect(
      entitiesOf(reloaded.connection.state.documents.get(sceneFile)!)["hero"]?.["Transform2D"],
    ).toEqual({ x: 42, y: 2 });
    expect(reloaded.connection.state.status).toMatchObject({
      canUndo: true,
      canRedo: false,
      undoLabel: "component.set",
      redoLabel: null,
      depth: 1,
    });

    // External disk conflict surfaced during undo must display conflict details in notices (never cleared).
    const addedNotices: {
      readonly type?: string;
      readonly title?: string;
      readonly description?: string;
    }[] = [];
    const origAdd = reloaded.editor.notices.add.bind(reloaded.editor.notices);
    reloaded.editor.notices.add = ((notice: {
      readonly type?: string;
      readonly title?: string;
      readonly description?: string;
    }) => {
      addedNotices.push(notice);
      return origAdd(notice as never);
    }) as typeof reloaded.editor.notices.add;
    await Bun.write(join(root, sceneFile), initialScene.replace('"x": 1', '"x": 777'));
    const ok = await reloaded.editor.attempt(reloaded.connection.request({ type: "undo" }));
    expect(ok).toBe(false);
    const conflictNotice = addedNotices.at(-1);
    expect(conflictNotice?.type).toBe("error");
    expect(conflictNotice?.description).toContain("modified externally on disk");
  } finally {
    if (first) await first.dispose();
    if (reloaded) await reloaded.dispose();
    await Effect.runPromise(live.stop());
    await Effect.runPromise(Scope.close(hostScope, Exit.void));
    await rm(root, { recursive: true, force: true });
    globalThis.localStorage = prevStorage;
    dom.cleanup();
  }
});
