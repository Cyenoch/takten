import { freeName } from "@takten/commands";
import type {
  CodeComponentInfo as CodeComponentInfoType,
  CodeSymbol as CodeSymbolType,
  LspDocumentSymbol,
} from "@takten/tools-host/lsp";
import { Schema } from "effect";

const CodeLocationSchema = Schema.Struct({
  file: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
  preview: Schema.optional(Schema.String),
});

const CodeSymbolKindSchema = Schema.Literals([
  "component",
  "function",
  "class",
  "interface",
  "type",
  "variable",
  "enum",
  "method",
  "property",
  "other",
]);

const CodeSymbolSchema: Schema.Codec<CodeSymbolType> = Schema.Struct({
  name: Schema.String,
  kind: CodeSymbolKindSchema,
  container: Schema.optional(Schema.String),
  file: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
});

const CodeHoverSchema = Schema.Struct({
  type: Schema.String,
  documentation: Schema.optional(Schema.String),
});

const CodeComponentInfoSchema: Schema.Codec<CodeComponentInfoType> = Schema.Struct({
  component: Schema.String,
  definition: Schema.NullOr(CodeLocationSchema),
  fieldTypes: Schema.Record(Schema.String, CodeHoverSchema),
});
import { useCallback, useEffect, useMemo, useState } from "react";

import { canPlace, newFile, placeFiles } from "../assets/files";
import { assetNames, withoutEnding } from "../assets/kinds";
import { codeDiagnostics } from "../codeIntel";
import { requestCloseCodeTabOrPrompt } from "../code/CodeWorkspace";
import { useOptionalCodeBridge } from "../code/context";
import type { CodeLspBridge } from "../code/lspBridge";
import { showComponentUsages } from "../codeUsages";
import { createEntities } from "../createEntity";
import type { DesktopBridge } from "../desktopBridge";
import { useEditor, useExtensions, useSession, useUi, useUnsaved } from "../hooks";
import { imports } from "../imports";
import {
  focusPanel,
  layoutKeys,
  layoutTitle,
  panelActions,
  scheduleDocumentFocus,
} from "../layout/actions";
import { sideOf } from "../layout/model";
import { isTool } from "../layout/workspace";
import { t } from "../messages";
import { useOptionalNavigation } from "../navigation/context";
import { useProblems } from "../panels/problems";
import type { PlayService } from "../play/plugin";
import type { ServicesController } from "../servicesState";
import { useStore } from "../store";
import { triggerWindowControl, useWindowChrome } from "../windowChrome";
import type { Density, Scheme } from "../../ui";
import type { DarkFlavor } from "../../ui/theme";
import type { FrecencyStore } from "./frecency";
import { COMMAND_DIALOG_MESSAGES } from "./messages";
import { collectEditorDiagnostics, goToEditorProblem } from "./providers/dataAndProblems";
import { parseCommandQuery, type ParsedCommandQuery } from "./query";
import {
  currentCommandPage,
  currentCommandQuery,
  currentCommandScopeSource,
  type CommandDialogStore,
} from "./store";
import type {
  CommandAssetSnapshot,
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandDialogShellLike,
  CommandPanelSnapshot,
  CommandSymbolStatus,
  CommandVisualTab,
} from "./types";

const WORKSPACE_SYMBOL_DEBOUNCE_MS = 120;

const WorkspaceSymbolsResponseSchema = Schema.Struct({
  symbols: Schema.optionalKey(Schema.Array(CodeSymbolSchema)),
});

const LspSpanSchema = Schema.Struct({
  startLine: Schema.Int,
  startColumn: Schema.Int,
  endLine: Schema.Int,
  endColumn: Schema.Int,
});

const LspDocumentSymbolSchema: Schema.Codec<LspDocumentSymbol> = Schema.Struct({
  name: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  kind: Schema.Number,
  range: LspSpanSchema,
  selectionRange: LspSpanSchema,
  children: Schema.optionalKey(
    Schema.Array(Schema.suspend((): Schema.Codec<LspDocumentSymbol> => LspDocumentSymbolSchema)),
  ),
});

const LspDocumentSymbolsResponseSchema = Schema.Array(LspDocumentSymbolSchema);

const IDLE_SYMBOL_STATUS: CommandSymbolStatus = { kind: "idle" };
const LOADING_SYMBOL_STATUS: CommandSymbolStatus = { kind: "loading" };
const READY_SYMBOL_STATUS: CommandSymbolStatus = { kind: "ready" };

function formatActionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface SharedTreeFetchEntry {
  inFlight: Promise<boolean> | null;
  failed: boolean;
  wasLoading: boolean;
  readonly subscribers: Set<(failed: boolean) => void>;
}

const sharedTreeFetchMap = new WeakMap<CodeLspBridge, SharedTreeFetchEntry>();

function notifyTreeSubscribers(entry: SharedTreeFetchEntry): void {
  for (const sub of entry.subscribers) {
    sub(entry.failed);
  }
}

function getOrCreateSharedTreeEntry(bridge: CodeLspBridge): SharedTreeFetchEntry {
  let entry = sharedTreeFetchMap.get(bridge);
  if (entry) return entry;
  entry = {
    inFlight: null,
    failed: false,
    wasLoading: bridge.store.state.treeLoading,
    subscribers: new Set(),
  };
  sharedTreeFetchMap.set(bridge, entry);
  bridge.store.subscribe(() => {
    const { treeLoaded, treeLoading } = bridge.store.state;
    if (treeLoaded) {
      entry.wasLoading = false;
      if (entry.failed) {
        entry.failed = false;
        notifyTreeSubscribers(entry);
      }
      return;
    }
    if (treeLoading) {
      entry.wasLoading = true;
      return;
    }
    if (entry.wasLoading) {
      entry.wasLoading = false;
      if (!entry.failed) {
        entry.failed = true;
        notifyTreeSubscribers(entry);
      }
    }
  });
  return entry;
}

