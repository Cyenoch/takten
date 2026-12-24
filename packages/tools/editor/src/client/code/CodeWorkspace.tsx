import { isObject, visualComponentsOf } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import type * as MonacoApi from "monaco-editor";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  Button,
  ContextMenu,
  Dialog,
  Empty,
  FileIcon,
  FormError,
  Icon,
  IconButton,
  isComposing,
  MenuItems,
  MenuSeparator,
  shared,
  type MenuEntry,
  type Scheme,
} from "../../ui";
import { previewMediaMime, rawCodeMediaUrl } from "../../codeMedia";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import type { DarkFlavor } from "../../ui/theme";
import { AudioWaveformPreview } from "../../plugins/assets/audioPreview";
import { FontSpecimenPreview } from "../../plugins/assets/fontPreview";
import { openClipInAnimationEditing } from "../../plugins/animation/editing";
import { useEditor, useExtensions } from "../hooks";
import { t } from "../messages";
import { useOptionalNavigation } from "../navigation/context";
import { elementOf, shortcutLabel } from "../shortcuts";
import { useStore } from "../store";
import { useCodeBridge } from "./context";
import {
  CODE_MODEL_SCHEME,
  fileFromModelUri,
  modelUriForFile,
  type CodeLspBridge,
} from "./lspBridge";
import {
  configureContentJsonSchemas,
  loadMonaco,
  syncMonacoTheme,
  type LoadedMonaco,
} from "./monacoLoader";
import type { CodeTab } from "./store";
import {
  planCloseOtherTabs,
  planCloseSavedTabs,
  planCloseTabsToRight,
  TabCloseWorkflow,
  type ClosePlan,
  type TabWorkflowReadResult,
} from "./tabCloseWorkflow";

export { planCloseOtherTabs, planCloseSavedTabs, planCloseTabsToRight, type ClosePlan };

const closeTabHandlers = new WeakMap<CodeLspBridge, (file: string) => boolean>();

/**
 * Routes a close-tab request for `file` through the mounted `CodeWorkspace` (showing its
 * unsaved-changes confirmation dialog when dirty) and fails safe on dirty tabs if unmounted.
 */
export function requestCloseCodeTabOrPrompt(bridge: CodeLspBridge, file: string): boolean {
  const mountedHandler = closeTabHandlers.get(bridge);
  if (mountedHandler) {
    return mountedHandler(file);
  }
  const tab = bridge.store.tabOf(file);
  if (!tab) return false;
  if (tab.dirty) return true;
  void bridge.closeTab(file);
  return true;
}

/** Builds the right-click context menu entries for a code workspace tab. */
export function buildCodeTabMenuItems({
  tab,
  index,
  tabs,
  onClose,
  onCloseOthers,
  onCloseRight,
  onCloseSaved,
  onRevertFile,
  onRevealInFiles,
}: {
  readonly tab: CodeTab;
  readonly index: number;
  readonly tabs: readonly CodeTab[];
  onClose(tab: CodeTab): void;
  onCloseOthers(file: string): void;
  onCloseRight(file: string): void;
  onCloseSaved(): void;
  onRevertFile(file: string): void;
  onRevealInFiles(file: string): void;
}): {
  readonly closeActions: readonly MenuEntry[];
  readonly fileActions: readonly MenuEntry[];
} {
  const hasSavedTabs = tabs.some((candidate) => !candidate.dirty);
  const canRevert =
    tab.dirty &&
    !tab.binary &&
    tab.migration.status !== "pending_migration" &&
    (!tab.readOnly || tab.conflict !== undefined);

  const closeActions: readonly MenuEntry[] = [
    {
      id: "tab.close",
      title: "Close",
      icon: "close",
      run: () => onClose(tab),
    },
    {
      id: "tab.closeOthers",
      title: "Close Others",
      disabled: tabs.length <= 1,
      run: () => onCloseOthers(tab.file),
    },
    {
      id: "tab.closeRight",
      title: "Close to the Right",
      disabled: index < 0 || index >= tabs.length - 1,
      run: () => onCloseRight(tab.file),
    },
    {
      id: "tab.closeSaved",
      title: "Close Saved",
      disabled: !hasSavedTabs,
      run: () => onCloseSaved(),
    },
  ];
  const fileActions: readonly MenuEntry[] = [
    {
      id: "tab.revertFile",
      title: "Revert File",
      icon: "reset",
      disabled: !canRevert,
      run: () => onRevertFile(tab.file),
    },
    {
      id: "tab.revealInFiles",
      title: "Reveal in Files",
      icon: "search",
      run: () => onRevealInFiles(tab.file),
    },
  ];
  return { closeActions, fileActions };
}

const REVEAL_FLASH_MS = 1200;

const revealFlash = stylex.keyframes({
  "0%": {
    backgroundColor: `color-mix(in srgb, ${color.accent} 24%, transparent)`,
  },
  "100%": {
    backgroundColor: "transparent",
  },
});

