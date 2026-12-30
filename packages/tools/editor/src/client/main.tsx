import { openWebSocket, SessionClient, SOCKET_PATH } from "@takten/session/client";
import { documentKind } from "@takten/scene";
import { definePlugin, PluginHost } from "@takten/tools-host/plugins";
import { Context, Effect, Layer, Option, type Scope } from "effect";
import { createRoot } from "react-dom/client";

import type { Density } from "../ui";
import { editableProject, type ProjectModules } from "../project";
import { App, Shell } from "./app";
import { engineKinds } from "./assets/kinds";
import { followCode } from "./codeChannel";
import { CodeBridgeProvider } from "./code/context";
import { FilesPanel } from "./code/FilesPanel";
import { GitPanel } from "./code/GitPanel";
import { requestCloseCodeTabOrPrompt } from "./code/CodeWorkspace";
import { CodeLspBridge } from "./code/lspBridge";
import { SearchPanel } from "./code/SearchPanel";
import { CodeWorkspaceStore, type WorkspaceViewMode } from "./code/store";
import {
  COMMAND_DIALOG_MESSAGES,
  createCommandDialogStore,
  createFrecencyStore,
  type CommandDialogStore,
} from "./commandDialog";
import { ConsoleLog } from "./console/log";
import { createConsolePlugin } from "./console/plugin";
import { codeDiagnostics, liveCodeReferences, registerInternalCodeOpener } from "./codeIntel";
import { createDesktopBridge, type DesktopMenuState } from "./desktopBridge";
import { EditorService, EditorServiceKey } from "./editor";
import { entityActions } from "./entityActions";
import { EditorProvider } from "./hooks";
import { imports } from "./imports";
import { focusPanel, registerLayoutActions } from "./layout/actions";
import { t } from "./messages";
import { visualTabsMessages as vt } from "./messages/visualTabs";
import { NavigationProvider } from "./navigation/context";
import { NavigationController } from "./navigation/controller";
import { createNavigationPlugin } from "./navigation/plugin";
import { ComponentsPanel } from "./panels/components";
import { EntitiesPanel } from "./panels/entities";
import { HistoryPanel } from "./panels/history";
import { hasNoProblems, ProblemsBadge, ProblemsPanel } from "./panels/problems";
import { createPlayServicePlugin, PlayInspector, playPlugin, PlayServiceKey } from "./play/plugin";
import { loadProjectEditorPlugins } from "./projectPlugins";
import { plugins } from "../plugins";
import { closeEditorScope, openScopedEditor } from "./runtime";
import { ServiceClient } from "./service";
import { createShortcutGuide, type ShortcutGuideStore } from "./shortcutGuide";
import { travel } from "./steps";
import { Store } from "./store";
import { TASKS_ICON, TasksBadge, TasksPanel } from "./tasks/panel";
import { bindEditorTasks } from "./tasks/sources";
import { takeToken, TOKEN_KEY } from "./token";
import { setUiPreviewWorkspaceActive, uiPreviewModeStore } from "./uiMode";
import { createViewportPlugin } from "./viewport/plugin";
import { performSaveAll, requestCloseVisualTabOrPrompt } from "./visualTabs";

export { startRepairMode } from "./repairMain";
export { takeToken } from "./token";

const KEY = {
  token: TOKEN_KEY,
  source: "takten-editor.source",
  ui: "takten-editor.ui",
  opened: "takten-editor.opened",
  edits: "takten-editor.playEdits",
  viewport: "takten-editor.viewport",
  recent: "takten-editor.recent",
};

function remember<T extends object>(
  storage: Storage,
  key: string,
  store: Store<T>,
  keys: (keyof T)[],
): () => void {
  const saved = storage.getItem(key);
  if (saved !== null) store.set(JSON.parse(saved) as Partial<T>);
  return store.subscribe(() => {
    const part = Object.fromEntries(keys.map((k) => [k, store.state[k]]));
    storage.setItem(key, JSON.stringify(part));
  });
}

const createEditorServicePlugin = (editor: EditorService) =>
  definePlugin({
    name: "editor-service",
    provides: [EditorServiceKey],
    layer: () => Layer.succeed(EditorServiceKey, editor),
  });

export function shouldShowComponentsPanel(
  mode: WorkspaceViewMode,
  _selectionCount: number,
  _wasOpen = false,
  hasEntityDocument = true,
  inUiMode = false,
): boolean {
  return mode === "visual" && !inUiMode && hasEntityDocument;
}

