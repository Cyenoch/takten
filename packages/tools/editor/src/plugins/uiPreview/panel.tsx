import * as stylex from "@stylexjs/stylex";
import { inspect, type InspectedNode, type UiNode } from "@takten/ui";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";

import type { CodeTreeEntry } from "../../codeRoutes";
import { openCodeLocation, PluginErrorBoundary } from "../../client/api";
import { subscribeCodeContentUpdated, subscribeCodeTreeChanges } from "../../client/codeChannel";
import type { EditorService } from "../../client/editor";
import { EditorProvider } from "../../client/hooks";
import { useStore } from "../../client/store";
import type {
  UiPreviewFileInfo,
  UiPreviewPrepareFailure,
  UiPreviewPrepareSuccess,
} from "../../uiRoutes";
import { Button, Empty, Icon, IconButton, PanelToolbar, Popover, Select, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { findUiNodeById, pickUiNodeAt, syncUiDebugTargets } from "../uiInspector/overlay";
import { ActiveUiInspector } from "../uiInspector/panel";
import { createTsxUiWritebackAdapter } from "../uiInspector/tsxWriteback";
import { renderInspectedNode } from "./headlessDomRenderer";
import {
  activePreviewUiStore,
  chooseNextPreviewStateId,
  clampPreviewDimension,
  DEFAULT_CUSTOM_PREVIEW_SIZE,
  resolvePreviewSafeArea,
  resolvePreviewViewportPreset,
  resolveTsxPreviewModule,
  selectTsxUiPreviewFile,
  setActivePreviewUiTarget,
  TsxUiPreviewSession,
  UI_PREVIEW_PRESETS,
  uiPreviewFilesStore,
  uiPreviewTargetStore,
  type PreviewUiTarget,
  type UiPreviewPresetId,
  type UiPreviewStateOption,
  type UiPreviewViewportSize,
} from "./model";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100%",
    minHeight: 0,
    backgroundColor: color.panel,
    color: color.ink,
    fontFamily: font.ui,
    fontSize: 12,
  },
  rootHidden: {
    position: "absolute",
    inset: 0,
    visibility: "hidden",
    pointerEvents: "none",
  },
  toolbar: {
    flexShrink: 0,
    height: 36,
    minHeight: 36,
    paddingBlock: 0,
    paddingInline: space.l,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "nowrap",
    gap: space.m,
    overflowX: "auto",
    overflowY: "hidden",
  },
  toolbarWrap: {
    height: "auto",
    paddingBlock: 5,
    flexWrap: "wrap",
    overflowX: "visible",
    overflowY: "visible",
  },
  toolbarLeft: {
    flex: "1 1 0",
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    overflowX: "auto",
  },
  toolbarRight: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
  },
  toolbarRightWrap: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    flexWrap: "wrap",
  },
  compactFileSelect: {
    width: "auto",
    maxWidth: 200,
    minWidth: 100,
  },
  compactStateSelect: {
    width: "auto",
    maxWidth: 180,
    minWidth: 96,
  },
  compactTrigger: {
    height: 24,
    paddingInline: space.m,
    gap: space.xs,
    fontSize: size.small,
    color: color.inkSecondary,
  },
  divider: {
    flexShrink: 0,
    width: 1,
    height: 14,
    marginInline: space.xs,
    backgroundColor: color.line,
  },
  pillStrip: {
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    padding: 2,
    borderRadius: radius.control,
    backgroundColor: color.field,
    minWidth: 0,
    maxWidth: "100%",
    overflowX: "auto",
  },
  segmentBtn: {
    height: 20,
    paddingInline: space.m,
    borderWidth: 0,
    borderRadius: radius.sm,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
    },
    color: color.inkSecondary,
    fontSize: size.small,
    whiteSpace: "nowrap",
    cursor: "default",
    userSelect: "none",
  },
  segmentBtnActive: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
    },
    color: color.accent,
    fontWeight: font.strong,
  },
  menuPopup: {
    minWidth: 224,
  },
  zoomPopup: {
    minWidth: 136,
  },
  menuBody: {
    display: "flex",
    flexDirection: "column",
    gap: 1,
    padding: space.s,
  },
  menuChoice: {
    width: "100%",
    borderWidth: 0,
    textAlign: "start",
    fontSize: size.text,
    color: color.ink,
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
    },
  },
  menuChoiceActive: {
    backgroundColor: {
      default: color.accentSoft,
      ":hover": color.accentSoft,
    },
    color: color.accent,
    fontWeight: font.strong,
  },
  customSizeRow: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    paddingInline: space.l,
    paddingTop: space.s,
    paddingBottom: space.xs,
    marginTop: space.xs,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
  },
  customSizeInput: {
    flex: "1 1 0",
    minWidth: 0,
    width: 60,
    height: 22,
    paddingInline: space.s,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.field,
    color: color.ink,
    fontFamily: font.code,
    fontSize: 11,
    textAlign: "right",
  },
  customSizeSep: {
    color: color.muted,
    fontSize: 11,
  },
  bodySplit: {
    flex: "1 1 0",
    minHeight: 160,
    display: "flex",
    flexDirection: "row",
    minWidth: 0,
    overflow: "hidden",
  },
  stageColumn: {
    flex: "1 1 0",
    minWidth: 0,
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
  },
  inspectorSplitPane: {
    flex: "0 0 42%",
    minWidth: 280,
    maxWidth: 560,
    minHeight: 0,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: "solid",
    borderInlineStartColor: color.line,
    overflow: "hidden",
  },
  stageOuter: {
    flex: "1 1 0",
    minHeight: 160,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: space.l,
    overflow: "auto",
    backgroundColor: color.canvas,
  },
  viewportBox: {
    position: "relative",
    flexShrink: 0,
    backgroundColor: color.frame,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    borderRadius: radius.sm,
    overflow: "hidden",
    boxShadow: color.shadow,
  },
  stageScaled: {
    position: "relative",
    transformOrigin: "top left",
  },
  pixiHost: {
    position: "absolute",
    inset: 0,
    overflow: "hidden",
  },
  pickOverlay: {
    position: "absolute",
    inset: 0,
    zIndex: 950,
    cursor: "crosshair",
    backgroundColor: "transparent",
  },
  safeAreaOverlay: {
    position: "absolute",
    pointerEvents: "none",
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: color.info,
    backgroundColor: "transparent",
    boxSizing: "border-box",
    zIndex: 1000,
  },
  selectionHighlight: {
    position: "absolute",
    pointerEvents: "none",
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: color.accent,
    boxSizing: "border-box",
    zIndex: 999,
  },
  hoverHighlight: {
    position: "absolute",
    pointerEvents: "none",
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: color.info,
    boxSizing: "border-box",
    zIndex: 998,
  },
  guidanceCard: {
    maxWidth: 580,
    width: "100%",
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.xl,
    borderRadius: radius.panel,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    backgroundColor: color.panel,
    color: color.ink,
    boxShadow: color.shadow,
  },
  guidanceTitle: {
    fontWeight: font.strong,
    fontSize: 14,
    color: color.ink,
  },
  guidanceDetail: {
    color: color.muted,
    fontSize: size.small,
    lineHeight: 1.45,
  },
  guidanceSnippet: {
    padding: space.m,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
    backgroundColor: color.field,
    color: color.ink,
    fontFamily: font.code,
    fontSize: size.small,
    whiteSpace: "pre-wrap",
    userSelect: "text",
    margin: 0,
  },
  guidanceActions: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    flexWrap: "wrap",
  },
  diagnosticsBox: {
    flexShrink: 0,
    margin: space.m,
    padding: space.m,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.error,
    backgroundColor: color.errorSoft,
    color: color.error,
    fontFamily: font.code,
    fontSize: 11,
    whiteSpace: "pre-wrap",
    userSelect: "text",
    maxHeight: "32%",
    overflow: "auto",
  },
  metaRow: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.l,
    minHeight: 24,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    backgroundColor: color.panel,
    color: color.muted,
    fontSize: 11,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
    overflow: "hidden",
  },
  metaFile: {
    minWidth: 0,
    flex: "0 1 auto",
    overflow: "hidden",
    textOverflow: "ellipsis",
    color: color.inkSecondary,
  },
  metaEnd: {
    marginInlineStart: "auto",
    flexShrink: 0,
  },
});