const styles = stylex.create({
  root: {
    position: "absolute",
    inset: 0,
    display: "flex",
    flexDirection: "column",
    backgroundColor: color.panel,
    color: color.ink,
    overflow: "hidden",
  },
  hidden: {
    display: "none",
  },
  tabBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "stretch",
    height: size.tab,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    overflowX: "auto",
    overflowY: "hidden",
    backgroundColor: color.frame,
  },
  tab: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    paddingInline: space.l,
    minWidth: 0,
    maxWidth: 220,
    borderRightWidth: 1,
    borderRightStyle: "solid",
    borderRightColor: color.line,
    backgroundColor: "transparent",
    color: color.muted,
    cursor: "pointer",
    userSelect: "none",
    fontSize: size.small,
    whiteSpace: "nowrap",
    ":hover": {
      backgroundColor: color.hover,
      color: color.ink,
    },
  },
  tabActive: {
    backgroundColor: color.panel,
    color: color.ink,
    fontWeight: font.strong,
  },
  dirtyDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  badge: {
    flexShrink: 0,
    paddingInline: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.field,
    color: color.muted,
    fontSize: "10px",
  },
  closeBtn: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 16,
    height: 16,
    borderRadius: radius.control,
    color: color.muted,
    ":hover": {
      backgroundColor: color.pressed,
      color: color.ink,
    },
  },
  breadcrumb: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.l,
    paddingInline: space.l,
    height: size.row,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    fontSize: size.small,
    color: color.muted,
  },
  crumbPath: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minWidth: 0,
    overflow: "hidden",
  },
  crumbActions: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    flexShrink: 0,
  },
  banner: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.l,
    paddingInline: space.l,
    paddingBlock: space.s,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.raised,
    fontSize: size.small,
  },
  bannerWarn: {
    color: color.warning,
  },
  bannerText: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
  },
  bannerActions: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    flexShrink: 0,
  },
  editorHost: {
    flex: "1 1 0",
    minHeight: 0,
    position: "relative",
    width: "100%",
    height: "100%",
  },
  empty: {
    flex: "1 1 0",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.m,
    color: color.muted,
    fontSize: size.text,
  },
  dialogBody: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    padding: space.xl,
  },
  dialogMessage: {
    margin: 0,
    color: color.ink,
    fontSize: size.text,
    overflowWrap: "anywhere",
  },
  dialogActions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.s,
    paddingTop: space.xs,
  },
  revealLineFlash: {
    backgroundColor: {
      default: `color-mix(in srgb, ${color.accent} 18%, transparent)`,
      "@media (prefers-reduced-motion: reduce)": `color-mix(in srgb, ${color.accent} 14%, transparent)`,
    },
    animationName: {
      default: revealFlash,
      "@media (prefers-reduced-motion: reduce)": "none",
    },
    animationDuration: {
      default: `${REVEAL_FLASH_MS}ms`,
      "@media (prefers-reduced-motion: reduce)": "0ms",
    },
    animationTimingFunction: "ease-out",
    animationFillMode: "forwards",
  },
  binaryViewer: {
    flex: "1 1 0",
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    backgroundColor: color.panel,
    overflow: "hidden",
  },
  binaryToolbar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.m,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.rail,
    fontSize: size.small,
    color: color.muted,
  },
  binaryControls: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
  },
  binaryStage: {
    flex: "1 1 0",
    minHeight: 0,
    overflow: "auto",
    display: "grid",
    placeItems: "center",
    padding: space.xl,
  },
  binaryImage: {
    display: "block",
    maxWidth: "none",
    imageRendering: "pixelated",
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.line,
  },
  binaryImageFit: {
    maxWidth: "100%",
    maxHeight: "100%",
    objectFit: "contain",
  },
  binaryCardWrap: {
    width: "min(560px, 100%)",
    display: "flex",
    flexDirection: "column",
    gap: space.m,
  },
  binaryCardTitle: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    color: color.ink,
    fontWeight: font.strong,
    fontSize: size.text,
  },
});

const IMAGE_BINARY_RE = /\.(?:png|jpe?g|webp|avif|gif|svg)$/i;
const AUDIO_BINARY_RE = /\.(?:mp3|ogg|wav|m4a|aac)$/i;
const FONT_BINARY_RE = /\.(?:woff2?|ttf|otf)$/i;
const IMAGE_ZOOM_STEPS = [25, 50, 100, 150, 200, 300, 400] as const;

function BinaryFileViewer({
  file,
  assetUrl,
}: {
  readonly file: string;
  readonly assetUrl: string | null;
}) {
  const [zoom, setZoom] = useState<(typeof IMAGE_ZOOM_STEPS)[number] | "fit">("fit");
  const [dims, setDims] = useState<{ readonly width: number; readonly height: number } | null>(
    null,
  );
  const name = basenameOf(file);

  useEffect(() => {
    setZoom("fit");
    setDims(null);
  }, [file]);

  if (assetUrl !== null && IMAGE_BINARY_RE.test(file)) {
    const zoomIndex = zoom === "fit" ? 2 : IMAGE_ZOOM_STEPS.indexOf(zoom);
    const stepZoom = (delta: -1 | 1) => {
      const current = zoom === "fit" ? 100 : zoom;
      const idx = IMAGE_ZOOM_STEPS.findIndex((z) => z >= current);
      const baseIdx = idx < 0 ? IMAGE_ZOOM_STEPS.length - 1 : idx;
      const nextIdx = Math.max(0, Math.min(IMAGE_ZOOM_STEPS.length - 1, baseIdx + delta));
      setZoom(IMAGE_ZOOM_STEPS[nextIdx]!);
    };
    return (
      <div data-binary-viewer="image" {...stylex.props(styles.binaryViewer)}>
        <div {...stylex.props(styles.binaryToolbar)}>
          <span>{dims ? `${dims.width} × ${dims.height} px` : "Loading image…"}</span>
          <div {...stylex.props(styles.binaryControls)}>
            <Button
              look="quiet"
              disabled={zoom !== "fit" && zoomIndex === 0}
              onClick={() => stepZoom(-1)}
            >
              −
            </Button>
            <Button look="quiet" pressed={zoom === 100} onClick={() => setZoom(100)}>
              {zoom === "fit" ? "100%" : `${zoom}%`}
            </Button>
            <Button
              look="quiet"
              disabled={zoom !== "fit" && zoomIndex === IMAGE_ZOOM_STEPS.length - 1}
              onClick={() => stepZoom(1)}
            >
              +
            </Button>
            <Button look="quiet" pressed={zoom === "fit"} onClick={() => setZoom("fit")}>
              Fit
            </Button>
          </div>
        </div>
        <div {...stylex.props(styles.binaryStage)}>
          <img
            alt={name}
            src={assetUrl}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            style={
              zoom === "fit" || !dims
                ? undefined
                : {
                    width: `${Math.round((dims.width * zoom) / 100)}px`,
                    height: `${Math.round((dims.height * zoom) / 100)}px`,
                  }
            }
            {...stylex.props(
              styles.binaryImage,
              shared.checker,
              zoom === "fit" && styles.binaryImageFit,
            )}
          />
        </div>
      </div>
    );
  }

  if (assetUrl !== null && AUDIO_BINARY_RE.test(file)) {
    return (
      <div data-binary-viewer="audio" {...stylex.props(styles.binaryStage)}>
        <div {...stylex.props(styles.binaryCardWrap)}>
          <div {...stylex.props(styles.binaryCardTitle)}>
            <FileIcon path={file} size={18} />
            <span {...stylex.props(shared.ellipsis)}>{name}</span>
          </div>
          <AudioWaveformPreview url={assetUrl} />
        </div>
      </div>
    );
  }

  if (assetUrl !== null && FONT_BINARY_RE.test(file)) {
    return (
      <div data-binary-viewer="font" {...stylex.props(styles.binaryStage)}>
        <div {...stylex.props(styles.binaryCardWrap)}>
          <div {...stylex.props(styles.binaryCardTitle)}>
            <FileIcon path={file} size={18} />
            <span {...stylex.props(shared.ellipsis)}>{name}</span>
          </div>
          <FontSpecimenPreview url={assetUrl} name={name} />
        </div>
      </div>
    );
  }

  return (
    <div data-binary-viewer="unsupported" {...stylex.props(styles.empty)}>
      <FileIcon path={file} size={24} />
      <span>Text editing is unavailable for binary files</span>
    </div>
  );
}