/** Panels and actions that work on documents. They use nothing that another plugin could not. */
export const createDocumentPlugin = (
  commandDialog: CommandDialogStore,
  codeBridge: CodeLspBridge,
  nav: NavigationController | null = null,
  shortcutGuide: ShortcutGuideStore = createShortcutGuide(),
  playControls?: React.ReactNode,
) =>
  definePlugin({
    name: "editor-documents",
    requires: [EditorServiceKey],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          const owner = "editor-documents";
          const { connection } = editor;
          yield* engineKinds(editor, owner);
          yield* editor.panel(
            {
              id: "entities",
              title: t.entities.title,
              icon: "tree",
              area: "left",
              render: EntitiesPanel,
              ownScroll: true,
              empty: () => documentKind(editor.ui.state.file ?? "") === null,
            },
            owner,
          );
          yield* editor.panel(
            {
              id: "files",
              title: "Files",
              icon: "file",
              area: "left",
              order: 1,
              render: FilesPanel,
              ownScroll: true,
            },
            owner,
          );
          yield* editor.panel(
            {
              id: "search",
              title: "Search",
              icon: "search",
              area: "left",
              order: 2,
              render: SearchPanel,
              ownScroll: true,
            },
            owner,
          );
          yield* editor.panel(
            {
              id: "git",
              title: "Source Control",
              icon: "git",
              area: "left",
              order: 3,
              render: GitPanel,
              ownScroll: true,
            },
            owner,
          );
          const showComponents = () =>
            shouldShowComponentsPanel(
              codeBridge.store.state.mode,
              editor.ui.state.selection.length,
              editor.workspace.isOpen("components"),
              documentKind(editor.ui.state.file ?? "") !== null,
              uiPreviewModeStore.state.active,
            );
          yield* editor.panel(
            {
              id: "components",
              title: t.components.title,
              icon: "components",
              area: "right",
              ownScroll: true,
              when: showComponents,
              empty: () => !showComponents(),
              render: () => <ComponentsPanel playControls={playControls} />,
            },
            owner,
          );
          yield* editor.panel(
            {
              id: "problems",
              title: t.problems.title,
              icon: "problem",
              area: "bottom",
              ownScroll: true,
              render: ProblemsPanel,
              badge: ProblemsBadge,
              empty: () => hasNoProblems(editor),
            },
            owner,
          );
          yield* editor.panel(
            {
              id: "history",
              title: t.history.title,
              icon: "history",
              area: "bottom",
              order: 2,
              ownScroll: true,
              render: HistoryPanel,
              empty: () => connection.state.history.length === 0,
            },
            owner,
          );
          yield* editor.panel(
            {
              id: "tasks",
              title: t.tasks.title,
              icon: TASKS_ICON,
              area: "bottom",
              order: 2.5,
              ownScroll: true,
              render: TasksPanel,
              badge: TasksBadge,
              empty: () => !editor.tasks.hasAttention(),
            },
            owner,
          );

          const status = () => connection.state.status;
          /** What is set in a running game has its own steps. */
          const played = () => {
            const open = editor.document;
            return open.kind === "ok" && open.live ? editor.running.state.edits : null;
          };
          yield* editor.action(
            {
              id: "view.toggleCode",
              title: t.app.toggleCodeView,
              shortcut: "Mod+Shift+E",
              icon: "code",
              run() {
                const next = codeBridge.store.state.mode === "code" ? "visual" : "code";
                if (nav) {
                  nav.recordModeSwitch(next);
                  return;
                }
                if (next === "visual") {
                  void codeBridge.handoffCleanManagedTabs();
                  codeBridge.store.setMode("visual");
                } else {
                  codeBridge.enterCodeMode();
                }
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "save",
              title: t.action.save,
              shortcut: "Mod+S",
              icon: "save",
              blocked: () => {
                if (codeBridge.store.state.mode === "code") {
                  const tab = codeBridge.store.activeTab;
                  if (tab && !tab.readOnly && tab.dirty) return null;
                  return t.blocked.saved;
                }
                return status().unsaved.length + editor.unfinished.state.files.size > 0
                  ? null
                  : t.blocked.saved;
              },
              follows: true,
              async run() {
                if (codeBridge.store.state.mode === "code") {
                  const tab = codeBridge.store.activeTab;
                  if (tab && !tab.readOnly && tab.dirty) {
                    await codeBridge.saveFile(tab.file);
                  }
                  return;
                }
                await connection.request({ type: "save" });
                const left = [...editor.unfinished.state.files.values()];
                if (left.length === 0) return;
                editor.notices.add({ title: t.app.notWritten, description: left.join("; ") });
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "saveAll",
              title: vt.saveState.saveAll,
              shortcut: "Mod+Alt+S",
              icon: "save",
              blocked: () => {
                const hasDirtyCode = codeBridge.store.state.tabs.some(
                  (tab) => tab.dirty && !tab.readOnly && !tab.binary,
                );
                const hasVisualUnsaved =
                  status().unsaved.length + editor.unfinished.state.files.size > 0;
                return hasDirtyCode || hasVisualUnsaved ? null : t.blocked.saved;
              },
              follows: true,
              run: () => performSaveAll(editor, codeBridge),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "undo",
              title: t.action.undo,
              tooltip: () => {
                if (codeBridge.store.state.mode === "code") return t.action.undo;
                const label = played() ? null : status().undoLabel;
                return label ? `${t.action.undo}: ${label}` : t.action.undo;
              },
              icon: "undo",
              shortcut: "Mod+Z",
              blocked: () => {
                if (codeBridge.store.state.mode === "code") {
                  return codeBridge.canUndoActiveEditor() ? null : t.blocked.undo;
                }
                return (played() ?? status()).canUndo ? null : t.blocked.undo;
              },
              follows: true,
              run() {
                if (codeBridge.store.state.mode === "code") {
                  codeBridge.undoActiveEditor();
                  return;
                }
                const edits = played();
                return edits ? edits.undo() : travel(editor, "undo");
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "redo",
              title: t.action.redo,
              tooltip: () => {
                if (codeBridge.store.state.mode === "code") return t.action.redo;
                const label = played() ? null : status().redoLabel;
                return label ? `${t.action.redo}: ${label}` : t.action.redo;
              },
              shortcut: "Mod+Shift+Z",
              icon: "redo",
              blocked: () => {
                if (codeBridge.store.state.mode === "code") {
                  return codeBridge.canRedoActiveEditor() ? null : t.blocked.redo;
                }
                return (played() ?? status()).canRedo ? null : t.blocked.redo;
              },
              follows: true,
              run() {
                if (codeBridge.store.state.mode === "code") {
                  codeBridge.redoActiveEditor();
                  return;
                }
                const edits = played();
                return edits ? edits.redo() : travel(editor, "redo");
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "discardUndo",
              icon: "history",
              title: t.action.discardUndo,
              onlyFound: true,
              blocked: () => {
                if (codeBridge.store.state.mode === "code") return "Currently in code view";
                return status().canUndo ? null : t.blocked.undo;
              },
              run: () => connection.request({ type: "discardUndo" }),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "palette",
              title: t.action.palette,
              shortcut: "Mod+K",
              hidden: true,
              run: () => commandDialog.toggleCommand(),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "project.authoringScript",
              title: "Preview Authoring Script",
              icon: "code",
              async run() {
                await codeBridge.refreshTree();
                editor.scriptDialog.set({ open: true });
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "project.reload",
              title: COMMAND_DIALOG_MESSAGES.commands.projectReload,
              icon: "reset",
              blocked: () =>
                editor.hasActiveLocalDraft() ? COMMAND_DIALOG_MESSAGES.blocked.hasLocalDraft : null,
              async run() {
                const refreshed = await editor.attempt(
                  Promise.all([editor.refreshContentState(), codeBridge.refreshTree()]),
                );
                if (!refreshed || editor.hasActiveLocalDraft()) return false;
                editor.reloadNow();
                return true;
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "help.shortcuts",
              title: "Keyboard Shortcuts",
              shortcut: "Mod+/",
              icon: "command",
              run: () => shortcutGuide.set({ open: !shortcutGuide.state.open }),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "help.shortcuts.question",
              title: "Keyboard Shortcuts",
              shortcut: "?",
              hidden: true,
              run: () => shortcutGuide.set({ open: !shortcutGuide.state.open }),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "code.quickOpen",
              title: "Quick Open",
              shortcut: "Mod+P",
              icon: "file",
              run: () => commandDialog.toggleQuickOpen(),
            },
            owner,
          );
          yield* editor.action(
            {
              id: "code.search",
              title: "Search in files",
              shortcut: "Mod+Shift+F",
              icon: "search",
              run() {
                editor.showPanel("search");
                focusPanel(editor.workspace, "search", { selector: "#code-search-input" });
              },
            },
            owner,
          );

          yield* entityActions(editor, owner);
          yield* editor.action(
            {
              id: "selectAll",
              icon: "selectAll",
              title: t.action.selectAll,
              shortcut: "Mod+A",
              blocked: () => {
                if (codeBridge.store.state.mode === "code") return "Currently in code view";
                return editor.document.kind === "ok" ? null : t.blocked.document;
              },
              run() {
                const open = editor.document;
                if (open.kind === "ok") editor.select([...open.resolved.entities.keys()]);
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "selectNone",
              icon: "select",
              title: t.action.selectNone,
              shortcut: "Escape",
              onlyFound: true,
              blocked: () =>
                codeBridge.store.state.mode === "code" ? "Currently in code view" : null,
              run() {
                const view = editor.view.state.current;
                if (view?.handleEscape()) return;
                const active = editor.activeTool;
                if (
                  !view &&
                  active &&
                  active.id !== "select" &&
                  !editor.extensions.state.actions.some(
                    (a) =>
                      a.tool === active.id && a.shortcut === "Escape" && editor.blocked(a) === null,
                  )
                ) {
                  editor.viewport.set({ tool: "select" });
                  return;
                }
                editor.select([]);
              },
            },
            owner,
          );
          yield* editor.action(
            {
              id: "find",
              title: () =>
                codeBridge.store.state.mode === "code" ? "Find in current file" : t.action.find,
              icon: "search",
              shortcut: "Mod+F",
              blocked: () =>
                codeBridge.store.state.mode === "code" && !codeBridge.canFindInActiveEditor()
                  ? "No searchable code file open"
                  : null,
              run() {
                if (codeBridge.store.state.mode === "code") {
                  codeBridge.findInActiveEditor();
                  return;
                }
                editor.showPanel("entities");
                const page = editor.workspace.state.away.get("entities")?.document ?? document;
                // Once it is there.
                setTimeout(() => page.getElementById("entity-search")?.focus());
              },
            },
            owner,
          );
        }),
      ),
  });

const createLayoutPlugin = (naming: Store<{ readonly open: boolean }>) =>
  definePlugin({
    name: "editor-layout",
    requires: [EditorServiceKey],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          yield* registerLayoutActions(editor, () => naming.set({ open: true }), "editor-layout");
          yield* Effect.acquireRelease(
            Effect.sync(() => editor.workspace.follow()),
            (stop) => Effect.sync(stop),
          );
        }),
      ),
  });

export interface PageLifecycleOptions {
  readonly target?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  readonly close?: (scope: Scope.Closeable) => void;
  readonly onRestore?: () => void;
  readonly onUnload?: () => void;
}

/**
 * Closes the page scope only on genuine unload (`!event.persisted`), keeping the live
 * React root, plugins, and connections intact across BFCache suspend/restore cycles.
 */
export function bindPageLifecycle(
  scope: Scope.Closeable,
  options: PageLifecycleOptions = {},
): () => void {
  const target = options.target ?? window;
  const close = options.close ?? closeEditorScope;
  let closed = false;
  const detach = () => {
    target.removeEventListener("pagehide", onPageHide);
    target.removeEventListener("pageshow", onPageShow);
  };
  const onPageHide = (event: Event) => {
    if (closed || (event as PageTransitionEvent).persisted) return;
    closed = true;
    detach();
    options.onUnload?.();
    close(scope);
  };
  const onPageShow = (event: Event) => {
    if (closed || !(event as PageTransitionEvent).persisted) return;
    options.onRestore?.();
  };
  target.addEventListener("pagehide", onPageHide);
  target.addEventListener("pageshow", onPageShow);
  return () => {
    if (closed) return;
    closed = true;
    detach();
  };
}

const scopedStop = (start: () => () => void) =>
  Effect.acquireRelease(Effect.sync(start), (stop) => Effect.sync(stop));

export function topBarHeightForDensity(density: Density): number {
  return density === "roomy" ? 40 : 36;
}

/** Handles `window.closeTabOrWindow` across Editor modes (`code` diff/tab/empty, `visual` tab/empty). */
export function createEditorCloseTabOrDiffHandler(
  codeStore: Pick<CodeWorkspaceStore, "state" | "setActiveDiff">,
  codeBridge: CodeLspBridge,
  editor?: EditorService,
): () => boolean {
  return () => {
    if (codeStore.state.mode !== "code") {
      if (!editor) {
        // Two-argument callers without a visual editor instance still keep the Editor window open.
        return true;
      }
      const { openTabs, file } = editor.ui.state;
      if (openTabs.length === 0) {
        // Strict safe no-op when 0 visual tabs are open — NEVER closes the Editor window.
        return false;
      }
      const target =
        file !== null && openTabs.includes(file) ? file : openTabs[openTabs.length - 1]!;
      return requestCloseVisualTabOrPrompt(editor, target);
    }
    if (codeStore.state.activeDiff !== null) {
      codeStore.setActiveDiff(null);
      return true;
    }
    const targetFile = codeStore.state.activeFile ?? codeStore.state.tabs.at(-1)?.file ?? null;
    if (targetFile !== null) {
      return requestCloseCodeTabOrPrompt(codeBridge, targetFile);
    }
    return false;
  };
}

/** Called by the page with the code of the open project. */
export async function startEditor(modules: ProjectModules): Promise<void> {
  document.title = t.app.title(modules.name);
  const root = document.getElementById("editor") as HTMLElement;
  const status = document.getElementById("loading-status");
  if (status) status.textContent = "Connecting to project…";

  // The calls of the logger itself would fill the usual ten.
  Error.stackTraceLimit = 40;
  const consoleLog = new ConsoleLog();
  consoleLog.configure();

  const pageBuildId = root.dataset.buildId ?? "";
  const shell = new Shell();
  let refreshContent: () => void = () => {};
  let requestReload: () => void = () => location.reload();
  let onTreeChanges: () => void = () => {};
  let onDesktopChangeHandler: (isDesktop: boolean) => void = () => {};

  await openScopedEditor((pageScope) =>
    Effect.gen(function* () {
      yield* scopedStop(() => consoleLog.listen());
      const token = (yield* Effect.promise(() => takeToken())) ?? "";
      yield* scopedStop(() =>
        followCode(shell, {
          token,
          buildId: pageBuildId,
          onContentUpdated: () => refreshContent(),
          onReload: () => requestReload(),
          onTreeChanges: () => onTreeChanges(),
          onDesktopChange: (isDesktop) => onDesktopChangeHandler(isDesktop),
        }),
      );
      const socket = new URL(SOCKET_PATH, location.href.replace("http", "ws"));
      const previous = sessionStorage.getItem(KEY.source) as `user:${string}` | null;
      const connection = yield* Effect.acquireRelease(
        Effect.sync(() => new SessionClient(openWebSocket(socket, token), previous)),
        (client) => Effect.sync(() => client.dispose()),
      );
      yield* scopedStop(() =>
        connection.subscribe(() => {
          const { source } = connection.state;
          if (source !== null) sessionStorage.setItem(KEY.source, source);
        }),
      );

      const { loadActionTrials } = modules.game;
      const actionTrials = loadActionTrials ? yield* Effect.promise(loadActionTrials) : undefined;
      const editor = new EditorService({
        connection,
        project: editableProject(
          modules,
          JSON.parse(root.dataset.files as string) as string[],
          actionTrials,
        ),
        service: new ServiceClient(token),
        buildId: pageBuildId,
      });
      const codeStore = new CodeWorkspaceStore();
      const codeBridge = new CodeLspBridge(token, editor, codeStore);
      const nav = new NavigationController({ editor, codeBridge });
      yield* scopedStop(() => codeBridge.start());
      yield* scopedStop(() => {
        editor.setNavigationRecorder(nav);
        codeBridge.setNavigationHooks(nav);
        return () => {
          codeBridge.setNavigationHooks(null);
          editor.setNavigationRecorder(null);
          nav.dispose();
        };
      });
      yield* scopedStop(() =>
        registerInternalCodeOpener((loc) =>
          codeBridge.openFile(loc.file, {
            ...(loc.line !== undefined ? { line: loc.line } : {}),
            ...(loc.column !== undefined ? { column: loc.column } : {}),
          }),
        ),
      );
      yield* scopedStop(() => editor.registerLocalDraftGuard(() => codeStore.hasDirtyDrafts()));
      yield* scopedStop(() => codeStore.subscribe(() => editor.notifyLocalDraftChanged()));
      onTreeChanges = () => {
        if (codeStore.state.treeLoaded) void codeBridge.refreshTree();
        if (codeStore.state.gitStatus.kind !== "idle") void codeBridge.refreshGitStatus();
      };
      refreshContent = () => {
        void editor.refreshContentState();
        void codeBridge.refreshCleanTabs();
        if (codeStore.state.gitStatus.kind !== "idle") void codeBridge.refreshGitStatus();
      };
      requestReload = () => editor.requestReload();
      yield* scopedStop(() =>
        connection.subscribe(() => {
          codeBridge.syncVisualUnsaved(connection.state.status.unsaved);
        }),
      );
      yield* scopedStop(() =>
        liveCodeReferences.subscribe(() => {
          if (liveCodeReferences.state.snapshot !== null) {
            editor.codeRefSnapshot.set({ current: liveCodeReferences.state.snapshot });
          }
        }),
      );
      if (liveCodeReferences.state.snapshot !== null) {
        editor.codeRefSnapshot.set({ current: liveCodeReferences.state.snapshot });
      }
      if (status) status.textContent = "Preparing workspace…";
      yield* Effect.promise(() => editor.refreshContentState());
      yield* scopedStop(() =>
        remember(sessionStorage, KEY.ui, editor.ui, ["file", "selection", "folds"]),
      );
      yield* scopedStop(() =>
        remember(sessionStorage, KEY.opened, editor.workspace, ["choices", "floats"]),
      );
      yield* scopedStop(() =>
        remember(localStorage, KEY.viewport, editor.viewport, [
          "grid",
          "snap",
          "lighting",
          "gridSize",
        ]),
      );
      yield* scopedStop(() => imports.subscribe(() => editor.workspace.look()));
      yield* scopedStop(() => codeDiagnostics.subscribe(() => editor.workspace.look()));
      yield* scopedStop(() =>
        codeStore.subscribe(() => {
          if (codeStore.state.mode === "code") setUiPreviewWorkspaceActive(false);
          editor.workspace.look();
        }),
      );
      yield* scopedStop(() => uiPreviewModeStore.subscribe(() => editor.workspace.look()));
      yield* scopedStop(() => bindEditorTasks(editor.tasks, { editor, shell }));
      yield* scopedStop(() => editor.tasks.subscribe(() => editor.workspace.look()));
      const commandDialog = createCommandDialogStore();
      const frecency = createFrecencyStore({
        storage: localStorage,
        storageKey: `${KEY.recent}.${modules.name}`,
      });
      const shortcutGuide = createShortcutGuide();
      const naming = new Store({ open: false });

      const hostContext = yield* Layer.build(PluginHost.layer);
      const host = Context.get(hostContext, PluginHost);
      yield* host.loadAll([
        { plugin: createEditorServicePlugin(editor) },
        { plugin: createPlayServicePlugin(consoleLog) },
      ]);
      const play = Option.getOrThrow(yield* host.getService(PlayServiceKey));
      yield* scopedStop(() => remember(sessionStorage, KEY.edits, play.edits, ["list"]));
      yield* host.loadAll([
        {
          plugin: createDocumentPlugin(
            commandDialog,
            codeBridge,
            nav,
            shortcutGuide,
            <PlayInspector play={play} />,
          ),
        },
        { plugin: createNavigationPlugin(nav) },
        { plugin: createConsolePlugin(consoleLog) },
        { plugin: createViewportPlugin(consoleLog) },
        { plugin: playPlugin },
        ...plugins.map((plugin) => ({ plugin })),
        { plugin: createLayoutPlugin(naming) },
      ]);
      if (modules.editorPlugins !== undefined || modules.editorPluginError !== undefined) {
        yield* loadProjectEditorPlugins(host, editor, modules.editorPlugins, {
          ...(modules.editorPluginPath !== undefined && { sourcePath: modules.editorPluginPath }),
          ...(modules.editorPluginError !== undefined && {
            preflightError: modules.editorPluginError,
          }),
        });
      }

      let initializedDefaultDocument = false;
      const syncDocuments = () => {
        if (connection.state.connection !== "open") return;
        editor.syncOpenDocuments();
        if (initializedDefaultDocument) return;
        initializedDefaultDocument = true;
        const { documents } = connection.state;
        if (editor.ui.state.file !== null && editor.canOpen(editor.ui.state.file)) return;
        const restored = editor.ui.state.openTabs.find((path) => editor.canOpen(path));
        const start = connection.state.startScene || editor.project.startScene;
        const first =
          restored ??
          (documents.has(start)
            ? start
            : [...documents.keys()].find((path) => path.endsWith(".scene")));
        if (first !== undefined) editor.open(first, { recordHistory: false });
      };
      yield* scopedStop(() => connection.subscribe(syncDocuments));
      // The session hello can arrive while project content and plugins are loading.
      syncDocuments();
      editor.workspace.rejoin();

      const computeDesktopMenuState = (): DesktopMenuState => {
        const isActionEnabled = (id: string): boolean => {
          const action = editor.extensions.state.actions.find((a) => a.id === id);
          return action !== undefined && editor.blocked(action) === null;
        };
        return {
          save: isActionEnabled("save"),
          "edit.undo": isActionEnabled("undo"),
          "edit.redo": isActionEnabled("redo"),
          "navigate.back": nav.store.state.canGoBack,
          "navigate.forward": nav.store.state.canGoForward,
          "play.pause": isActionEnabled("play.pause"),
          "play.step": isActionEnabled("play.step"),
        };
      };

      const desktopBridge = createDesktopBridge({
        service: editor.service,
        perform: (actionId) => {
          const action = editor.extensions.state.actions.find((a) => a.id === actionId);
          if (action && editor.blocked(action) === null) {
            editor.perform(action);
          }
        },
        undoCode: () => codeBridge.undoActiveEditor(),
        redoCode: () => codeBridge.redoActiveEditor(),
        closeActiveTabOrDiff: createEditorCloseTabOrDiffHandler(codeStore, codeBridge, editor),
        getMenuState: computeDesktopMenuState,
      });

      const syncDesktopShell = () => {
        if (!desktopBridge.isDesktop) return;
        desktopBridge.syncMenu();
        desktopBridge.syncTitlebarMetrics(topBarHeightForDensity(shell.state.density));
      };
      onDesktopChangeHandler = (isDesktop) => {
        if (isDesktop) syncDesktopShell();
      };
      yield* scopedStop(() => desktopBridge.start());
      yield* scopedStop(() => shell.subscribe(syncDesktopShell));
      yield* scopedStop(() => editor.ui.subscribe(() => desktopBridge.syncMenu()));
      yield* scopedStop(() => connection.subscribe(() => desktopBridge.syncMenu()));
      yield* scopedStop(() => editor.unfinished.subscribe(() => desktopBridge.syncMenu()));
      yield* scopedStop(() => {
        let stop: (() => void) | undefined;
        const subscribeRun = () => {
          stop?.();
          stop = play.state.state.run?.state.subscribe(() => desktopBridge.syncMenu());
          desktopBridge.syncMenu();
        };
        subscribeRun();
        const unsubscribe = play.state.subscribe(subscribeRun);
        return () => {
          unsubscribe();
          stop?.();
        };
      });
      yield* scopedStop(() => editor.running.subscribe(() => desktopBridge.syncMenu()));
      yield* scopedStop(() => codeStore.subscribe(() => desktopBridge.syncMenu()));
      yield* scopedStop(() => nav.store.subscribe(() => desktopBridge.syncMenu()));
      yield* scopedStop(() => editor.extensions.subscribe(() => desktopBridge.syncMenu()));
      if (desktopBridge.isDesktop) {
        syncDesktopShell();
      }

      const reactRoot = yield* Effect.acquireRelease(
        Effect.sync(() => createRoot(root)),
        (mounted) => Effect.sync(() => mounted.unmount()),
      );
      reactRoot.render(
        <EditorProvider value={editor}>
          <CodeBridgeProvider value={codeBridge}>
            <NavigationProvider value={nav}>
              <App
                shell={shell}
                commandDialog={commandDialog}
                frecency={frecency}
                play={play}
                shortcutGuide={shortcutGuide}
                naming={naming}
                desktopBridge={desktopBridge}
              />
            </NavigationProvider>
          </CodeBridgeProvider>
        </EditorProvider>,
      );

      yield* scopedStop(() =>
        bindPageLifecycle(pageScope, {
          onRestore: () => void editor.refreshContentState(),
          onUnload: () => connection.dispose(),
        }),
      );
    }),
  );
}