function subscribeSharedTreeError(
  bridge: CodeLspBridge,
  listener: (failed: boolean) => void,
): () => void {
  const entry = getOrCreateSharedTreeEntry(bridge);
  entry.subscribers.add(listener);
  return () => {
    entry.subscribers.delete(listener);
  };
}

function getSharedTreeError(bridge: CodeLspBridge): boolean {
  if (bridge.store.state.treeLoaded) return false;
  return getOrCreateSharedTreeEntry(bridge).failed;
}

function startSharedTreeRefresh(
  bridge: CodeLspBridge,
  options?: { readonly forceRetry?: boolean; readonly onError?: (err: unknown) => void },
): Promise<boolean> {
  const entry = getOrCreateSharedTreeEntry(bridge);
  if (options?.forceRetry) {
    entry.failed = false;
    notifyTreeSubscribers(entry);
  }
  if (entry.inFlight) return entry.inFlight;
  if (bridge.store.state.treeLoaded) {
    if (entry.failed) {
      entry.failed = false;
      notifyTreeSubscribers(entry);
    }
    return Promise.resolve(true);
  }

  // If another surface already kicked off loading outside `commandDialog`, observe its completion.
  if (bridge.store.state.treeLoading) {
    entry.wasLoading = true;
    entry.inFlight = new Promise<boolean>((resolve) => {
      const stop = bridge.store.subscribe(() => {
        const { treeLoaded, treeLoading } = bridge.store.state;
        if (!treeLoading) {
          stop();
          entry.inFlight = null;
          entry.wasLoading = false;
          entry.failed = !treeLoaded;
          notifyTreeSubscribers(entry);
          resolve(treeLoaded);
        }
      });
    });
    return entry.inFlight;
  }

  entry.wasLoading = true;
  const run = Promise.resolve()
    .then(() => bridge.refreshTree())
    .then(
      () => bridge.store.state.treeLoaded,
      (error) => {
        options?.onError?.(error);
        return false;
      },
    )
    .then((ok) => {
      entry.inFlight = null;
      entry.wasLoading = false;
      entry.failed = !ok;
      notifyTreeSubscribers(entry);
      return ok;
    });
  entry.inFlight = run;
  return run;
}

export interface EditorCommandDialogAdapterProps {
  readonly store: CommandDialogStore;
  readonly frecency?: FrecencyStore;
  readonly shell?: CommandDialogShellLike | null;
  readonly play?: PlayService | null;
  readonly services?: ServicesController | null;
  readonly desktopBridge?: DesktopBridge | null;
}

/**
 * Host bridge assembling live `CommandDialogDataSource` & `CommandDialogHostActions`
 * from `EditorService`, `CodeLspBridge`, Navigation, Play, Services, and Desktop IPC
 * while mounted, keeping heavyweight subscriptions idle while the dialog is closed.
 */