function createModelPreservingLeadingFeff(
  monaco: LoadedMonaco,
  text: string,
  languageId: string,
  uri: MonacoApi.Uri,
): MonacoApi.editor.ITextModel {
  if (text.charCodeAt(0) === 0xfeff) {
    const model = monaco.editor.createModel("", languageId, uri);
    model.applyEdits([{ range: model.getFullModelRange(), text }]);
    return model;
  }
  return monaco.editor.createModel(text, languageId, uri);
}

function replaceModelTextPreservingUndo(
  model: MonacoApi.editor.ITextModel,
  nextText: string,
): void {
  if (model.getValue() === nextText) return;
  (model as { pushStackElement?: () => void }).pushStackElement?.();
  model.pushEditOperations([], [{ range: model.getFullModelRange(), text: nextText }], () => null);
  (model as { pushStackElement?: () => void }).pushStackElement?.();
}

function setModelValuePreservingLeadingFeff(
  model: MonacoApi.editor.ITextModel,
  text: string,
): void {
  if (text.charCodeAt(0) === 0xfeff) {
    model.setValue("");
    model.applyEdits([{ range: model.getFullModelRange(), text }]);
    return;
  }
  model.setValue(text);
}

function basenameOf(file: string): string {
  const idx = file.lastIndexOf("/");
  return idx >= 0 ? file.slice(idx + 1) : file;
}

/**
 * Clean managed documents (such as `.scene`, `.prefab`, `.csv`, `.messages`) are owned by the
 * visual editor outside Code mode, so their Monaco models must be disposed when `CodeWorkspace`
 * is hidden while dirty drafts and unmanaged code models remain mounted to preserve undo/LSP state.
 */
function shouldRetainTabModel(tab: CodeTab, hidden: boolean): boolean {
  if (tab.binary) return false;
  if (!hidden) return true;
  return !tab.managed || tab.dirty;
}

interface TabViewRecord {
  viewState?: MonacoApi.editor.ICodeEditorViewState;
  lastAppliedRevealSeq?: number;
  lastAppliedFocusSeq?: number;
}

interface ActiveRevealFlash {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly clear: () => void;
}