export interface UiPreviewSessionCreateOptions {
  readonly container?: HTMLElement | null;
  readonly customSize?: UiPreviewViewportSize;
}

export interface UiPreviewPanelProps {
  readonly editor: EditorService;
  readonly createSession?: (
    presetId: UiPreviewPresetId,
    safeAreaEnabled: boolean,
    options?: UiPreviewSessionCreateOptions,
  ) => Promise<TsxUiPreviewSession>;
  readonly importModule?: (moduleUrl: string) => Promise<unknown>;
  readonly initialFile?: string | null;
  readonly workspaceMode?: boolean;
  readonly hidden?: boolean;
}

type ZoomMode = "fit" | "50%" | "100%";

const FALLBACK_REVISION_STORE = {
  state: { revision: 0 },
  subscribe: () => () => {},
};

const FALLBACK_PICK_STORE = {
  state: { active: false, hoveredId: null as number | null, selectedId: null as number | null },
  subscribe: () => () => {},
};

const SAFE_AREA_ICON = {
  path: "M2.5 3.5h11v9h-11zM5 5.5v5h6v-5z",
} as const;

interface WorkspaceRegionsShape {
  readonly away?: { has(id: string): boolean };
  readonly floats?: Readonly<Record<string, string | undefined>>;
  readonly regions?: Readonly<
    Record<
      string,
      {
        readonly groups?: readonly {
          readonly tabs: readonly string[];
          readonly shown?: string;
        }[];
      }
    >
  >;
}

const FALLBACK_WORKSPACE_STORE = {
  state: { regions: undefined } as WorkspaceRegionsShape,
  subscribe: () => () => {},
};

interface GuidanceInfo {
  readonly file: string;
  readonly exportedComponents: readonly string[];
  readonly preferredComponent: string;
  readonly reason: "props-required" | "no-component";
}

function indexLiveNodes(root: UiNode | undefined): Map<number, UiNode> {
  const map = new Map<number, UiNode>();
  if (!root || root.disposed) return map;
  const walk = (node: UiNode) => {
    map.set(node.id, node);
    for (let i = 0; i < node.children.length; i++) walk(node.children[i]!);
  };
  walk(root);
  return map;
}

function resolveNodeRect(
  session: TsxUiPreviewSession | null,
  nodes: readonly InspectedNode[],
  id: number | null,
): InspectedNode["rect"] | null {
  if (id === null) return null;
  if (session && !session.isDisposed) {
    const live = findUiNodeById(session.ui.root, id);
    if (live) return inspect(live).rect;
  }
  return findNodeRectById(nodes, id);
}

function findNodeRectById(
  nodes: readonly InspectedNode[],
  id: number | null,
): InspectedNode["rect"] | null {
  if (id === null) return null;
  for (const node of nodes) {
    if (node.id === id) return node.rect;
    const hit = findNodeRectById(node.children, id);
    if (hit) return hit;
  }
  return null;
}

function isPreviewableTsxPath(file: string): boolean {
  const lower = file.toLowerCase();
  return lower.endsWith(".tsx") && !lower.endsWith(".test.tsx") && !lower.endsWith(".spec.tsx");
}

function buildGuidanceSnippet(guidance: GuidanceInfo): string {
  if (guidance.reason === "no-component") {
    return `import type { UiPreviewContext } from "@takten/ui";

export const preview = {
  render: (ctx: UiPreviewContext) => <MyScreen tables={ctx.tables} i18n={ctx.i18n} />,
};`;
  }
  if (guidance.preferredComponent === "default") {
    return `export const preview = { states: { Default: (ctx) => ({ /* props from ctx.tables / ctx.i18n */ }) } };`;
  }
  return `export const preview = {
  component: ${guidance.preferredComponent},
  states: {
    Default: (ctx) => ({ /* props from ctx.tables / ctx.i18n */ }),
  },
};`;
}

async function defaultImportModule(moduleUrl: string): Promise<unknown> {
  return import(/* @vite-ignore */ moduleUrl);
}

/**
 * Interactive TSX-first UI Preview workspace: real `@takten/render-pixi` WebGL2 canvas
 * (with headless DOM fallback in jsdom tests), `UiPreviewContext`, viewport presets,
 * safe-area overlay, zoom modes, Pick mode, HMR preservation, and clean guidance states.
 */