export function useEditorCommandDialogAdapter({
  store,
  shell,
  play,
  services,
  desktopBridge,
}: Omit<EditorCommandDialogAdapterProps, "frecency">): {
  readonly dataSource: CommandDialogDataSource;
  readonly hostActions: CommandDialogHostActions;
} {
  const editor = useEditor();
  const codeBridge = useOptionalCodeBridge();
  const nav = useOptionalNavigation();
  const chrome = useWindowChrome();

  const dialogState = useStore(store, (s) => s);
  const documents = useSession((s) => s.documents);
  const startScene = useSession((s) => s.startScene);
  const assetsList = useSession((s) => s.assets);
  const dataMap = useSession((s) => s.data);
  const conflicts = useSession((s) => s.status.conflicts);
  const diskProblems = useSession((s) => s.status.diskProblems);
  const unsavedFiles = useUnsaved();
  const uiFile = useUi((s) => s.file);
  const uiOpenTabs = useUi((s) => s.openTabs);
  const selection = useUi((s) => s.selection);
  const extensions = useExtensions((s) => s);
  const viewportSettings = useStore(editor.viewport, (s) => s);
  const contentMeta = useStore(editor.contentMeta, (s) => s);
  const workspaceState = useStore(editor.workspace, (s) => s);
  const refusedImports = useStore(imports, (s) => s.refused);
  const lspDiagState = useStore(codeDiagnostics, (s) => s);
  const liveProblems = useProblems();

  const [codeState, setCodeState] = useState(() => codeBridge?.store.state ?? null);
  useEffect(() => {
    if (!codeBridge) {
      setCodeState(null);
      return;
    }
    setCodeState(codeBridge.store.state);
    return codeBridge.store.subscribe(() => setCodeState(codeBridge.store.state));
  }, [codeBridge]);

  const [shellLook, setShellLook] = useState<{
    readonly scheme: Scheme;
    readonly darkFlavor: DarkFlavor;
    readonly density: Density;
  }>(() => ({
    scheme: shell?.state.scheme ?? "system",
    darkFlavor: shell?.state.darkFlavor ?? "mocha",
    density: shell?.state.density ?? "compact",
  }));
  useEffect(() => {
    if (!shell) return;
    setShellLook({
      scheme: shell.state.scheme,
      darkFlavor: shell.state.darkFlavor ?? "mocha",
      density: shell.state.density,
    });
    return shell.subscribe(() =>
      setShellLook({
        scheme: shell.state.scheme,
        darkFlavor: shell.state.darkFlavor ?? "mocha",
        density: shell.state.density,
      }),
    );
  }, [shell]);

  const [servicesOpen, setServicesOpen] = useState(
    () => services?.store.state.current.open ?? false,
  );
  useEffect(() => {
    if (!services) {
      setServicesOpen(false);
      return;
    }
    setServicesOpen(services.store.state.current.open);
    return services.store.subscribe(() => setServicesOpen(services.store.state.current.open));
  }, [services]);

  const [playRun, setPlayRun] = useState(() => play?.state.state.run ?? null);
  useEffect(() => {
    if (!play) {
      setPlayRun(null);
      return;
    }
    setPlayRun(play.state.state.run);
    return play.state.subscribe(() => setPlayRun(play.state.state.run));
  }, [play]);

  const [runEnvState, setRunEnvState] = useState<"sandbox" | "live-dev" | null>(null);
  useEffect(() => {
    if (!playRun) {
      setRunEnvState(null);
      return;
    }
    setRunEnvState(playRun.state.state.runEnv.mode);
    return playRun.state.subscribe(() => setRunEnvState(playRun.state.state.runEnv.mode));
  }, [playRun]);

  // S2: Track initial code-tree fetch across reopen so in-flight failures still surface retry row.
  const [treeFetchError, setTreeFetchError] = useState(() =>
    codeBridge ? getSharedTreeError(codeBridge) : false,
  );
  useEffect(() => {
    if (!codeBridge) {
      setTreeFetchError(false);
      return;
    }
    setTreeFetchError(getSharedTreeError(codeBridge));
    const unsub = subscribeSharedTreeError(codeBridge, setTreeFetchError);
    if (!codeBridge.store.state.treeLoaded && !getSharedTreeError(codeBridge)) {
      void startSharedTreeRefresh(codeBridge, { onError: (err) => editor.report(err) });
    }
    return unsub;
  }, [codeBridge, editor]);

  const rootParsedQuery = useMemo<ParsedCommandQuery | null>(() => {
    if (dialogState.status !== "open") return null;
    if (currentCommandPage(dialogState).kind !== "root") return null;
    return parseCommandQuery(
      currentCommandQuery(dialogState),
      dialogState.mode,
      dialogState.scope,
      {
        scopeSource: currentCommandScopeSource(dialogState),
        allowPrefix: dialogState.mode === "quickOpen",
        pageKind: "root",
      },
    );
  }, [dialogState]);

  // S1: Key document LSP symbols (`@`) strictly on (bridge, file, version, lspGeneration, wsStatus, sessionId).
  const activeCodeFile = codeState?.activeFile ?? null;
  const activeCodeTab =
    activeCodeFile !== null
      ? (codeState?.tabs.find((t) => t.file === activeCodeFile) ?? null)
      : null;
  const activeCodeVersion = activeCodeTab?.version ?? 1;
  const lspGeneration = codeState?.lspGeneration ?? 0;
  const wsStatus = codeState?.wsStatus ?? "offline";
  const sessionId = codeState?.sessionId ?? "";
  const isLspConnected = wsStatus === "open" && sessionId !== "";
  const needDocSymbols = rootParsedQuery?.kind === "doc-symbol" && activeCodeFile !== null;

  const [docSymbolState, setDocSymbolState] = useState<
    | { readonly kind: "idle" }
    | {
        readonly kind: "loading";
        readonly bridge: CodeLspBridge;
        readonly file: string;
        readonly version: number;
        readonly lspGeneration: number;
        readonly sessionId: string;
      }
    | {
        readonly kind: "ready";
        readonly bridge: CodeLspBridge;
        readonly file: string;
        readonly version: number;
        readonly lspGeneration: number;
        readonly sessionId: string;
        readonly symbols: readonly LspDocumentSymbol[];
      }
    | {
        readonly kind: "error";
        readonly bridge: CodeLspBridge | null;
        readonly file: string;
        readonly version: number;
        readonly lspGeneration: number;
        readonly sessionId: string;
        readonly message: string;
      }
  >({ kind: "idle" });

  useEffect(() => {
    if (!needDocSymbols || !codeBridge || !activeCodeFile) {
      setDocSymbolState({ kind: "idle" });
      return;
    }
    if (!isLspConnected) {
      setDocSymbolState({
        kind: "error",
        bridge: codeBridge,
        file: activeCodeFile,
        version: activeCodeVersion,
        lspGeneration,
        sessionId,
        message: COMMAND_DIALOG_MESSAGES.commands.lspUnavailable,
      });
      return;
    }
    let cancelled = false;
    setDocSymbolState({
      kind: "loading",
      bridge: codeBridge,
      file: activeCodeFile,
      version: activeCodeVersion,
      lspGeneration,
      sessionId,
    });
    void codeBridge
      .requestDocumentSymbols(activeCodeFile)
      .then((rawList) => {
        if (cancelled) return;
        const live = codeBridge.store.state;
        if (live.wsStatus !== "open" || live.sessionId !== sessionId) {
          return;
        }
        const decoded = Schema.decodeUnknownSync(LspDocumentSymbolsResponseSchema)(rawList);
        setDocSymbolState({
          kind: "ready",
          bridge: codeBridge,
          file: activeCodeFile,
          version: activeCodeVersion,
          lspGeneration,
          sessionId,
          symbols: decoded,
        });
      })
      .catch((error) => {
        if (cancelled) return;
        setDocSymbolState({
          kind: "error",
          bridge: codeBridge,
          file: activeCodeFile,
          version: activeCodeVersion,
          lspGeneration,
          sessionId,
          message: formatActionError(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    needDocSymbols,
    codeBridge,
    activeCodeFile,
    activeCodeVersion,
    lspGeneration,
    isLspConnected,
    sessionId,
  ]);

  const matchedDocSymbols = useMemo<readonly LspDocumentSymbol[]>(() => {
    if (!needDocSymbols || !codeBridge || activeCodeFile === null || !isLspConnected) return [];
    if (
      docSymbolState.kind === "ready" &&
      docSymbolState.bridge === codeBridge &&
      docSymbolState.file === activeCodeFile &&
      docSymbolState.version === activeCodeVersion &&
      docSymbolState.lspGeneration === lspGeneration &&
      docSymbolState.sessionId === sessionId
    ) {
      return docSymbolState.symbols;
    }
    return [];
  }, [
    needDocSymbols,
    codeBridge,
    docSymbolState,
    activeCodeFile,
    activeCodeVersion,
    lspGeneration,
    isLspConnected,
    sessionId,
  ]);

  const docSymbolStatus = useMemo<CommandSymbolStatus>(() => {
    if (!needDocSymbols || activeCodeFile === null) return IDLE_SYMBOL_STATUS;
    if (!isLspConnected) {
      return { kind: "error", message: COMMAND_DIALOG_MESSAGES.commands.lspUnavailable };
    }
    if (
      docSymbolState.kind !== "idle" &&
      docSymbolState.bridge === codeBridge &&
      docSymbolState.file === activeCodeFile &&
      docSymbolState.version === activeCodeVersion &&
      docSymbolState.lspGeneration === lspGeneration &&
      docSymbolState.sessionId === sessionId
    ) {
      if (docSymbolState.kind === "loading") return LOADING_SYMBOL_STATUS;
      if (docSymbolState.kind === "error")
        return { kind: "error", message: docSymbolState.message };
      return READY_SYMBOL_STATUS;
    }
    return LOADING_SYMBOL_STATUS;
  }, [
    needDocSymbols,
    codeBridge,
    docSymbolState,
    activeCodeFile,
    activeCodeVersion,
    lspGeneration,
    isLspConnected,
    sessionId,
  ]);

  // Debounced workspace LSP symbols (`#` or broad search >= 2 chars), keyed by (editor, needle) with AbortController.
  const workspaceSymbolNeedle = useMemo(() => {
    if (!rootParsedQuery) return "";
    if (rootParsedQuery.kind === "workspace-symbol") return rootParsedQuery.fuzzyQuery.trim();
    if (
      rootParsedQuery.kind === "standard" &&
      rootParsedQuery.line === undefined &&
      (rootParsedQuery.effectiveScope === "all" || rootParsedQuery.effectiveScope === "code")
    ) {
      return rootParsedQuery.fuzzyQuery.trim();
    }
    return "";
  }, [rootParsedQuery]);

  const [wsSymbolState, setWsSymbolState] = useState<
    | { readonly kind: "idle" }
    | { readonly kind: "loading"; readonly editor: typeof editor; readonly needle: string }
    | {
        readonly kind: "ready";
        readonly editor: typeof editor;
        readonly needle: string;
        readonly symbols: readonly CodeSymbolType[];
      }
    | {
        readonly kind: "error";
        readonly editor: typeof editor;
        readonly needle: string;
        readonly message: string;
      }
  >({ kind: "idle" });

  useEffect(() => {
    if (workspaceSymbolNeedle.length < 2) {
      setWsSymbolState({ kind: "idle" });
      return;
    }
    const controller = new AbortController();
    setWsSymbolState({ kind: "loading", editor, needle: workspaceSymbolNeedle });
    const timer = setTimeout(() => {
      void editor.service
        .post("/_editor/lsp/symbols", { query: workspaceSymbolNeedle }, controller.signal)
        .then((raw) => {
          if (controller.signal.aborted) return;
          const decoded = Schema.decodeUnknownSync(WorkspaceSymbolsResponseSchema)(raw);
          setWsSymbolState({
            kind: "ready",
            editor,
            needle: workspaceSymbolNeedle,
            symbols: (decoded.symbols ?? []).slice(0, 30),
          });
        })
        .catch((error) => {
          if (controller.signal.aborted) return;
          setWsSymbolState({
            kind: "error",
            editor,
            needle: workspaceSymbolNeedle,
            message: formatActionError(error),
          });
        });
    }, WORKSPACE_SYMBOL_DEBOUNCE_MS);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [editor, workspaceSymbolNeedle]);

  const matchedWorkspaceSymbols = useMemo<readonly CodeSymbolType[]>(() => {
    if (workspaceSymbolNeedle.length < 2) return [];
    if (
      wsSymbolState.kind === "ready" &&
      wsSymbolState.editor === editor &&
      wsSymbolState.needle === workspaceSymbolNeedle
    ) {
      return wsSymbolState.symbols;
    }
    return [];
  }, [editor, workspaceSymbolNeedle, wsSymbolState]);

  const workspaceSymbolStatus = useMemo<CommandSymbolStatus>(() => {
    if (workspaceSymbolNeedle.length < 2) return IDLE_SYMBOL_STATUS;
    if (
      wsSymbolState.kind !== "idle" &&
      wsSymbolState.editor === editor &&
      wsSymbolState.needle === workspaceSymbolNeedle
    ) {
      if (wsSymbolState.kind === "loading") return LOADING_SYMBOL_STATUS;
      if (wsSymbolState.kind === "error") return { kind: "error", message: wsSymbolState.message };
      return READY_SYMBOL_STATUS;
    }
    return LOADING_SYMBOL_STATUS;
  }, [editor, workspaceSymbolNeedle, wsSymbolState]);

  const diagnostics = useMemo(
    () => collectEditorDiagnostics(editor, liveProblems),
    [editor, liveProblems, conflicts, diskProblems, refusedImports, lspDiagState],
  );

  const openDocument = editor.document;
  const dataSource = useMemo<CommandDialogDataSource>(() => {
    const { workspace } = editor;
    const panels: CommandPanelSnapshot[] = extensions.panels.map((panel) => {
      const side = sideOf(workspaceState.layout, panel.id) ?? null;
      const isOpen = workspace.isOpen(panel.id);
      const isFloating = side !== null && workspaceState.floats[side] === panel.id;
      const isAway = workspaceState.away.has(panel.id);
      const isFolded =
        side !== null &&
        !isOpen &&
        workspaceState.layout.regions[side].mode !== "open" &&
        !workspaceState.layout.closed.includes(panel.id);
      return {
        id: panel.id,
        title: panel.title,
        icon: panel.icon,
        area: panel.area,
        side,
        isOpen,
        isFolded,
        isFloating,
        isAway,
        isTool: isTool(panel),
        isPinned: workspaceState.layout.pinned.includes(panel.id),
      };
    });

    const visualFiles =
      uiFile !== null && !uiOpenTabs.includes(uiFile) ? [...uiOpenTabs, uiFile] : uiOpenTabs;
    const visualTabs: CommandVisualTab[] = visualFiles.map((file) => {
      const kind = editor.kindOf(file);
      return {
        file,
        title: kind ? withoutEnding(kind, file) : file,
        icon: kind?.icon ?? "scene",
        dirty: unsavedFiles.has(file),
        active: file === uiFile,
      };
    });

    const keys = layoutKeys(workspace);
    const titles: Record<string, string> = {};
    for (const k of keys) titles[k] = layoutTitle(k);

    const names = [...assetNames(editor)];
    const isEditableDoc = openDocument.kind === "ok" && !openDocument.live;
    const assets: CommandAssetSnapshot[] = names.map((path) => {
      const file = editor.assetFileOf(path);
      const kind = editor.kindOf(file);
      const slash = path.lastIndexOf("/");
      const name = slash >= 0 ? path.slice(slash + 1) : path;
      return {
        path,
        file,
        name,
        kindTitle: kind?.title ?? COMMAND_DIALOG_MESSAGES.sections.otherAssets,
        icon: kind?.icon ?? "file",
        isPicture: kind?.isPicture === true,
        ...(kind?.asset !== undefined ? { assetKind: kind.asset } : {}),
        ...(kind?.isPicture ? { thumbnailUrl: editor.assetUrl(path) } : {}),
        canOpen: editor.canOpen(file),
        canPlace: isEditableDoc && canPlace(editor, [file]),
      };
    });

    const canAssignSpriteTexture =
      isEditableDoc &&
      selection.some((id) => {
        const entity = openDocument.resolved.entities.get(id);
        return entity !== undefined && Object.hasOwn(entity.components, "Sprite");
      });

    const particleFiles = [...dataMap.keys()]
      .filter((file) => file.endsWith(".particle.json"))
      .sort();
    const layoutsObj = { keys, current: workspaceState.current, titles };

    return {
      editorMode: codeState?.mode ?? "visual",
      panels,
      activePanelId: workspaceState.choices[0] ?? null,
      hasServices: Boolean(services) && (editor.project.services?.length ?? 0) > 0,
      servicesOpen,
      hasShell: Boolean(shell),
      hasCodeWorkspace: Boolean(codeBridge),
      codeTabs: codeState?.tabs ?? [],
      activeCodeFile: codeState?.activeFile ?? null,
      activeDiff: codeState?.activeDiff ?? null,
      visualTabs,
      actions: extensions.actions,
      activeToolId: editor.activeTool?.id,
      getActionBlocked: (action) => editor.blocked(action),
      viewportSettings,
      scheme: shellLook.scheme,
      darkFlavor: shellLook.darkFlavor,
      density: shellLook.density,
      layouts: layoutsObj,
      documents,
      startScene: startScene || editor.project.startScene,
      unsavedFiles,
      openDocument,
      selection,
      registry: editor.registry,
      getEntityIcon: (components, hasChildren) => editor.iconOf(components, hasChildren),
      getComponentIcon: (type) => editor.iconOfComponent(type),
      assets,
      codeTree: codeState?.tree ?? [],
      codeTreeLoading: codeState?.treeLoading ?? false,
      codeTreeError: treeFetchError,
      workspaceSymbols: matchedWorkspaceSymbols,
      workspaceSymbolStatus,
      documentSymbols: matchedDocSymbols,
      docSymbolStatus,
      dataMap,
      contentMeta,
      particleFiles,
      diagnostics,
      hasActiveRun: playRun !== null,
      runEnvMode: runEnvState,
      isDesktop: Boolean(desktopBridge?.isDesktop || chrome.desktop),
      platform: chrome.platform,
      fileKinds: extensions.fileKinds,
      canOpenVisual: (path) => editor.canOpen(path),
      canInstantiatePrefab: isEditableDoc,
      canAssignSpriteTexture,
      hasActiveLocalDraft: editor.hasActiveLocalDraft(),
    };
  }, [
    editor,
    extensions,
    workspaceState,
    uiFile,
    uiOpenTabs,
    unsavedFiles,
    openDocument,
    selection,
    codeBridge,
    codeState,
    services,
    servicesOpen,
    shell,
    viewportSettings,
    shellLook,
    documents,
    startScene,
    assetsList,
    dataMap,
    contentMeta,
    treeFetchError,
    matchedWorkspaceSymbols,
    workspaceSymbolStatus,
    matchedDocSymbols,
    docSymbolStatus,
    diagnostics,
    playRun,
    runEnvState,
    desktopBridge,
    chrome,
  ]);

  const ensureVisualMode = useCallback(() => {
    if (!codeBridge || codeBridge.store.state.mode === "visual") return;
    if (nav) nav.recordModeSwitch("visual");
    else {
      void codeBridge.handoffCleanManagedTabs();
      codeBridge.store.setMode("visual");
    }
  }, [codeBridge, nav]);

  const focusVisualStage = useCallback(() => {
    const doc = typeof document !== "undefined" ? document : undefined;
    scheduleDocumentFocus(doc, () => {
      const view = editor.view.state.current;
      if (view) {
        view.focus();
        return doc !== undefined && doc.activeElement !== null && doc.activeElement !== doc.body;
      }
      const canvas = doc?.querySelector<HTMLElement>("main[data-canvas]") ?? null;
      if (
        canvas &&
        canvas.isConnected &&
        (canvas.tabIndex >= 0 || canvas.getAttribute("tabindex") !== null)
      ) {
        canvas.focus({ preventScroll: true });
        return doc?.activeElement === canvas || canvas.contains(doc?.activeElement ?? null);
      }
      return false;
    });
  }, [editor]);

  const focusCodeStage = useCallback(
    (targetFile?: string | null) => {
      if (!codeBridge) return;
      const file = targetFile !== undefined ? targetFile : codeBridge.store.state.activeFile;
      if (file !== null) codeBridge.store.requestFocus(file);
      const doc = typeof document !== "undefined" ? document : undefined;
      scheduleDocumentFocus(doc, () => {
        if (!doc) return false;
        const active = doc.activeElement as HTMLElement | null;
        if (active && active !== doc.body && active.closest?.("[data-code-editor]")) {
          return true;
        }
        const target = doc.querySelector<HTMLElement>(
          '[data-code-editor] [role="textbox"], [data-code-editor] .native-edit-context, [data-code-editor] textarea.inputarea, [data-code-editor] textarea',
        );
        if (!target || !target.isConnected) return false;
        target.focus();
        return doc.activeElement === target || Boolean(target.contains?.(doc.activeElement));
      });
    },
    [codeBridge],
  );

  // M4 + S3: Typed Promise<boolean> code-location opener reusing `CodeLspBridge.openFile` mode/nav path cleanly.
  const openCodeTarget = useCallback(
    async (
      loc: { readonly file: string; readonly line?: number; readonly column?: number },
      options?: { readonly external?: boolean; readonly signal?: AbortSignal },
    ): Promise<boolean> => {
      if (options?.signal?.aborted) return false;
      if (!options?.external && codeBridge !== null) {
        try {
          const wasOpenInTarget =
            codeBridge.store.state.mode === "code" &&
            codeBridge.store.state.activeFile === loc.file;
          const beforeRevealSeq = codeBridge.store.tabOf(loc.file)?.pendingReveal?.seq;
          await codeBridge.openFile(loc.file, {
            ...(loc.line !== undefined ? { line: loc.line } : {}),
            ...(loc.column !== undefined ? { column: loc.column } : {}),
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          if (options?.signal?.aborted) return false;
          const after = codeBridge.store.state;
          if (after.mode !== "code" || after.activeFile !== loc.file) {
            return false;
          }
          if (
            wasOpenInTarget &&
            loc.line !== undefined &&
            codeBridge.store.tabOf(loc.file)?.pendingReveal?.seq === beforeRevealSeq
          ) {
            return false;
          }
          focusCodeStage(loc.file);
          return true;
        } catch (error) {
          if (options?.signal?.aborted) return false;
          editor.report(error);
          return false;
        }
      }
      try {
        await editor.service.post(
          "/_editor/open",
          {
            file: loc.file,
            ...(loc.line !== undefined && { line: loc.line }),
            ...(loc.column !== undefined && { column: loc.column }),
          },
          options?.signal,
        );
        return !options?.signal?.aborted;
      } catch (error) {
        if (options?.signal?.aborted) return false;
        editor.report(error);
        return false;
      }
    },
    [codeBridge, editor, focusCodeStage],
  );

  const hostActions = useMemo<CommandDialogHostActions>(
    () => ({
      openAndFocusPanel(panelId) {
        const { workspace } = editor;
        if (workspaceState.away.has(panelId)) {
          workspace.show(panelId);
        } else {
          const side = sideOf(workspace.state.layout, panelId);
          const isThere =
            side !== undefined &&
            workspace.state.regions[side].groups.some(({ tabs }) => tabs.includes(panelId));
          const squeezed = side !== undefined && workspace.state.regions[side].squeezed;
          if (!isThere && !squeezed) workspace.dock(panelId);
          else workspace.show(panelId);
        }
        focusPanel(
          workspace,
          panelId,
          panelId === "search" ? { selector: "#code-search-input" } : undefined,
        );
        return true;
      },
      closePanel(panelId) {
        editor.workspace.close(panelId);
        return true;
      },
      togglePinPanel(panelId) {
        const pinned = editor.workspace.state.layout.pinned.includes(panelId);
        editor.workspace.pin(panelId, !pinned);
        return true;
      },
      getPanelActions(panelId) {
        return panelActions(editor.workspace, panelId);
      },
      async openServicesDrawer() {
        if (!services) return false;
        await services.open();
        return true;
      },
      closeServicesDrawer() {
        if (!services) return false;
        services.close();
        return true;
      },
      switchEditorMode(mode) {
        // Without a code bridge the editor is already fixed in visual mode; switching to code requires codeBridge.
        if (!codeBridge) return mode === "visual";
        if (codeBridge.store.state.mode !== mode) {
          if (nav) {
            nav.recordModeSwitch(mode);
          } else if (mode === "visual") {
            void codeBridge.handoffCleanManagedTabs();
            codeBridge.store.setMode("visual");
          } else {
            codeBridge.enterCodeMode();
          }
        }
        if (mode === "code") {
          focusCodeStage();
        } else {
          focusVisualStage();
        }
        return true;
      },
      openCodeTab(file) {
        if (!codeBridge) return false;
        if (nav) nav.recordModeSwitch("code");
        else codeBridge.enterCodeMode();
        nav?.recordCodeTabSwitch(file);
        codeBridge.closeGitDiff();
        codeBridge.store.setActiveFile(file);
        focusCodeStage(file);
        return true;
      },
      closeCodeTab(file) {
        if (!codeBridge) return false;
        const tab = codeBridge.store.tabOf(file);
        if (!tab) return false;
        if (tab.dirty) {
          if (codeBridge.store.state.mode !== "code") {
            editor.notices.add({
              title: COMMAND_DIALOG_MESSAGES.actions.closeTab,
              description: COMMAND_DIALOG_MESSAGES.blocked.dirtyBackgroundTab,
            });
            return false;
          }
          return requestCloseCodeTabOrPrompt(codeBridge, file);
        }
        return codeBridge.closeTab(file);
      },
      closeDiffTab() {
        if (!codeBridge) return false;
        codeBridge.closeGitDiff();
        return true;
      },
      retryLoadCodeTree() {
        if (!codeBridge) return false;
        return startSharedTreeRefresh(codeBridge, {
          forceRetry: true,
          onError: (err) => editor.report(err),
        });
      },
      openDocument(file, options) {
        if (options?.signal?.aborted) return false;
        if (editor.canOpen(file)) {
          ensureVisualMode();
          editor.open(file);
          focusVisualStage();
          return true;
        }
        return openCodeTarget({ file }, options);
      },
      async instantiatePrefab(file) {
        const beforeDocs = editor.connection.state.documents;
        const beforeSel = editor.ui.state.selection;
        await placeFiles(editor, [file]);
        const changed =
          editor.connection.state.documents !== beforeDocs ||
          editor.ui.state.selection !== beforeSel;
        if (changed) ensureVisualMode();
        return changed;
      },
      focusAsset(file) {
        editor.focusAsset(file);
        return true;
      },
      async placeAsset(file) {
        const beforeDocs = editor.connection.state.documents;
        const beforeSel = editor.ui.state.selection;
        await placeFiles(editor, [file]);
        const changed =
          editor.connection.state.documents !== beforeDocs ||
          editor.ui.state.selection !== beforeSel;
        if (changed) ensureVisualMode();
        return changed;
      },
      async assignSpriteTexture(assetPath) {
        const open = editor.document;
        if (open.kind !== "ok" || open.live) return false;
        const cmds = editor.ui.state.selection.flatMap((id) => {
          const entity = open.resolved.entities.get(id);
          if (!entity || !Object.hasOwn(entity.components, "Sprite")) return [];
          return [
            {
              name: "component.set",
              input: {
                file: open.file,
                entity: id,
                component: "Sprite",
                fields: { texture: assetPath },
              },
            },
          ];
        });
        if (cmds.length === 0) return false;
        return editor.runAll("component.set", cmds);
      },
      goToEntity(file, entityIds, options) {
        if (!editor.canOpen(file)) return false;
        ensureVisualMode();
        editor.goTo(file, entityIds);
        const view = editor.view.state.current;
        if (options?.frame && editor.document.kind === "ok" && !editor.document.live) {
          view?.frameSelection();
        }
        if (options?.focusInspector) {
          editor.showPanel("components");
          focusPanel(editor.workspace, "components");
        } else {
          focusVisualStage();
        }
        return true;
      },
      openCodeLocation(loc, options) {
        return openCodeTarget(loc, options);
      },
      async openComponentDefinition(componentName, options) {
        if (options?.signal?.aborted) return false;
        try {
          const raw = await editor.service.post(
            "/_editor/lsp/component",
            {
              component: componentName,
            },
            options?.signal,
          );
          if (options?.signal?.aborted) return false;
          const info = Schema.decodeUnknownSync(CodeComponentInfoSchema)(raw);
          if (info.definition) {
            return openCodeTarget(info.definition, { signal: options?.signal });
          }
          editor.notices.add({
            title: COMMAND_DIALOG_MESSAGES.commands.entityComponentCode,
            description: COMMAND_DIALOG_MESSAGES.blocked.missingComponentDefinition(componentName),
          });
          return false;
        } catch (error) {
          if (options?.signal?.aborted) return false;
          editor.report(error);
          return false;
        }
      },
      showComponentUsages(componentName) {
        showComponentUsages(editor, componentName);
        return true;
      },
      async addComponent(entityIds, componentName, expectedFile) {
        const open = editor.document;
        if (open.kind !== "ok" || open.live) return false;
        if (expectedFile !== undefined && open.file !== expectedFile) {
          editor.notices.add({
            title: COMMAND_DIALOG_MESSAGES.commands.entityAddComponent,
            description: COMMAND_DIALOG_MESSAGES.blocked.documentChanged(expectedFile),
          });
          return false;
        }
        const commands = entityIds.flatMap((id) => {
          const entity = open.resolved.entities.get(id);
          if (!entity || Object.hasOwn(entity.components, componentName)) return [];
          return [
            {
              name: "component.add",
              input: { file: open.file, entity: id, component: componentName },
            },
          ];
        });
        if (commands.length === 0) return false;
        const done = await editor.runAll("component.add", commands);
        if (done) {
          ensureVisualMode();
          editor.showPanel("components");
          editor.select(entityIds, { component: componentName });
        }
        return done;
      },
      async createFileFromKind(kind, template) {
        const { file, command } = newFile(editor, kind, template);
        const ok = await editor.run(command.name, command.input);
        if (!ok) return false;
        if (editor.canOpen(file)) {
          ensureVisualMode();
          editor.open(file);
        } else {
          editor.notices.add({
            type: "done",
            title: t.files.created(kind.title),
            description: file,
          });
        }
        return true;
      },
      async createPrefab() {
        const { documents: docs } = editor.connection.state;
        const base = freeName("prefabs/prefab", (p) => docs.has(`${p}.prefab`));
        const file = `${base}.prefab`;
        const ok = await editor.run("document.write", {
          file,
          document: { root: "root", entities: { root: {} } },
        });
        if (!ok) return false;
        ensureVisualMode();
        editor.open(file);
        return true;
      },
      async createCodeFile(path) {
        if (!codeBridge) throw new Error(COMMAND_DIALOG_MESSAGES.blocked.unavailable);
        await codeBridge.createEntry(path, "file");
        return true;
      },
      async createEntityFromPreset(presetId) {
        const beforeDocs = editor.connection.state.documents;
        const beforeSel = editor.ui.state.selection;
        await createEntities(editor, [{ preset: presetId }]);
        return (
          editor.connection.state.documents !== beforeDocs ||
          editor.ui.state.selection !== beforeSel
        );
      },
      async performAction(action) {
        if (editor.blocked(action) !== null) return false;
        try {
          const result = await action.run();
          return result !== false;
        } catch (error) {
          editor.report(error);
          return false;
        }
      },
      async saveAll() {
        let allSaved = await editor.attempt(editor.connection.request({ type: "save" }));
        if (codeBridge) {
          for (const tab of codeBridge.store.state.tabs) {
            if (tab.dirty && !tab.readOnly) {
              const saved = await codeBridge.saveFile(tab.file);
              if (!saved) allSaved = false;
            }
          }
        }
        return allSaved;
      },
      async reloadProject() {
        await editor.attempt(
          Promise.all([
            editor.refreshContentState(),
            ...(codeBridge ? [codeBridge.refreshTree()] : []),
          ]),
        );
        if (editor.hasActiveLocalDraft()) return false;
        editor.reloadNow();
        return true;
      },
      restartPlay() {
        if (!play?.state.state.run) return false;
        play.restart();
        return true;
      },
      toggleRunEnv() {
        const run = play?.state.state.run;
        if (!run) return false;
        if (run.state.state.runEnv.mode === "sandbox") run.switchToLiveDev();
        else run.switchToSandbox(run.defaultSandboxBackend);
        return true;
      },
      resetZoom() {
        const resetAction = editor.extensions.state.actions.find(
          (a) => a.id === "viewport.resetZoom",
        );
        if (!resetAction || editor.blocked(resetAction) !== null) return false;
        return Promise.resolve(resetAction.run())
          .then((res) => res !== false)
          .catch((error) => {
            editor.report(error);
            return false;
          });
      },
      useLayout(key) {
        editor.workspace.use(key);
        return true;
      },
      restoreDefaultLayout() {
        editor.workspace.use("default");
        if (editor.workspace.changed) editor.workspace.restore();
        return true;
      },
      setAppearance(patch) {
        if (!shell) return false;
        shell.set(patch);
        return true;
      },
      async revealPath(path) {
        if (!desktopBridge) return false;
        try {
          await desktopBridge.reveal(path);
          return true;
        } catch (error) {
          editor.report(error);
          return false;
        }
      },
      async openLauncher() {
        if (!desktopBridge) return false;
        try {
          await desktopBridge.openLauncher();
          return true;
        } catch (error) {
          editor.report(error);
          return false;
        }
      },
      async openProject() {
        if (!desktopBridge) return false;
        try {
          await desktopBridge.openProject();
          return true;
        } catch (error) {
          editor.report(error);
          return false;
        }
      },
      closeActiveTab() {
        if (!codeBridge || codeBridge.store.state.mode !== "code") return false;
        if (codeBridge.store.state.activeDiff !== null) {
          codeBridge.closeGitDiff();
          return true;
        }
        const targetFile =
          codeBridge.store.state.activeFile ?? codeBridge.store.state.tabs.at(-1)?.file ?? null;
        if (targetFile === null) return false;
        const tab = codeBridge.store.tabOf(targetFile);
        if (!tab) return false;
        if (tab.dirty) return requestCloseCodeTabOrPrompt(codeBridge, targetFile);
        return codeBridge.closeTab(targetFile);
      },
      closeWindow() {
        if (desktopBridge) desktopBridge.handleKeyboardCloseIntent("window.closeWindow");
        else if (chrome.desktop) triggerWindowControl("close");
        else return false;
        return true;
      },
      focusCell(file, rowId, column) {
        ensureVisualMode();
        editor.focusCell(file, rowId, column);
        focusVisualStage();
        return true;
      },
      openTargetUsages(target, label) {
        editor.openTargetUsages(target, label);
        return true;
      },
      goToProblem(problem) {
        return goToEditorProblem(editor, problem, {
          onEnsureVisualMode: ensureVisualMode,
          openCodeLocation: openCodeTarget,
        });
      },
      reportError(error) {
        editor.report(error);
      },
    }),
    [
      editor,
      codeBridge,
      nav,
      services,
      play,
      shell,
      desktopBridge,
      chrome.desktop,
      workspaceState.away,
      ensureVisualMode,
      focusVisualStage,
      focusCodeStage,
      openCodeTarget,
    ],
  );

  return { dataSource, hostActions };
}