export function CodeWorkspace({
  scheme,
  darkFlavor = "mocha",
  hidden = false,
}: {
  readonly scheme: Scheme;
  readonly darkFlavor?: DarkFlavor;
  readonly hidden?: boolean;
}) {
  const editor = useEditor();
  const bridge = useCodeBridge();
  const nav = useOptionalNavigation();
  const { mode, tabs, activeFile, activeDiff, wsStatus } = useStore(bridge.store, (s) => s);
  const quickOpen = useExtensions((s) => s.actions.find(({ id }) => id === "code.quickOpen"));
  const activeTab: CodeTab | null =
    activeFile === null ? null : (tabs.find((t) => t.file === activeFile) ?? null);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const diffHostRef = useRef<HTMLDivElement | null>(null);
  const monacoRef = useRef<LoadedMonaco | null>(null);
  const editorRef = useRef<MonacoApi.editor.IStandaloneCodeEditor | null>(null);
  const diffEditorRef = useRef<MonacoApi.editor.IStandaloneDiffEditor | null>(null);
  const diffModelsRef = useRef<{
    readonly original: MonacoApi.editor.ITextModel;
    readonly modified: MonacoApi.editor.ITextModel;
  } | null>(null);
  const suppressingRef = useRef(false);
  const modelDisposablesRef = useRef<Map<string, MonacoApi.IDisposable>>(new Map());
  const tabViewRecordsRef = useRef<Map<string, TabViewRecord>>(new Map());
  const boundTabFileRef = useRef<string | null>(null);
  const revealFlashRef = useRef<ActiveRevealFlash | null>(null);
  const hiddenRef = useRef(hidden);
  const prevHiddenRef = useRef(hidden);
  const savedOnHideRef = useRef(false);
  const [monacoError, setMonacoError] = useState<string | null>(null);
  const [monacoReady, setMonacoReady] = useState(false);
  const [diffSideBySide, setDiffSideBySide] = useState(true);
  const [diffHunkCount, setDiffHunkCount] = useState(0);

  const workflow = useMemo(
    () =>
      new TabCloseWorkflow({
        store: bridge.store,
        closeTab: (file, options) => bridge.closeTab(file, options),
        saveFile: (file) => bridge.saveFile(file),
        loadDiskConflict: (file) => bridge.loadDiskConflict(file, { notifyOnError: false }),
        readDiskFile: (file) =>
          editor.service.post("/_editor/code/read", { file }) as Promise<TabWorkflowReadResult>,
        applyRevertedText: (file, diskText) => {
          const monaco = monacoRef.current;
          const model = monaco ? monaco.editor.getModel(modelUriForFile(monaco, file)) : null;
          if (model && !model.isDisposed()) {
            replaceModelTextPreservingUndo(model, diskText);
            return;
          }
          bridge.applyLocalEdits(file, [{ text: diskText }], diskText);
        },
      }),
    [bridge, editor.service],
  );
  useEffect(() => () => workflow.dispose(), [workflow]);

  const workflowState = useStore(workflow, (s) => s);
  useEffect(() => {
    workflow.reconcileTabs();
  }, [workflow, tabs]);

  const confirmCloseFile =
    workflowState.phase === "prompting_dirty" || workflowState.phase === "submitting_close"
      ? workflowState.file
      : null;
  const confirmCloseTab =
    confirmCloseFile === null ? null : (tabs.find((t) => t.file === confirmCloseFile) ?? null);
  const confirmCloseSubmitting = workflowState.phase === "submitting_close";
  const confirmCloseError = workflowState.phase === "prompting_dirty" ? workflowState.error : null;

  const revertFile =
    workflowState.phase === "prompting_revert" || workflowState.phase === "submitting_revert"
      ? workflowState.file
      : null;
  const revertTab = revertFile === null ? null : (tabs.find((t) => t.file === revertFile) ?? null);
  const revertSubmitting = workflowState.phase === "submitting_revert";
  const revertError = workflowState.phase === "prompting_revert" ? workflowState.error : null;

  const clearRevealFlash = () => {
    const active = revealFlashRef.current;
    if (!active) return;
    clearTimeout(active.timer);
    revealFlashRef.current = null;
    active.clear();
  };

  const triggerRevealFlash = (instance: MonacoApi.editor.IStandaloneCodeEditor, line: number) => {
    clearRevealFlash();
    const model = typeof instance.getModel === "function" ? instance.getModel() : null;
    const lineCount =
      model && typeof (model as { getLineCount?: () => number }).getLineCount === "function"
        ? (model as { getLineCount: () => number }).getLineCount()
        : line;
    const clampedLine = Math.max(1, Math.min(line, Math.max(1, lineCount)));
    const flashClassName = stylex.props(styles.revealLineFlash).className;
    const decorations: MonacoApi.editor.IModelDeltaDecoration[] = [
      {
        range: {
          startLineNumber: clampedLine,
          startColumn: 1,
          endLineNumber: clampedLine,
          endColumn: 1,
        },
        options: {
          isWholeLine: true,
          ...(flashClassName ? { className: flashClassName } : {}),
        },
      },
    ];
    let clearDecoration: (() => void) | null = null;
    if (typeof instance.createDecorationsCollection === "function") {
      const collection = instance.createDecorationsCollection(decorations);
      clearDecoration = () => {
        if (editorRef.current === instance) {
          collection.clear();
        }
      };
    } else if (typeof instance.deltaDecorations === "function") {
      let ids = instance.deltaDecorations([], decorations);
      clearDecoration = () => {
        if (ids.length > 0 && editorRef.current === instance) {
          ids = instance.deltaDecorations(ids, []);
        }
      };
    }
    if (!clearDecoration) return;
    const timer = setTimeout(() => {
      if (revealFlashRef.current?.timer === timer) {
        clearRevealFlash();
      }
    }, REVEAL_FLASH_MS);
    revealFlashRef.current = { timer, clear: clearDecoration };
  };

  const saveActiveViewState = () => {
    const instance = editorRef.current;
    const boundFile = boundTabFileRef.current;
    if (!instance || !boundFile || hiddenRef.current) return;
    if (typeof instance.saveViewState !== "function") return;
    const model = instance.getModel();
    if (
      !model ||
      model.uri.scheme !== CODE_MODEL_SCHEME ||
      fileFromModelUri(model.uri) !== boundFile
    ) {
      return;
    }
    const viewState = instance.saveViewState();
    if (viewState) {
      const rec = tabViewRecordsRef.current.get(boundFile) ?? {};
      rec.viewState = viewState;
      tabViewRecordsRef.current.set(boundFile, rec);
    }
  };

  const requestCloseTab = (tab: CodeTab) => {
    workflow.requestCloseTab(tab.file);
  };

  const closeOtherTabs = (keepFile: string) => {
    workflow.requestCloseOthers(keepFile);
  };

  const closeTabsToRight = (anchorFile: string) => {
    workflow.requestCloseRight(anchorFile);
  };

  const closeSavedTabs = () => {
    workflow.requestCloseSaved();
  };

  const requestRevertTab = (file: string) => {
    workflow.requestRevert(file);
  };

  const revealTabInFiles = (file: string) => {
    bridge.store.requestFilesReveal(file);
    editor.showPanel("files");
  };

  useEffect(() => {
    const handler = (file: string): boolean => {
      if (!bridge.store.tabOf(file)) return false;
      workflow.requestCloseTab(file);
      return true;
    };
    closeTabHandlers.set(bridge, handler);
    return () => {
      if (closeTabHandlers.get(bridge) === handler) {
        closeTabHandlers.delete(bridge);
      }
    };
  }, [bridge, workflow]);

  // Lazily load Monaco runtime only when CodeWorkspace actually mounts.
  useEffect(() => {
    let cancelled = false;
    void loadMonaco()
      .then(async (monaco) => {
        if (cancelled) return;
        monacoRef.current = monaco;
        syncMonacoTheme(monaco, scheme, darkFlavor);
        bridge.attachMonaco(monaco);
        void configureContentJsonSchemas(monaco, editor.service);

        const host = hostRef.current;
        if (!host) return;
        const instance = monaco.editor.create(host, {
          value: "",
          language: "typescript",
          automaticLayout: true,
          minimap: { enabled: false },
          fontSize: 13,
          fontFamily: font.code,
          tabSize: 2,
          scrollBeyondLastLine: false,
          smoothScrolling: true,
          renderWhitespace: "selection",
          fixedOverflowWidgets: true,
          suggestOnTriggerCharacters: true,
          quickSuggestions: { other: "on", comments: "off", strings: "on" },
          wordBasedSuggestions: "off",
        });
        editorRef.current = instance;
        setMonacoReady(true);
      })
      .catch((error) => {
        if (!cancelled) {
          setMonacoError(error instanceof Error ? error.message : String(error));
        }
      });

    return () => {
      cancelled = true;
      clearRevealFlash();
      for (const d of modelDisposablesRef.current.values()) d.dispose();
      modelDisposablesRef.current.clear();
      if (diffModelsRef.current) {
        diffEditorRef.current?.setModel(null);
        diffModelsRef.current.original.dispose();
        diffModelsRef.current.modified.dispose();
        diffModelsRef.current = null;
      }
      diffEditorRef.current?.dispose();
      diffEditorRef.current = null;
      editorRef.current?.dispose();
      editorRef.current = null;
      bridge.disposeUnmountedModels();
    };
  }, [bridge, editor.service]);

  // Sync light/dark/system theme with Monaco whenever scheme, darkFlavor, or OS preference changes.
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return;
    syncMonacoTheme(monaco, scheme, darkFlavor);
    if (scheme !== "system" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => syncMonacoTheme(monaco, "system", darkFlavor);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [scheme, darkFlavor, monacoReady]);

  // Listen for server-initiated model text replacements (normalized save, external refresh, load disk).
  useEffect(() => {
    return bridge.onModelTextReplaced((file, nextText, options) => {
      const monaco = monacoRef.current;
      if (!monaco) return;
      const uri = modelUriForFile(monaco, file);
      const model = monaco.editor.getModel(uri);
      if (!model || model.getValue() === nextText) return;
      suppressingRef.current = true;
      try {
        if (options?.preserveUndo) {
          replaceModelTextPreservingUndo(model, nextText);
        } else {
          setModelValuePreservingLeadingFeff(model, nextText);
        }
      } finally {
        suppressingRef.current = false;
      }
    });
  }, [bridge]);

  // Capture active Monaco viewState synchronously before mode/tab/diff transitions alter visibility or model.
  useEffect(() => {
    return bridge.store.subscribe(() => {
      const state = bridge.store.state;
      const boundFile = boundTabFileRef.current;
      if (!boundFile || hiddenRef.current) return;
      if (state.mode !== "code") {
        saveActiveViewState();
        savedOnHideRef.current = true;
      } else if (state.activeDiff !== null || state.activeFile !== boundFile) {
        saveActiveViewState();
      }
    });
  }, [bridge]);

  useLayoutEffect(() => {
    const wasHidden = hiddenRef.current;
    if (!wasHidden && hidden) {
      clearRevealFlash();
      if (!savedOnHideRef.current) {
        saveActiveViewState();
      }
    }
    if (!hidden) {
      savedOnHideRef.current = false;
    }
    hiddenRef.current = hidden;
  }, [hidden]);

  // Prune unified per-tab view records consistently whenever the open tab set changes.
  useEffect(() => {
    const openFiles = new Set(tabs.map((t) => t.file));
    for (const file of tabViewRecordsRef.current.keys()) {
      if (!openFiles.has(file)) {
        tabViewRecordsRef.current.delete(file);
      }
    }
  }, [tabs]);

  // Ensure Monaco models exist for retained open tabs, stay synced with authoritative store text, and dispose unretained/orphan models.
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco || !monacoReady) return;
    const retainedTextFiles = new Set(
      tabs.filter((t) => shouldRetainTabModel(t, hidden)).map((t) => t.file),
    );

    const instance = editorRef.current;
    if (instance) {
      const boundModel = instance.getModel();
      if (
        boundModel &&
        boundModel.uri.scheme === CODE_MODEL_SCHEME &&
        !retainedTextFiles.has(fileFromModelUri(boundModel.uri))
      ) {
        instance.setModel(null);
        if (boundTabFileRef.current !== null && !retainedTextFiles.has(boundTabFileRef.current)) {
          boundTabFileRef.current = null;
        }
      }
    }

    for (const [file, disp] of modelDisposablesRef.current) {
      if (!retainedTextFiles.has(file)) {
        disp.dispose();
        modelDisposablesRef.current.delete(file);
        monaco.editor.getModel(modelUriForFile(monaco, file))?.dispose();
      }
    }
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme !== CODE_MODEL_SCHEME) continue;
      const modelFile = fileFromModelUri(model.uri);
      if (!retainedTextFiles.has(modelFile)) {
        modelDisposablesRef.current.get(modelFile)?.dispose();
        modelDisposablesRef.current.delete(modelFile);
        model.dispose();
      }
    }

    for (const tab of tabs) {
      if (!retainedTextFiles.has(tab.file)) continue;
      const file = tab.file;
      const uri = modelUriForFile(monaco, file);
      let model = monaco.editor.getModel(uri);
      if (!model) {
        model = createModelPreservingLeadingFeff(monaco, tab.text, tab.languageId, uri);
      } else if (model.getValue() !== tab.text) {
        suppressingRef.current = true;
        try {
          setModelValuePreservingLeadingFeff(model, tab.text);
        } finally {
          suppressingRef.current = false;
        }
      }
      if (!modelDisposablesRef.current.has(file)) {
        const boundModel = model;
        const disp = boundModel.onDidChangeContent((ev) => {
          if (suppressingRef.current) return;
          const changes = ev.changes.map((c) => ({
            range: {
              startLine: c.range.startLineNumber,
              startColumn: c.range.startColumn,
              endLine: c.range.endLineNumber,
              endColumn: c.range.endColumn,
            },
            text: c.text,
          }));
          bridge.applyLocalEdits(file, changes, boundModel.getValue());
        });
        modelDisposablesRef.current.set(file, disp);
      }
    }
  }, [tabs, hidden, monacoReady, bridge]);

  // Bind active tab model, readOnly option, restore saved per-tab view state, and reveal cursor target.
  useEffect(() => {
    const prevHidden = prevHiddenRef.current;
    prevHiddenRef.current = hidden;
    const monaco = monacoRef.current;
    const instance = editorRef.current;
    if (!monaco || !instance || !monacoReady) return;
    if (activeDiff !== null || !activeTab || !shouldRetainTabModel(activeTab, hidden)) {
      clearRevealFlash();
      if (boundTabFileRef.current !== null && !hidden) {
        saveActiveViewState();
      }
      boundTabFileRef.current = null;
      instance.setModel(null);
      return;
    }
    if (boundTabFileRef.current !== null && boundTabFileRef.current !== activeTab.file && !hidden) {
      saveActiveViewState();
    }
    const uri = modelUriForFile(monaco, activeTab.file);
    let model = monaco.editor.getModel(uri);
    if (!model) {
      model = createModelPreservingLeadingFeff(monaco, activeTab.text, activeTab.languageId, uri);
    } else if (model.getValue() !== activeTab.text) {
      suppressingRef.current = true;
      try {
        setModelValuePreservingLeadingFeff(model, activeTab.text);
      } finally {
        suppressingRef.current = false;
      }
    }
    const modelChanged = instance.getModel() !== model;
    if (modelChanged) {
      clearRevealFlash();
      instance.setModel(model);
    }
    boundTabFileRef.current = activeTab.file;
    instance.updateOptions({
      readOnly: activeTab.readOnly,
      wordBasedSuggestions:
        activeTab.languageId === "markdown" || activeTab.languageId === "plaintext"
          ? "currentDocument"
          : "off",
    });
    if (hidden) {
      clearRevealFlash();
      return;
    }

    instance.layout();
    const reveal = activeTab.pendingReveal;
    const focusSeq = activeTab.focusSeq;
    const record = tabViewRecordsRef.current.get(activeTab.file) ?? {};
    let shouldFocus = false;
    if (reveal && record.lastAppliedRevealSeq !== reveal.seq) {
      record.lastAppliedRevealSeq = reveal.seq;
      tabViewRecordsRef.current.set(activeTab.file, record);
      instance.revealPositionInCenter({ lineNumber: reveal.line, column: reveal.column });
      instance.setPosition({ lineNumber: reveal.line, column: reveal.column });
      triggerRevealFlash(instance, reveal.line);
    } else if (modelChanged || prevHidden) {
      const savedViewState = record.viewState;
      if (savedViewState && typeof instance.restoreViewState === "function") {
        instance.restoreViewState(savedViewState);
      }
    }
    if (focusSeq !== undefined && record.lastAppliedFocusSeq !== focusSeq) {
      record.lastAppliedFocusSeq = focusSeq;
      tabViewRecordsRef.current.set(activeTab.file, record);
      shouldFocus = true;
    }
    if (shouldFocus) {
      instance.focus();
    }
    const rafId = requestAnimationFrame(() => {
      editorRef.current?.layout();
    });
    return () => cancelAnimationFrame(rafId);
  }, [
    activeDiff,
    activeTab?.file,
    activeTab?.readOnly,
    activeTab?.binary,
    activeTab?.pendingReveal?.seq,
    activeTab?.focusSeq,
    hidden,
    monacoReady,
  ]);

  // Report explicit Monaco cursor leaps and expose live cursor position for origin anchor capture.
  useEffect(() => {
    const monaco = monacoRef.current;
    const instance = editorRef.current;
    if (!nav || !monaco || !instance || !monacoReady) return;
    const unregisterGetter = nav.registerLiveCodeCursorGetter(() => {
      if (bridge.store.state.activeDiff !== null) return null;
      const model = instance.getModel();
      const pos = instance.getPosition();
      if (!model || !pos || model.uri.scheme !== CODE_MODEL_SCHEME) return null;
      const file = fileFromModelUri(model.uri);
      return file ? { file, line: pos.lineNumber, column: pos.column } : null;
    });
    const cursorDisp = instance.onDidChangeCursorPosition((event) => {
      if (event.reason !== monaco.editor.CursorChangeReason.Explicit || event.source === "api") {
        return;
      }
      if (bridge.store.state.activeDiff !== null) return;
      const model = instance.getModel();
      if (!model || model.uri.scheme !== CODE_MODEL_SCHEME) return;
      const file = fileFromModelUri(model.uri);
      if (!file) return;
      nav.onCodeCursorPosition(file, event.position.lineNumber, event.position.column);
    });
    return () => {
      cursorDisp.dispose();
      unregisterGetter();
    };
  }, [nav, bridge, monacoReady]);

  // Single-instance read-only Monaco DiffEditor lifecycle with strict model disposal.
  useEffect(() => {
    const monaco = monacoRef.current;
    const diffHost = diffHostRef.current;
    const disposeActiveDiffModels = () => {
      if (diffModelsRef.current) {
        diffEditorRef.current?.setModel(null);
        diffModelsRef.current.original.dispose();
        diffModelsRef.current.modified.dispose();
        diffModelsRef.current = null;
      }
    };

    if (
      !monaco ||
      !monacoReady ||
      !diffHost ||
      !activeDiff ||
      activeDiff.originalBinary ||
      activeDiff.modifiedBinary ||
      activeDiff.truncated
    ) {
      disposeActiveDiffModels();
      diffEditorRef.current?.dispose();
      diffEditorRef.current = null;
      setDiffHunkCount(0);
      return;
    }

    if (!diffEditorRef.current) {
      diffEditorRef.current = monaco.editor.createDiffEditor(diffHost, {
        readOnly: true,
        originalEditable: false,
        renderSideBySide: diffSideBySide,
        automaticLayout: true,
        minimap: { enabled: false },
        fontSize: 13,
        fontFamily: font.code,
        scrollBeyondLastLine: false,
      });
    }

    disposeActiveDiffModels();
    const normalized = activeDiff.file.startsWith("/") ? activeDiff.file : `/${activeDiff.file}`;
    const origUri = monaco.Uri.from({
      scheme: "takten-git-diff",
      authority: "original",
      path: normalized,
    });
    const modUri = monaco.Uri.from({
      scheme: "takten-git-diff",
      authority: "modified",
      path: normalized,
    });
    monaco.editor.getModel(origUri)?.dispose();
    monaco.editor.getModel(modUri)?.dispose();
    const original = createModelPreservingLeadingFeff(
      monaco,
      activeDiff.originalText,
      activeDiff.languageId,
      origUri,
    );
    const modified = createModelPreservingLeadingFeff(
      monaco,
      activeDiff.modifiedText,
      activeDiff.languageId,
      modUri,
    );
    diffModelsRef.current = { original, modified };
    const diffEditor = diffEditorRef.current;
    let revealedFirst = false;
    const syncDiffHunks = () => {
      const changes = diffEditor.getLineChanges?.() ?? [];
      setDiffHunkCount(changes.length);
      if (!revealedFirst && changes.length > 0) {
        revealedFirst = true;
        diffEditor.revealFirstDiff?.();
      }
    };
    const diffDisp =
      typeof diffEditor.onDidUpdateDiff === "function"
        ? diffEditor.onDidUpdateDiff(syncDiffHunks)
        : undefined;
    diffEditor.setModel({ original, modified });
    diffEditor.layout();
    syncDiffHunks();

    return () => {
      diffDisp?.dispose();
      disposeActiveDiffModels();
    };
  }, [activeDiff, monacoReady]);

  useEffect(() => {
    diffEditorRef.current?.updateOptions({ renderSideBySide: diffSideBySide });
  }, [diffSideBySide]);

  // Escape closes an active Git Diff tab cleanly when no modal, menu, or editor find widget owns the key.
  useEffect(() => {
    if (hidden || activeDiff === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isComposing(event) ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (document.querySelector("[aria-modal=true][data-open]") !== null) return;
      const target = elementOf(event.target);
      if (target?.closest("[role=menu], [role=listbox], .find-widget.visible")) return;
      if (
        target?.closest("input, [contenteditable]") != null ||
        (target?.closest("textarea") != null && target.closest("[data-code-editor]") == null)
      ) {
        return;
      }
      event.preventDefault();
      bridge.closeGitDiff();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [hidden, activeDiff, bridge]);

  return (
    <div
      data-code-editor={hidden ? undefined : "true"}
      hidden={hidden}
      aria-hidden={hidden || undefined}
      {...stylex.props(styles.root, hidden && styles.hidden)}
    >
      <div role="tablist" aria-label="Code tabs" {...stylex.props(styles.tabBar)}>
        {tabs.map((tab, index) => {
          const isActive = activeDiff === null && tab.file === activeFile;
          const { closeActions, fileActions } = buildCodeTabMenuItems({
            tab,
            index,
            tabs,
            onClose: (target) => requestCloseTab(target),
            onCloseOthers: closeOtherTabs,
            onCloseRight: closeTabsToRight,
            onCloseSaved: closeSavedTabs,
            onRevertFile: requestRevertTab,
            onRevealInFiles: revealTabInFiles,
          });
          return (
            <ContextMenu
              key={tab.file}
              trigger={
                <div
                  role="tab"
                  aria-selected={isActive}
                  title={tab.file}
                  onClick={() => {
                    if (tab.file === activeFile && activeDiff === null) return;
                    nav?.recordCodeTabSwitch(tab.file);
                    bridge.closeGitDiff();
                    bridge.store.setActiveFile(tab.file);
                  }}
                  onMouseDown={(ev) => {
                    if (ev.button === 1) ev.preventDefault();
                  }}
                  onAuxClick={(ev) => {
                    if (ev.button === 1) {
                      ev.preventDefault();
                      ev.stopPropagation();
                      requestCloseTab(tab);
                    }
                  }}
                  {...stylex.props(styles.tab, isActive && styles.tabActive)}
                >
                  <FileIcon path={tab.file} size={13} />
                  <span {...stylex.props(shared.ellipsis)}>{basenameOf(tab.file)}</span>
                  {tab.dirty && <span aria-label="Unsaved" {...stylex.props(styles.dirtyDot)} />}
                  {tab.migration.status === "pending_migration" && (
                    <span {...stylex.props(styles.badge)}>Pending migration</span>
                  )}
                  {tab.readOnly && <span {...stylex.props(styles.badge)}>Read-only</span>}
                  <span
                    role="button"
                    aria-label={`Close ${tab.file}`}
                    title="Close"
                    onMouseDown={(ev) => {
                      if (ev.button === 1) ev.preventDefault();
                      else ev.stopPropagation();
                    }}
                    onAuxClick={(ev) => {
                      if (ev.button !== 1) ev.stopPropagation();
                    }}
                    onClick={(ev) => {
                      ev.stopPropagation();
                      requestCloseTab(tab);
                    }}
                    {...stylex.props(styles.closeBtn)}
                  >
                    <Icon name="close" size={11} />
                  </span>
                </div>
              }
            >
              <MenuItems items={closeActions} />
              <MenuSeparator />
              <MenuItems items={fileActions} />
            </ContextMenu>
          );
        })}
        {activeDiff !== null && (
          <div
            key={`__diff:${activeDiff.file}:${activeDiff.mode}`}
            role="tab"
            aria-selected={true}
            title={`${activeDiff.file} (${activeDiff.originalLabel} ↔ ${activeDiff.modifiedLabel})`}
            onMouseDown={(ev) => {
              if (ev.button === 1) ev.preventDefault();
            }}
            onAuxClick={(ev) => {
              if (ev.button === 1) {
                ev.preventDefault();
                ev.stopPropagation();
                bridge.closeGitDiff();
              }
            }}
            {...stylex.props(styles.tab, styles.tabActive)}
          >
            <Icon name="git" size={13} />
            <span
              {...stylex.props(shared.ellipsis)}
            >{`${basenameOf(activeDiff.file)} (Diff)`}</span>
            <span
              role="button"
              aria-label={`Close diff tab ${activeDiff.file}`}
              title="Close"
              onMouseDown={(ev) => {
                if (ev.button === 1) ev.preventDefault();
                else ev.stopPropagation();
              }}
              onAuxClick={(ev) => {
                if (ev.button !== 1) ev.stopPropagation();
              }}
              onClick={(ev) => {
                ev.stopPropagation();
                bridge.closeGitDiff();
              }}
              {...stylex.props(styles.closeBtn)}
            >
              <Icon name="close" size={11} />
            </span>
          </div>
        )}
      </div>

      {activeDiff ? (
        <div {...stylex.props(styles.breadcrumb)}>
          <div {...stylex.props(styles.crumbPath)}>
            <Icon name="git" size={13} />
            <FileIcon path={activeDiff.file} size={13} />
            <span {...stylex.props(shared.ellipsis)}>{activeDiff.file}</span>
            <span {...stylex.props(styles.badge)}>
              {`${activeDiff.originalLabel} ↔ ${activeDiff.modifiedLabel}`}
            </span>
            <span {...stylex.props(styles.badge)}>Read-only diff</span>
          </div>
          <div {...stylex.props(styles.crumbActions)}>
            <IconButton
              icon="back"
              label="Previous hunk"
              disabled={diffHunkCount === 0}
              onClick={() => diffEditorRef.current?.goToDiff?.("previous")}
            />
            <IconButton
              icon="forward"
              label="Next hunk"
              disabled={diffHunkCount === 0}
              onClick={() => diffEditorRef.current?.goToDiff?.("next")}
            />
            <Button look="quiet" onClick={() => setDiffSideBySide((prev) => !prev)}>
              {diffSideBySide ? "Inline" : "Side-by-side"}
            </Button>
            <Button look="quiet" onClick={() => void bridge.openFile(activeDiff.file)}>
              Open source
            </Button>
            <IconButton icon="close" label="Close diff" onClick={() => bridge.closeGitDiff()} />
          </div>
        </div>
      ) : (
        activeTab && (
          <div {...stylex.props(styles.breadcrumb)}>
            <div {...stylex.props(styles.crumbPath)}>
              <FileIcon path={activeTab.file} size={13} />
              <span {...stylex.props(shared.ellipsis)}>{activeTab.file}</span>
              {wsStatus === "offline" && <span {...stylex.props(styles.badge)}>Offline</span>}
            </div>
            <div {...stylex.props(styles.crumbActions)}>
              {activeTab.readOnlyReason === "other-tab" && (
                <Button look="quiet" onClick={() => void bridge.takeOverFile(activeTab.file)}>
                  Take over editing
                </Button>
              )}
              {activeTab.managed &&
                !activeTab.dirty &&
                activeTab.managedOwner?.mode === "source" && (
                  <Button look="quiet" onClick={() => void bridge.handoffFile(activeTab.file)}>
                    Hand off to visual editor
                  </Button>
                )}
              {!activeTab.dirty &&
                editor.canOpen(activeTab.file) &&
                activeTab.managedOwner?.mode !== "source" && (
                  <Button
                    look="quiet"
                    onClick={() => {
                      bridge.store.setMode("visual");
                      editor.open(activeTab.file);
                    }}
                  >
                    Open in visual editor
                  </Button>
                )}
              {activeTab.file.endsWith(".clip.json") && (
                <Button
                  look="quiet"
                  onClick={() => {
                    const clipPath = editor.assetPathOf(activeTab.file);
                    const docs = [...editor.connection.state.documents.entries()].sort(
                      ([a], [b]) => {
                        const aPrefab = a.endsWith(".prefab") ? 0 : 1;
                        const bPrefab = b.endsWith(".prefab") ? 0 : 1;
                        return aPrefab - bPrefab || a.localeCompare(b);
                      },
                    );
                    let found: { readonly file: string; readonly entity: string } | null = null;
                    if (clipPath !== null) {
                      for (const [docFile, doc] of docs) {
                        const entities = doc.entities;
                        if (!entities || typeof entities !== "object" || Array.isArray(entities)) {
                          continue;
                        }
                        for (const [entityId, entity] of Object.entries(entities)) {
                          if (!isObject(entity)) {
                            continue;
                          }
                          const player = (entity["AnimationPlayer"] ??
                            visualComponentsOf(entity)?.AnimationPlayer) as
                            { readonly clip?: unknown; readonly reset?: unknown } | undefined;
                          if (player?.clip === clipPath || player?.reset === clipPath) {
                            found = { file: docFile, entity: entityId };
                            break;
                          }
                        }
                        if (found) break;
                      }
                    }
                    bridge.store.setMode("visual");
                    if (found) {
                      editor.open(found.file);
                      editor.select([found.entity]);
                    }
                    editor.showPanel("animation");
                    if (clipPath !== null) {
                      openClipInAnimationEditing(editor, clipPath);
                    }
                  }}
                >
                  {t.animation.openInAnimation}
                </Button>
              )}
              {!activeTab.readOnly && !activeTab.binary && (
                <IconButton
                  icon="save"
                  label="Save current file"
                  disabled={!activeTab.dirty || activeTab.saving === true}
                  onClick={() => void bridge.saveFile(activeTab.file)}
                />
              )}
            </div>
          </div>
        )
      )}

      {!activeDiff && activeTab?.readOnlyReason === "visual-dirty" && (
        <div role="status" {...stylex.props(styles.banner)}>
          <span {...stylex.props(styles.bannerText)}>
            <Icon name="problem" size={14} style={styles.bannerWarn} />
            <span>Visual editor has unsaved changes; save before editing source</span>
          </span>
        </div>
      )}

      {!activeDiff && activeTab?.migration.status === "pending_migration" && (
        <div role="alert" {...stylex.props(styles.banner)}>
          <span {...stylex.props(styles.bannerText)}>
            <Icon name="problem" size={14} style={styles.bannerWarn} />
            <span>{`Pending migration to ${activeTab.migration.toPath}`}</span>
          </span>
          <div {...stylex.props(styles.bannerActions)}>
            <Button look="quiet" onClick={() => void bridge.retryPendingMigration(activeTab.file)}>
              Retry migration
            </Button>
            <Button
              look="quiet"
              onClick={() =>
                void bridge.retryPendingMigration(activeTab.file, {
                  takeOverTarget: true,
                  save: true,
                })
              }
            >
              Take over and save to new path
            </Button>
          </div>
        </div>
      )}

      {!activeDiff && activeTab?.conflict && (
        <div role="alert" {...stylex.props(styles.banner)}>
          <span {...stylex.props(styles.bannerText)}>
            <Icon name="problem" size={14} style={styles.bannerWarn} />
            <span>File changed on disk</span>
          </span>
          <div {...stylex.props(styles.bannerActions)}>
            <Button look="quiet" onClick={() => void bridge.keepLocalConflict(activeTab.file)}>
              Keep local changes
            </Button>
            <Button look="quiet" onClick={() => void bridge.loadDiskConflict(activeTab.file)}>
              Load from disk
            </Button>
          </div>
        </div>
      )}

      {!activeDiff && activeTab?.supersededNotice && (
        <div role="status" {...stylex.props(styles.banner)}>
          <span {...stylex.props(styles.bannerText)}>
            <Icon name="info" size={14} />
            <span>Saved previous version; newer unsaved edits remain</span>
          </span>
        </div>
      )}

      {monacoError && (
        <div role="alert" {...stylex.props(styles.banner)}>
          <span>{`Failed to load code editor: ${monacoError}`}</span>
        </div>
      )}

      {activeDiff ? (
        activeDiff.originalBinary || activeDiff.modifiedBinary || activeDiff.truncated ? (
          <div {...stylex.props(styles.empty)}>
            <FileIcon path={activeDiff.file} size={24} />
            <span>
              {activeDiff.truncated
                ? "File exceeds 1 MiB; diff preview is unavailable"
                : "Diff preview is unavailable for binary files"}
            </span>
          </div>
        ) : null
      ) : !activeTab ? (
        <div {...stylex.props(styles.empty)}>
          <Empty
            icon="code"
            action={
              quickOpen && (
                <Button onClick={() => editor.perform(quickOpen)}>
                  Go to File…
                  {quickOpen.shortcut && (
                    <kbd {...stylex.props(shared.muted)}>{shortcutLabel(quickOpen.shortcut)}</kbd>
                  )}
                </Button>
              )
            }
          >
            No file open
          </Empty>
        </div>
      ) : activeTab.binary && !hidden ? (
        <BinaryFileViewer
          file={activeTab.file}
          assetUrl={(() => {
            const assetPath = editor.assetPathOf(activeTab.file);
            if (assetPath !== null) return editor.assetUrl(assetPath);
            return previewMediaMime(activeTab.file) !== null
              ? rawCodeMediaUrl(activeTab.file)
              : null;
          })()}
        />
      ) : null}

      <div
        ref={hostRef}
        style={{ display: !activeDiff && activeTab && !activeTab.binary ? "block" : "none" }}
        {...stylex.props(styles.editorHost)}
      />
      <div
        ref={diffHostRef}
        style={{
          display:
            activeDiff &&
            !activeDiff.originalBinary &&
            !activeDiff.modifiedBinary &&
            !activeDiff.truncated
              ? "block"
              : "none",
        }}
        {...stylex.props(styles.editorHost)}
      />

      <Dialog
        label="Unsaved changes"
        titled
        closeDisabled={confirmCloseSubmitting}
        open={mode === "code" && confirmCloseTab !== null && confirmCloseTab.dirty}
        onClose={() => workflow.cancelClosePrompt()}
      >
        {confirmCloseTab && (
          <div {...stylex.props(styles.dialogBody)}>
            <p {...stylex.props(styles.dialogMessage)}>
              {confirmCloseTab.migration.status === "pending_migration"
                ? `${confirmCloseTab.file} has unsaved changes with a pending migration to ${confirmCloseTab.migration.toPath}. Use the migration recovery banner to save to the new path, or discard changes to close.`
                : `${confirmCloseTab.file} has unsaved changes. Save before closing or discard them?`}
            </p>
            <FormError message={confirmCloseError} />
            <div {...stylex.props(styles.dialogActions)}>
              <Button
                look="quiet"
                type="button"
                disabled={confirmCloseSubmitting}
                onClick={() => workflow.cancelClosePrompt()}
              >
                Cancel
              </Button>
              <Button
                look="danger"
                type="button"
                disabled={confirmCloseSubmitting}
                onClick={() => void workflow.confirmDiscardAndClose()}
              >
                Discard and close
              </Button>
              <Button
                look="primary"
                type="button"
                disabled={
                  confirmCloseSubmitting ||
                  confirmCloseTab.readOnly ||
                  confirmCloseTab.binary === true ||
                  confirmCloseTab.migration.status === "pending_migration"
                }
                onClick={() => void workflow.confirmSaveAndClose()}
              >
                Save and Close
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        label="Revert file"
        titled
        closeDisabled={revertSubmitting}
        open={mode === "code" && revertTab !== null && revertTab.dirty}
        onClose={() => workflow.cancelRevertPrompt()}
      >
        {revertTab && (
          <div {...stylex.props(styles.dialogBody)}>
            <p {...stylex.props(styles.dialogMessage)}>
              {`Revert ${revertTab.file} to the saved version on disk? Unsaved changes will be lost.`}
            </p>
            <FormError message={revertError} />
            <div {...stylex.props(styles.dialogActions)}>
              <Button
                look="quiet"
                type="button"
                disabled={revertSubmitting}
                onClick={() => workflow.cancelRevertPrompt()}
              >
                Cancel
              </Button>
              <Button
                look="danger"
                type="button"
                disabled={revertSubmitting}
                onClick={() => void workflow.confirmRevert()}
              >
                Revert
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