export function UiPreviewPanel({
  editor,
  createSession,
  importModule = defaultImportModule,
  initialFile,
  workspaceMode = false,
  hidden = false,
}: UiPreviewPanelProps): React.ReactNode {
  const storeTsxFile = useStore(uiPreviewTargetStore, (state) => state.tsxFile);
  const activeTsxFile = initialFile !== undefined ? initialFile : storeTsxFile;

  const [tsxFiles, setTsxFiles] = useState<readonly UiPreviewFileInfo[]>([]);
  const [presetId, setPresetId] = useState<UiPreviewPresetId>("desktop");
  const [customSize, setCustomSize] = useState<UiPreviewViewportSize>(DEFAULT_CUSTOM_PREVIEW_SIZE);
  const [safeAreaEnabled, setSafeAreaEnabled] = useState<boolean>(true);
  const [states, setStates] = useState<readonly UiPreviewStateOption[]>([]);
  const [selectedStateId, setSelectedStateId] = useState<string>("default");
  const [nodes, setNodes] = useState<readonly InspectedNode[]>([]);
  const [diagnostics, setDiagnostics] = useState<string | null>(null);
  const [guidance, setGuidance] = useState<GuidanceInfo | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState<boolean>(false);
  const [componentName, setComponentName] = useState<string | null>(null);
  const [reloadCount, setReloadCount] = useState<number>(0);
  const [splitInspector, setSplitInspector] = useState<boolean>(false);
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit");
  const [stageSize, setStageSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 960,
    height: 540,
  });
  const [activeTarget, setActiveTarget] = useState<PreviewUiTarget | null>(null);

  const stageOuterRef = useRef<HTMLDivElement>(null);
  const stageCanvasHostRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<TsxUiPreviewSession | null>(null);
  const sessionPromiseRef = useRef<Promise<TsxUiPreviewSession | null> | null>(null);
  const publishedTargetRef = useRef<PreviewUiTarget | null>(null);
  const initialFileRef = useRef(initialFile);
  initialFileRef.current = initialFile;
  const dependenciesRef = useRef<readonly string[]>([]);
  const mountedRef = useRef<boolean>(true);
  const lastLoadedFileRef = useRef<string | null>(null);
  const selectedStateRef = useRef<string>(selectedStateId);
  selectedStateRef.current = selectedStateId;
  const presetRef = useRef<UiPreviewPresetId>(presetId);
  presetRef.current = presetId;
  const customSizeRef = useRef<UiPreviewViewportSize>(customSize);
  customSizeRef.current = customSize;
  const safeAreaRef = useRef<boolean>(safeAreaEnabled);
  safeAreaRef.current = safeAreaEnabled;
  const hiddenRef = useRef<boolean>(hidden);
  hiddenRef.current = hidden;
  const loadSeqRef = useRef<number>(0);
  const statesRef = useRef<readonly UiPreviewStateOption[]>(states);
  statesRef.current = states;

  useEffect(() => {
    if (initialFile !== undefined) {
      selectTsxUiPreviewFile(initialFile);
    }
  }, [initialFile]);

  const refreshTree = useCallback(async () => {
    try {
      const service = editor.service as {
        requestJson?: (
          method: "GET" | "POST",
          path: string,
          body?: unknown,
        ) => Promise<{ ok: boolean; status: number; data: unknown; text: string }>;
        post: (path: string, body: unknown) => Promise<unknown>;
      };
      let nextFiles: UiPreviewFileInfo[] | null = null;
      if (typeof service.requestJson === "function") {
        const res = await service.requestJson("GET", "/_editor/ui/preview/files");
        if (
          res.ok &&
          res.data &&
          typeof res.data === "object" &&
          Array.isArray((res.data as { readonly files?: unknown }).files)
        ) {
          nextFiles = (res.data as { readonly files: UiPreviewFileInfo[] }).files;
        }
      }
      if (!nextFiles) {
        const response = (await service.post("/_editor/code/tree", {})) as {
          readonly entries?: readonly CodeTreeEntry[];
        };
        if (!Array.isArray(response?.entries)) return;
        nextFiles = response.entries
          .filter((e) => e.kind === "file" && isPreviewableTsxPath(e.path))
          .map((e) => ({
            path: e.path,
            hasPreview: false,
            isUiFile: e.path.toLowerCase().endsWith(".ui.tsx"),
          }))
          .sort((a, b) => a.path.localeCompare(b.path));
      }
      if (!mountedRef.current) return;
      setTsxFiles(nextFiles);
      uiPreviewFilesStore.set({ files: nextFiles });
      const current = uiPreviewTargetStore.state.tsxFile;
      const stillExists = current !== null && nextFiles.some((f) => f.path === current);
      if (
        initialFileRef.current === undefined &&
        (!current || !stillExists) &&
        nextFiles.length > 0
      ) {
        selectTsxUiPreviewFile(nextFiles[0]!.path);
      }
    } catch {
      // Non-fatal; authors can still select files explicitly.
    }
  }, [editor]);

  const ensureSession = useCallback(async (): Promise<TsxUiPreviewSession | null> => {
    if (sessionRef.current) return sessionRef.current;
    if (!createSession) return null;
    if (sessionPromiseRef.current) return sessionPromiseRef.current;

    let pending: Promise<TsxUiPreviewSession | null> | null = null;
    pending = (async (): Promise<TsxUiPreviewSession | null> => {
      const created = await createSession(presetRef.current, safeAreaRef.current, {
        container: stageCanvasHostRef.current,
        customSize: customSizeRef.current,
      });
      if (!mountedRef.current || sessionPromiseRef.current !== pending) {
        await created.dispose();
        return sessionRef.current;
      }
      created.setRenderActive(!hiddenRef.current);
      sessionRef.current = created;
      return created;
    })().finally(() => {
      if (sessionPromiseRef.current === pending) {
        sessionPromiseRef.current = null;
      }
    });

    sessionPromiseRef.current = pending;
    return pending;
  }, [createSession]);

  const publishTarget = useCallback((session: TsxUiPreviewSession | null, file: string | null) => {
    if (!session || session.isDisposed || !file) {
      const prev = publishedTargetRef.current;
      publishedTargetRef.current = null;
      setActiveTarget(null);
      if (prev && activePreviewUiStore.state.target === prev) {
        setActivePreviewUiTarget(null);
      }
      return;
    }
    const existing = publishedTargetRef.current;
    if (existing && existing.ui === session.ui && existing.file === file) {
      setActiveTarget(existing);
      if (!hiddenRef.current && activePreviewUiStore.state.target !== existing) {
        setActivePreviewUiTarget(existing);
      }
      return;
    }
    const target: PreviewUiTarget = {
      file,
      ui: session.ui,
      uiPick: session.uiPick,
      uiDebug: session.uiDebug,
      revision: session.revision,
      bumpRevision: () => session.bumpRevision(),
      isDisposed: () => session.isDisposed,
    };
    publishedTargetRef.current = target;
    setActiveTarget(target);
    if (!hiddenRef.current) {
      setActivePreviewUiTarget(target);
    }
  }, []);

  const clearPreviewState = useCallback(() => {
    sessionRef.current?.unmount();
    dependenciesRef.current = [];
    lastLoadedFileRef.current = null;
    setComponentName(null);
    setNodes([]);
    setStates([]);
    setGuidance(null);
    setDiagnostics(null);
    publishTarget(null, null);
  }, [publishTarget]);

  const loadAndMountTsx = useCallback(
    async (file: string, isHotReload: boolean) => {
      const seq = ++loadSeqRef.current;
      const isSwitchingFile = lastLoadedFileRef.current !== file;
      if (isSwitchingFile) {
        clearPreviewState();
        selectedStateRef.current = "";
      }
      try {
        const service = editor.service as {
          requestJson?: (
            method: "GET" | "POST",
            path: string,
            body?: unknown,
          ) => Promise<{ ok: boolean; status: number; data: unknown; text: string }>;
          post: (path: string, body: unknown) => Promise<unknown>;
        };

        let prepareBody: UiPreviewPrepareSuccess | UiPreviewPrepareFailure;
        if (typeof service.requestJson === "function") {
          const res = await service.requestJson("POST", "/_editor/ui/preview/prepare", { file });
          if (res.data !== null && typeof res.data === "object") {
            prepareBody = res.data as UiPreviewPrepareSuccess | UiPreviewPrepareFailure;
          } else {
            throw new Error(res.text || `Failed to prepare UI preview (HTTP ${res.status}).`);
          }
        } else {
          prepareBody = (await service.post("/_editor/ui/preview/prepare", { file })) as
            UiPreviewPrepareSuccess | UiPreviewPrepareFailure;
        }

        if (seq !== loadSeqRef.current || !mountedRef.current) return;

        if (!prepareBody.ok) {
          if (isSwitchingFile) clearPreviewState();
          const formatted = prepareBody.diagnostics
            .map((d) =>
              [d.file, d.line !== undefined ? `:${d.line}` : "", d.message ? `: ${d.message}` : ""]
                .join("")
                .trim(),
            )
            .join("\n");
          setGuidance(null);
          setDiagnostics(formatted || `Failed to compile ${file}.`);
          return;
        }

        dependenciesRef.current = prepareBody.dependencies;
        const mod = await importModule(prepareBody.moduleUrl);
        if (seq !== loadSeqRef.current || !mountedRef.current) return;

        const resolved = resolveTsxPreviewModule(mod, file);
        if (!resolved.ok) {
          if (isSwitchingFile) clearPreviewState();
          if (!resolved.hasPreviewConfig) {
            setDiagnostics(null);
            setGuidance({
              file,
              exportedComponents: resolved.exportedComponents,
              preferredComponent: resolved.exportedComponents[0] ?? "Screen",
              reason: "no-component",
            });
          } else {
            setGuidance(null);
            setDiagnostics(resolved.error);
          }
          return;
        }

        const prevStateId = selectedStateRef.current;
        const nextStateId = chooseNextPreviewStateId(
          resolved.states,
          prevStateId || null,
          resolved.defaultStateId,
        );
        const stateOption =
          resolved.states.find((s) => s.id === nextStateId) ?? resolved.states[0]!;

        const session = await ensureSession();
        if (!session || seq !== loadSeqRef.current || !mountedRef.current) return;

        session.setViewport(presetRef.current, safeAreaRef.current, customSizeRef.current);

        const previewCtx = session.createPreviewContext();
        let factory: () => ReturnType<UiPreviewStateOption["createFactory"]> extends () => infer R
          ? R
          : never;
        try {
          factory = await stateOption.prepareFactory(previewCtx);
        } catch (prepError) {
          session.releasePreviewContextPortraits(previewCtx);
          if (seq !== loadSeqRef.current || !mountedRef.current) return;
          if (isSwitchingFile) clearPreviewState();
          if (resolved.requiresProps) {
            session.unmount();
            setDiagnostics(null);
            setGuidance({
              file,
              exportedComponents: resolved.exportedComponents,
              preferredComponent: resolved.componentName,
              reason: "props-required",
            });
          } else {
            setGuidance(null);
            setDiagnostics(prepError instanceof Error ? prepError.message : String(prepError));
          }
          return;
        }

        if (seq !== loadSeqRef.current || !mountedRef.current) {
          session.releasePreviewContextPortraits(previewCtx);
          return;
        }

        const canHotSwap = isHotReload && !isSwitchingFile && stateOption.id === prevStateId;
        const mounted = session.mountFactory(factory, presetRef.current, safeAreaRef.current, {
          mode: canHotSwap ? "hot-reload" : "mount",
          context: previewCtx,
        });
        if (!mounted.ok) {
          if (isSwitchingFile) clearPreviewState();
          if (resolved.requiresProps) {
            session.unmount();
            setDiagnostics(null);
            setGuidance({
              file,
              exportedComponents: resolved.exportedComponents,
              preferredComponent: resolved.componentName,
              reason: "props-required",
            });
          } else {
            setGuidance(null);
            setNodes(session.inspectTree());
            setDiagnostics(mounted.error);
          }
          return;
        }

        lastLoadedFileRef.current = file;
        setStates(resolved.states);
        setSelectedStateId(stateOption.id);
        setComponentName(resolved.componentName);
        setDiagnostics(null);
        setGuidance(null);
        setNodes(session.inspectTree());
        publishTarget(session, file);
        if (isHotReload) {
          setReloadCount((n) => n + 1);
        }
      } catch (error) {
        if (seq !== loadSeqRef.current || !mountedRef.current) return;
        if (isSwitchingFile) clearPreviewState();
        setGuidance(null);
        setDiagnostics(error instanceof Error ? error.message : String(error));
      }
    },
    [clearPreviewState, editor, ensureSession, importModule, publishTarget],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionPromiseRef.current = null;
      const owned = publishedTargetRef.current;
      publishedTargetRef.current = null;
      if (owned && activePreviewUiStore.state.target === owned) {
        setActivePreviewUiTarget(null);
      }
      const existing = sessionRef.current;
      sessionRef.current = null;
      if (existing) void existing.dispose();
    };
  }, []);

  useEffect(() => {
    const session = sessionRef.current;
    session?.setRenderActive(!hidden);
    const owned = publishedTargetRef.current;
    if (hidden) {
      if (owned && activePreviewUiStore.state.target === owned) {
        setActivePreviewUiTarget(null);
      }
    } else if (owned && !owned.isDisposed() && activePreviewUiStore.state.target !== owned) {
      setActivePreviewUiTarget(owned);
    }
  }, [hidden]);

  useEffect(() => {
    void refreshTree();
  }, [refreshTree]);

  useEffect(() => {
    const el = stageOuterRef.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({
          width: Math.max(120, rect.width - 32),
          height: Math.max(120, rect.height - 32),
        });
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [splitInspector, hidden]);

  const activeSession = activeTarget ? sessionRef.current : null;
  const previewRevision = useStore(
    activeTarget?.revision ?? FALLBACK_REVISION_STORE,
    (s) => s.revision,
  );
  const pickState = useStore(activeTarget?.uiPick ?? FALLBACK_PICK_STORE, (s) => s);

  useEffect(() => {
    void previewRevision;
    if (activeSession && !activeSession.isDisposed) {
      setNodes(activeSession.inspectTree());
    }
  }, [activeSession, previewRevision]);

  useEffect(() => {
    if (!activeTsxFile) {
      loadSeqRef.current += 1;
      clearPreviewState();
      setDiagnostics(null);
      return;
    }
    void loadAndMountTsx(activeTsxFile, false);
  }, [activeTsxFile, clearPreviewState, loadAndMountTsx]);

  useEffect(() => {
    const stopTree = subscribeCodeTreeChanges((delta) => {
      void refreshTree();
      if (!activeTsxFile) return;
      const changed = new Set([...delta.added, ...delta.changed]);
      const affectedTsx =
        changed.has(activeTsxFile) || dependenciesRef.current.some((dep) => changed.has(dep));
      if (affectedTsx) {
        void loadAndMountTsx(activeTsxFile, true);
      }
    });
    const stopContent = subscribeCodeContentUpdated(() => {
      if (activeTsxFile) {
        void loadAndMountTsx(activeTsxFile, true);
      }
    });
    return () => {
      stopTree();
      stopContent();
    };
  }, [activeTsxFile, loadAndMountTsx, refreshTree]);

  const handlePresetChange = (nextPresetId: UiPreviewPresetId) => {
    presetRef.current = nextPresetId;
    setPresetId(nextPresetId);
    const session = sessionRef.current;
    if (!session) return;
    session.setViewport(nextPresetId, safeAreaRef.current, customSizeRef.current);
    setNodes(session.inspectTree());
  };

  const handleCustomDimensionChange = (axis: "width" | "height", rawValue: string) => {
    const parsed = Number(rawValue);
    const prev = customSizeRef.current;
    const nextSize: UiPreviewViewportSize = {
      ...prev,
      [axis]: Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : prev[axis],
    };
    customSizeRef.current = nextSize;
    setCustomSize(nextSize);
    if (presetRef.current === "custom" && Number.isFinite(parsed) && parsed >= 160) {
      const clamped: UiPreviewViewportSize = {
        width: clampPreviewDimension(nextSize.width, DEFAULT_CUSTOM_PREVIEW_SIZE.width),
        height: clampPreviewDimension(nextSize.height, DEFAULT_CUSTOM_PREVIEW_SIZE.height),
      };
      sessionRef.current?.setViewport("custom", safeAreaRef.current, clamped);
      if (sessionRef.current) setNodes(sessionRef.current.inspectTree());
    }
  };

  const commitCustomSize = () => {
    const current = customSizeRef.current;
    const clamped: UiPreviewViewportSize = {
      width: clampPreviewDimension(current.width, DEFAULT_CUSTOM_PREVIEW_SIZE.width),
      height: clampPreviewDimension(current.height, DEFAULT_CUSTOM_PREVIEW_SIZE.height),
    };
    customSizeRef.current = clamped;
    setCustomSize(clamped);
    if (presetRef.current === "custom" && sessionRef.current) {
      sessionRef.current.setViewport("custom", safeAreaRef.current, clamped);
      setNodes(sessionRef.current.inspectTree());
    }
  };

  const handleToggleSafeArea = () => {
    const next = !safeAreaRef.current;
    safeAreaRef.current = next;
    setSafeAreaEnabled(next);
    const session = sessionRef.current;
    if (!session) return;
    session.setViewport(presetRef.current, next, customSizeRef.current);
    setNodes(session.inspectTree());
  };

  const handleStateChange = useCallback(async (nextId: string) => {
    setSelectedStateId(nextId);
    const option = statesRef.current.find((s) => s.id === nextId);
    const session = sessionRef.current;
    if (!option || !session) return;
    const seq = ++loadSeqRef.current;
    const previewCtx = session.createPreviewContext();
    try {
      const factory = await option.prepareFactory(previewCtx);
      if (seq !== loadSeqRef.current || !mountedRef.current) {
        session.releasePreviewContextPortraits(previewCtx);
        return;
      }
      const result = session.mountFactory(factory, presetRef.current, safeAreaRef.current, {
        mode: "mount",
        context: previewCtx,
      });
      if (!result.ok) {
        setDiagnostics(result.error);
        setNodes(session.inspectTree());
        return;
      }
      setDiagnostics(null);
      setGuidance(null);
      setNodes(session.inspectTree());
    } catch (error) {
      session.releasePreviewContextPortraits(previewCtx);
      if (seq !== loadSeqRef.current || !mountedRef.current) return;
      setDiagnostics(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const preset = resolvePreviewViewportPreset(presetId, customSize);
  const safeArea = resolvePreviewSafeArea(preset, safeAreaEnabled);
  const fitScale = Math.max(
    0.15,
    Math.min(stageSize.width / preset.width, stageSize.height / preset.height, 1),
  );
  const scale = zoomMode === "100%" ? 1 : zoomMode === "50%" ? 0.5 : fitScale;
  const uiScale = activeSession ? activeSession.ui.viewport.peek().scale || 1 : 1;
  const findings = useMemo(() => {
    const rows: string[] = [];
    const visit = (node: InspectedNode, owner: string) => {
      const source = node.debugSource;
      const where = source
        ? `${source.file}:${source.line}:${source.column}`
        : (node.focusId ?? node.sourceId ?? owner);
      if (node.issues?.length) rows.push(`${where} · ${node.issues.join(", ")}`);
      for (const child of node.children) visit(child, where);
    };
    for (const node of nodes) visit(node, activeTsxFile ?? node.name);
    return rows;
  }, [nodes, activeTsxFile]);

  const liveNodes = useMemo(() => {
    void nodes;
    return indexLiveNodes(sessionRef.current?.ui.root);
  }, [nodes]);
  const selectedRect = resolveNodeRect(sessionRef.current, nodes, pickState.selectedId);
  const hoveredRect =
    pickState.hoveredId !== null && pickState.hoveredId !== pickState.selectedId
      ? resolveNodeRect(sessionRef.current, nodes, pickState.hoveredId)
      : null;

  const fallbackWritebacks = useMemo(
    () => (editor.extensions ? [] : [createTsxUiWritebackAdapter()]),
    [editor.extensions],
  );

  const workspaceMaybe = (editor as { readonly workspace?: unknown }).workspace as
    | { readonly state: WorkspaceRegionsShape; readonly subscribe: (fn: () => void) => () => void }
    | undefined;
  const workspaceStore =
    workspaceMaybe && typeof workspaceMaybe.subscribe === "function"
      ? workspaceMaybe
      : FALLBACK_WORKSPACE_STORE;
  const isUiFilesSidebarVisible = useStore(workspaceStore, (s) => {
    if (!s.regions) return workspaceMode;
    if (s.away?.has("uiFiles")) return true;
    if (s.floats && Object.values(s.floats).includes("uiFiles")) return true;
    return Object.values(s.regions).some(
      (region) => region.groups?.some((g) => g.shown === "uiFiles") ?? false,
    );
  });
  const showFileSelector = initialFile === undefined && !isUiFilesSidebarVisible;
  const sharesGroupWithInspector = useStore(workspaceStore, (s) => {
    if (workspaceMode || initialFile !== undefined || !s.regions) return false;
    for (const side of ["left", "right", "bottom"] as const) {
      for (const group of s.regions[side]?.groups ?? []) {
        if (group.tabs.includes("uiPreview") && group.tabs.includes("uiInspector")) {
          return true;
        }
      }
    }
    return false;
  });

  const handleStageSelect = (id: number) => {
    const session = sessionRef.current;
    if (!session) return;
    const next = {
      ...session.uiPick.state,
      selectedId: id,
      pickSeq: (session.uiPick.state.pickSeq ?? 0) + 1,
      ...(session.uiPick.state.active ? { active: false, hoveredId: null } : {}),
    };
    session.uiPick.set(next);
    syncUiDebugTargets(session.ui, session.uiDebug, next);
    setNodes(session.inspectTree());
  };

  const handleStageHover = (id: number | null) => {
    const session = sessionRef.current;
    if (!session || !session.uiPick.state.active) return;
    const next = { ...session.uiPick.state, hoveredId: id };
    session.uiPick.set(next);
    syncUiDebugTargets(session.ui, session.uiDebug, next);
  };

  const pickCoordsFromEvent = (event: ReactMouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / scale;
    const y = (event.clientY - rect.top) / scale;
    return { x, y };
  };

  const showViewport = Boolean(activeTsxFile && !guidance && !diagnostics);
  const usingPixi = Boolean(activeSession?.hasPixiRenderer);
  const guidanceSnippet = guidance ? buildGuidanceSnippet(guidance) : "";

  return (
    <div
      data-ui-preview-panel=""
      aria-hidden={hidden || undefined}
      {...stylex.props(styles.root, hidden && styles.rootHidden)}
    >
      <PanelToolbar
        label="UI Preview"
        style={[styles.toolbar, !workspaceMode && styles.toolbarWrap]}
      >
        <div {...stylex.props(styles.toolbarLeft)}>
          {showFileSelector && (
            <Select
              label="TSX UI file"
              value={activeTsxFile ?? ""}
              disabled={tsxFiles.length === 0}
              style={styles.compactFileSelect}
              items={tsxFiles.map((file) => ({
                value: file.path,
                title: file.hasPreview ? `★ ${file.path}` : file.path,
              }))}
              onChange={(file) => selectTsxUiPreviewFile(file || null)}
            />
          )}
          {states.length > 0 && states.length <= 5 ? (
            <div
              {...stylex.props(styles.pillStrip)}
              role="group"
              aria-label="Preview States"
              data-ui-preview-states=""
            >
              {states.map((s) => {
                const active = selectedStateId === s.id;
                return (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={active}
                    data-preview-state-btn={s.id}
                    data-ui-state-btn={s.id}
                    onClick={() => void handleStateChange(s.id)}
                    {...stylex.props(
                      styles.segmentBtn,
                      shared.focus,
                      active && styles.segmentBtnActive,
                    )}
                  >
                    {s.label}
                  </button>
                );
              })}
            </div>
          ) : states.length > 5 ? (
            <Select
              label="Preview state"
              value={selectedStateId}
              style={styles.compactStateSelect}
              items={states.map((s) => ({ value: s.id, title: s.label }))}
              onChange={(next) => void handleStateChange(next)}
            />
          ) : null}
        </div>

        <div {...stylex.props(styles.toolbarRight, !workspaceMode && styles.toolbarRightWrap)}>
          <Popover
            label="Viewport Resolution"
            align="end"
            style={styles.menuPopup}
            onOpenChange={(open) => {
              if (!open && presetRef.current === "custom") {
                commitCustomSize();
              }
            }}
            trigger={
              <Button look="quiet" style={styles.compactTrigger} data-preview-preset-menu="">
                <span {...stylex.props(shared.number)}>{preset.shortLabel}</span>
                <Icon name="down" size={12} />
              </Button>
            }
          >
            {(close) => (
              <div {...stylex.props(styles.menuBody)}>
                <div role="menu" aria-label="Viewport Presets">
                  {(["desktop", "fullhd", "portrait", "narrow", "rotated", "custom"] as const).map(
                    (id) => {
                      const item = UI_PREVIEW_PRESETS[id];
                      const active = presetId === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          data-preview-preset-btn={id}
                          onClick={() => {
                            handlePresetChange(id);
                            if (id !== "custom") close();
                          }}
                          {...stylex.props(
                            shared.item,
                            shared.focus,
                            styles.menuChoice,
                            active && styles.menuChoiceActive,
                          )}
                        >
                          <span {...stylex.props(shared.grow)}>{item.label}</span>
                          {active && <Icon name="check" size={14} />}
                        </button>
                      );
                    },
                  )}
                </div>
                {presetId === "custom" && (
                  <div {...stylex.props(styles.customSizeRow)}>
                    <input
                      aria-label="Custom width"
                      type="number"
                      min={160}
                      max={4096}
                      value={customSize.width}
                      data-preview-custom-width=""
                      onChange={(e) => handleCustomDimensionChange("width", e.target.value)}
                      onBlur={commitCustomSize}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          commitCustomSize();
                          close();
                        }
                      }}
                      {...stylex.props(styles.customSizeInput)}
                    />
                    <span {...stylex.props(styles.customSizeSep)}>×</span>
                    <input
                      aria-label="Custom height"
                      type="number"
                      min={160}
                      max={4096}
                      value={customSize.height}
                      data-preview-custom-height=""
                      onChange={(e) => handleCustomDimensionChange("height", e.target.value)}
                      onBlur={commitCustomSize}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          commitCustomSize();
                          close();
                        }
                      }}
                      {...stylex.props(styles.customSizeInput)}
                    />
                  </div>
                )}
                {activeSession && (
                  <Select
                    label="Text scale"
                    value={String(activeSession.ui.zoom.peek())}
                    items={[1, 1.25, 1.5].map((value) => ({
                      value: String(value),
                      title: `Text · ${value * 100}%`,
                    }))}
                    onChange={(value) => activeSession.setTextScale(Number(value))}
                  />
                )}
                {activeSession?.i18n && (
                  <Select
                    label="Preview language"
                    value={activeSession.i18n.locale}
                    items={activeSession.locales.map((value) => ({
                      value,
                      title: value === "en-XA" ? "Long labels (en-XA)" : value,
                    }))}
                    onChange={async (value) => {
                      try {
                        await activeSession.i18n?.setLocale(value);
                        if (activeSession === sessionRef.current && activeTsxFile)
                          await loadAndMountTsx(activeTsxFile, true);
                      } catch (error) {
                        if (activeSession === sessionRef.current) setDiagnostics(String(error));
                      }
                    }}
                  />
                )}
              </div>
            )}
          </Popover>

          <IconButton
            icon={SAFE_AREA_ICON}
            label="Safe Area"
            tooltip={safeAreaEnabled ? "Safe Area: On" : "Safe Area: Off"}
            pressed={safeAreaEnabled}
            data-preview-safe-area-btn=""
            onClick={handleToggleSafeArea}
          />

          <Popover
            label="Preview Zoom"
            align="end"
            style={styles.zoomPopup}
            trigger={
              <Button look="quiet" style={styles.compactTrigger} data-preview-zoom-menu="">
                <span {...stylex.props(shared.number)}>
                  {zoomMode === "fit" ? `Fit (${Math.round(fitScale * 100)}%)` : zoomMode}
                </span>
                <Icon name="down" size={12} />
              </Button>
            }
          >
            {(close) => (
              <div role="menu" aria-label="Preview Zoom" {...stylex.props(styles.menuBody)}>
                {(
                  [
                    {
                      id: "fit" as const,
                      label: `Fit (${Math.round(fitScale * 100)}%)`,
                      attr: "data-preview-zoom-btn",
                    },
                    { id: "50%" as const, label: "50%", attr: "data-preview-zoom-50-btn" },
                    { id: "100%" as const, label: "100%", attr: "data-preview-zoom-100-btn" },
                  ] as const
                ).map((item) => {
                  const active = zoomMode === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      {...{ [item.attr]: "" }}
                      onClick={() => {
                        setZoomMode(item.id);
                        close();
                      }}
                      {...stylex.props(
                        shared.item,
                        shared.focus,
                        styles.menuChoice,
                        active && styles.menuChoiceActive,
                      )}
                    >
                      <span {...stylex.props(shared.grow)}>{item.label}</span>
                      {active && <Icon name="check" size={14} />}
                    </button>
                  );
                })}
              </div>
            )}
          </Popover>

          {activeTarget && (
            <>
              <span
                role="separator"
                aria-orientation="vertical"
                {...stylex.props(styles.divider)}
              />
              <Button
                look="quiet"
                icon="select"
                pressed={pickState.active}
                style={styles.compactTrigger}
                data-preview-pick-btn=""
                onClick={() => {
                  const session = sessionRef.current;
                  if (!session) return;
                  const next = {
                    ...session.uiPick.state,
                    active: !session.uiPick.state.active,
                    hoveredId: null,
                  };
                  session.uiPick.set(next);
                  syncUiDebugTargets(session.ui, session.uiDebug, next);
                }}
              >
                Pick
              </Button>
              {!workspaceMode && (
                <>
                  <Button
                    look="quiet"
                    pressed={splitInspector}
                    style={styles.compactTrigger}
                    data-preview-split-btn=""
                    onClick={() => setSplitInspector((v) => !v)}
                  >
                    Inspector
                  </Button>
                  {!sharesGroupWithInspector && (
                    <Button
                      look="quiet"
                      style={styles.compactTrigger}
                      data-preview-inspect-btn=""
                      onClick={() => editor.showPanel?.("uiInspector")}
                    >
                      Inspect in UI Inspector
                    </Button>
                  )}
                </>
              )}
            </>
          )}

          {activeTsxFile && (
            <>
              {!activeTarget && (
                <span
                  role="separator"
                  aria-orientation="vertical"
                  {...stylex.props(styles.divider)}
                />
              )}
              <IconButton
                icon="code"
                label="Open in Code"
                data-preview-open-code-btn=""
                onClick={() =>
                  openCodeLocation(editor, { file: activeTsxFile, line: 1, column: 1 })
                }
              />
              <IconButton
                icon="rotate"
                label="Reload Preview"
                data-preview-reload-btn=""
                onClick={() => void loadAndMountTsx(activeTsxFile, true)}
              />
            </>
          )}
        </div>
      </PanelToolbar>

      <div {...stylex.props(styles.bodySplit)}>
        <div {...stylex.props(styles.stageColumn)}>
          {diagnostics && (
            <div data-preview-diagnostics="" {...stylex.props(styles.diagnosticsBox)}>
              {diagnostics}
            </div>
          )}

          <PluginErrorBoundary
            label="UI Preview Stage"
            resetKey={`${activeTsxFile ?? ""}:${selectedStateId}:${reloadCount}`}
          >
            <div ref={stageOuterRef} {...stylex.props(styles.stageOuter)}>
              {!activeTsxFile ? (
                <Empty
                  icon="scene"
                  hint="Select a .tsx screen from the UI Screens list to preview with real PixiJS rendering."
                >
                  No TSX UI file selected
                </Empty>
              ) : guidance ? (
                <div data-preview-guidance="" {...stylex.props(styles.guidanceCard)}>
                  <div {...stylex.props(styles.guidanceTitle)}>
                    {guidance.reason === "props-required"
                      ? `${guidance.preferredComponent} requires props to preview`
                      : "No previewable component found"}
                  </div>
                  {guidance.exportedComponents.length > 0 && (
                    <div {...stylex.props(styles.guidanceDetail)}>
                      Exported components: {guidance.exportedComponents.join(", ")}
                    </div>
                  )}
                  <div {...stylex.props(styles.guidanceDetail)}>
                    Add a preview export in this file to provide sample props or live{" "}
                    <code>ctx</code> bindings (<code>tables</code>, <code>i18n</code>,{" "}
                    <code>assets</code>, <code>ui</code>):
                  </div>
                  <pre {...stylex.props(styles.guidanceSnippet)}>{guidanceSnippet}</pre>
                  <div {...stylex.props(styles.guidanceActions)}>
                    <Button
                      look="primary"
                      icon="code"
                      data-preview-guidance-open-btn=""
                      onClick={() =>
                        openCodeLocation(editor, { file: guidance.file, line: 1, column: 1 })
                      }
                    >
                      {`Open ${guidance.file.split("/").pop()} in Code`}
                    </Button>
                    <Button
                      look="quiet"
                      data-preview-guidance-copy-btn=""
                      onClick={() => {
                        void navigator.clipboard?.writeText(guidanceSnippet).catch(() => {});
                        setCopiedSnippet(true);
                        setTimeout(() => {
                          if (mountedRef.current) setCopiedSnippet(false);
                        }, 1500);
                      }}
                    >
                      {copiedSnippet ? "Copied" : "Copy Snippet"}
                    </Button>
                  </div>
                </div>
              ) : null}

              <div
                data-ui-preview-viewport=""
                data-preview-preset={preset.id}
                data-preview-width={preset.width}
                data-preview-height={preset.height}
                data-safe-area-enabled={String(safeAreaEnabled)}
                data-preview-renderer={usingPixi ? "pixi" : "headless"}
                onMouseLeave={() => handleStageHover(null)}
                {...stylex.props(styles.viewportBox)}
                style={{
                  display: showViewport ? undefined : "none",
                  width: Math.round(preset.width * scale),
                  height: Math.round(preset.height * scale),
                }}
              >
                <div
                  {...stylex.props(styles.stageScaled)}
                  style={{
                    width: preset.width,
                    height: preset.height,
                    transform: `scale(${scale})`,
                  }}
                >
                  <div
                    ref={stageCanvasHostRef}
                    data-ui-preview-pixi-host=""
                    {...stylex.props(styles.pixiHost)}
                    style={{
                      width: preset.width,
                      height: preset.height,
                      pointerEvents: usingPixi && !pickState.active ? "auto" : "none",
                    }}
                  />
                  {!usingPixi &&
                    nodes.map((node) =>
                      renderInspectedNode(
                        node,
                        liveNodes,
                        sessionRef.current,
                        pickState.active,
                        handleStageSelect,
                        handleStageHover,
                      ),
                    )}
                  {pickState.active && (
                    <div
                      data-preview-pick-overlay=""
                      {...stylex.props(styles.pickOverlay)}
                      onMouseMove={(event) => {
                        const session = sessionRef.current;
                        if (!session) return;
                        const { x, y } = pickCoordsFromEvent(event);
                        const hit = pickUiNodeAt(session.ui, x, y);
                        handleStageHover(hit?.id ?? null);
                      }}
                      onMouseLeave={() => handleStageHover(null)}
                      onMouseDown={(event) => {
                        if (event.button !== 0) return;
                        event.preventDefault();
                        event.stopPropagation();
                        const session = sessionRef.current;
                        if (!session) return;
                        const { x, y } = pickCoordsFromEvent(event);
                        const hit = pickUiNodeAt(session.ui, x, y);
                        if (hit) {
                          handleStageSelect(hit.id);
                          if (!splitInspector && !workspaceMode) {
                            editor.showPanel?.("uiInspector");
                          }
                        } else {
                          const next = { ...session.uiPick.state, active: false, hoveredId: null };
                          session.uiPick.set(next);
                          syncUiDebugTargets(session.ui, session.uiDebug, next);
                        }
                      }}
                    />
                  )}
                  {hoveredRect && (
                    <div
                      data-preview-hover-highlight=""
                      {...stylex.props(styles.hoverHighlight)}
                      style={{
                        left: hoveredRect.x * uiScale,
                        top: hoveredRect.y * uiScale,
                        width: hoveredRect.width * uiScale,
                        height: hoveredRect.height * uiScale,
                      }}
                    />
                  )}
                  {selectedRect && (
                    <div
                      data-preview-selection-highlight=""
                      {...stylex.props(styles.selectionHighlight)}
                      style={{
                        left: selectedRect.x * uiScale,
                        top: selectedRect.y * uiScale,
                        width: selectedRect.width * uiScale,
                        height: selectedRect.height * uiScale,
                      }}
                    />
                  )}
                  {safeAreaEnabled && preset.capsule && (
                    <div
                      data-preview-capsule=""
                      {...stylex.props(styles.safeAreaOverlay)}
                      style={{
                        left: preset.capsule.x,
                        top: preset.capsule.y,
                        width: preset.capsule.width,
                        height: preset.capsule.height,
                        borderRadius: 999,
                      }}
                    />
                  )}
                  {safeAreaEnabled && (
                    <div
                      data-safe-area-overlay=""
                      {...stylex.props(styles.safeAreaOverlay)}
                      style={{
                        top: safeArea.top,
                        right: safeArea.right,
                        bottom: safeArea.bottom,
                        left: safeArea.left,
                      }}
                    />
                  )}
                </div>
              </div>
            </div>
          </PluginErrorBoundary>
        </div>

        {splitInspector && activeTarget && (
          <div data-preview-split-inspector="" {...stylex.props(styles.inspectorSplitPane)}>
            <EditorProvider value={editor}>
              <ActiveUiInspector
                source={{ kind: "preview", preview: activeTarget, ui: activeTarget.ui }}
                writebackAdapters={fallbackWritebacks}
              />
            </EditorProvider>
          </div>
        )}
      </div>

      <div {...stylex.props(styles.metaRow)} data-preview-meta-row="">
        <span>{componentName ?? "UI"}</span>
        <span>{`${preset.width}×${preset.height}`}</span>
        <span>{safeAreaEnabled ? "Safe Area On" : "Safe Area Off"}</span>
        <span>{usingPixi ? "PixiJS WebGL2" : "Headless"}</span>
        {findings.length > 0 && (
          <Popover
            label="Layout and font diagnostics"
            align="end"
            trigger={<Button look="quiet">{findings.length} findings</Button>}
          >
            {() => (
              <div {...stylex.props(styles.menuBody)}>
                {findings.map((row, index) => (
                  <div key={index}>{row}</div>
                ))}
              </div>
            )}
          </Popover>
        )}
        {activeTsxFile && <span {...stylex.props(styles.metaFile)}>{activeTsxFile}</span>}
        <span data-preview-reload-count={reloadCount} {...stylex.props(styles.metaEnd)}>
          {`Reloads: ${reloadCount}`}
        </span>
      </div>
    </div>
  );
}
