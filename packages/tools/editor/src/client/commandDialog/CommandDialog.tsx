import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import * as stylex from "@stylexjs/stylex";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { Badge, Empty, Icon, IconButton, isComposing } from "../../ui";
import { usePopupRoot } from "../../ui/popupRoot";
import { OutsideToolbar } from "../../ui/toolbar";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import { takeScheduledDocumentFocus } from "../layout/actions";
import { matches } from "../shortcuts";
import { useStore } from "../store";
import { CommandFooter } from "./CommandFooter";
import { CommandRow } from "./CommandRow";
import type { FrecencyStore } from "./frecency";
import { useEditorCommandDialogAdapter, type EditorCommandDialogAdapterProps } from "./hostAdapter";
import { COMMAND_DIALOG_MESSAGES } from "./messages";
import { buildAssetsItems } from "./providers/assets";
import {
  buildActiveLineJumpItem,
  buildDocSymbolItems,
  buildWorkspaceSymbolItems,
  materializeCodeFileItems,
  prepareCodeFileCandidates,
} from "./providers/code";
import { buildCommandsItems } from "./providers/commands";
import {
  buildDataAndProblemsBaseItems,
  buildDataAndProblemsGatedEntries,
} from "./providers/dataAndProblems";
import { buildDocumentsItems } from "./providers/documents";
import { buildEntitiesItems } from "./providers/entities";
import { buildPanelsAndTabsItems } from "./providers/panelsAndTabs";
import { buildSubPageItems, isSubPageAction } from "./providers/subPages";
import { COMMAND_SCOPES, parseCommandQuery, type ParsedCommandQuery } from "./query";
import { canActivateCommandAction, rankCommandItems } from "./rank";
import {
  currentCommandPage,
  currentCommandPageKind,
  currentCommandQuery,
  currentCommandScopeSource,
  type CommandDialogStore,
} from "./store";
import type {
  CommandActionOutcome,
  CommandAssetSnapshot,
  CommandDiagnosticSnapshot,
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandDialogProps,
  CommandDialogShellLike,
  CommandItem,
  CommandItemAction,
  CommandPanelSnapshot,
  CommandSymbolStatus,
  CommandVisualTab,
  RankedCommandItem,
  SubCommandPage,
} from "./types";

export type {
  CommandAssetSnapshot,
  CommandDiagnosticSnapshot,
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandDialogProps,
  CommandDialogShellLike,
  CommandPanelSnapshot,
  CommandSymbolStatus,
  CommandVisualTab,
};

const LISTBOX_ID = "takten-command-dialog-listbox";
const ROW_HEIGHT_PX = 34;
const DEFAULT_PAGE_STEP = 8;
const SOURCE_TAB_ORDER: readonly ("all" | "project" | "builtin")[] = ["all", "project", "builtin"];
const IDLE_SYMBOL_STATUS: CommandSymbolStatus = { kind: "idle" };

const styles = stylex.create({
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 10,
    backgroundColor: color.scrim,
    transitionProperty: "opacity",
    transitionDuration: motion.fast,
    opacity: { default: 1, "[data-starting-style]": 0, "[data-ending-style]": 0 },
  },
  popup: {
    position: "fixed",
    zIndex: 10,
    top: "11vh",
    insetInline: 0,
    width: "min(640px, 92vw)",
    maxWidth: 640,
    marginInline: "auto",
    outline: "none",
    transitionProperty: "opacity, transform",
    transitionDuration: motion.fast,
    transitionTimingFunction: motion.ease,
    opacity: { default: 1, "[data-starting-style]": 0, "[data-ending-style]": 0 },
    transform: {
      default: "none",
      "[data-starting-style]": "scale(0.98)",
      "[data-ending-style]": "scale(0.98)",
    },
  },
  card: {
    width: "100%",
    maxWidth: 640,
    maxHeight: "min(68vh, 560px)",
    display: "flex",
    flexDirection: "column",
    overflow: "hidden",
    borderRadius: 12,
    backgroundColor: color.panel,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    boxShadow: color.shadow,
    color: color.ink,
    outline: "none",
    userSelect: "none",
  },
  searchWrap: {
    flexShrink: 0,
    paddingTop: 10,
    paddingInline: 10,
    paddingBottom: 8,
  },
  searchFrame: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    height: 38,
    paddingInline: 10,
    borderRadius: 8,
    backgroundColor: color.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: color.lineStrong, ":focus-within": color.accent },
    color: color.muted,
  },
  backBtn: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 22,
    height: 22,
    borderRadius: radius.sm,
    color: color.inkSecondary,
    backgroundColor: { default: "transparent", ":hover": color.hover },
    cursor: "default",
  },
  chip: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    height: 22,
    paddingInline: 7,
    borderRadius: radius.sm,
    backgroundColor: color.raised,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
    lineHeight: 1,
    userSelect: "none",
  },
  chipPrefix: {
    color: color.accent,
    fontFamily: font.code,
  },
  input: {
    flex: "1 1 0",
    minWidth: 0,
    height: "100%",
    backgroundColor: "transparent",
    borderWidth: 0,
    outline: "none",
    color: color.ink,
    fontFamily: font.ui,
    fontSize: size.text,
    userSelect: "text",
  },
  scopeBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: 2,
    height: 30,
    paddingInline: 10,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    overflowX: "auto",
    scrollbarWidth: "none",
  },
  scopeTab: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    height: 22,
    paddingInline: 8,
    borderRadius: radius.sm,
    fontSize: size.small,
    fontWeight: font.regular,
    cursor: "default",
    userSelect: "none",
    color: { default: color.muted, ":hover": color.ink },
    backgroundColor: { default: "transparent", ":hover": color.hover },
  },
  scopeTabActive: {
    backgroundColor: { default: color.accentSoft, ":hover": color.accentSoft },
    color: color.ink,
    fontWeight: font.strong,
  },
  scopeTabSearchAll: {
    backgroundColor: { default: color.field, ":hover": color.field },
    color: color.inkSecondary,
  },
  tabCount: {
    color: color.muted,
    fontSize: "10.5px",
    fontVariantNumeric: "tabular-nums",
  },
  crossTabHint: {
    marginInlineStart: space.xs,
    color: color.muted,
    fontSize: size.small,
    whiteSpace: "nowrap",
  },
  listbox: {
    flexShrink: 1,
    minHeight: 0,
    overflowX: "hidden",
    overflowY: "auto",
    paddingBottom: 6,
  },
  section: {
    display: "flex",
    flexDirection: "column",
  },
  sectionHeader: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    height: 26,
    paddingInline: 14,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
    userSelect: "none",
  },
  sectionTruncated: {
    fontWeight: font.regular,
    color: color.muted,
  },
  srOnly: {
    position: "absolute",
    width: 1,
    height: 1,
    padding: 0,
    margin: -1,
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
    borderWidth: 0,
  },
});

interface FlatRankedOccurrence {
  readonly occurrenceKey: string;
  readonly sectionId: string;
  readonly entry: RankedCommandItem;
}

function rowDomId(index: number): string {
  return `takten-command-row-${index}`;
}

function defaultActiveIndex(flatItems: readonly RankedCommandItem[]): number {
  if (flatItems.length === 0) return -1;
  const safeIdx = flatItems.findIndex((r) => !r.risky && r.item.disabled !== true);
  if (safeIdx >= 0) return safeIdx;
  const enabledIdx = flatItems.findIndex((r) => r.item.disabled !== true);
  return enabledIdx >= 0 ? enabledIdx : 0;
}

function nextSelectableIndex(
  flatItems: readonly RankedCommandItem[],
  current: number,
  delta: 1 | -1,
): number {
  const len = flatItems.length;
  if (len === 0) return -1;
  const hasEnabled = flatItems.some((r) => r.item.disabled !== true);
  let idx = current < 0 || current >= len ? (delta === 1 ? -1 : 0) : current;
  for (let step = 0; step < len; step++) {
    idx = (idx + delta + len) % len;
    if (!hasEnabled || flatItems[idx]!.item.disabled !== true) {
      return idx;
    }
  }
  return 0;
}

function boundarySelectableIndex(
  flatItems: readonly RankedCommandItem[],
  which: "first" | "last",
): number {
  const len = flatItems.length;
  if (len === 0) return -1;
  const hasEnabled = flatItems.some((r) => r.item.disabled !== true);
  if (which === "first") {
    if (!hasEnabled) return 0;
    return flatItems.findIndex((r) => r.item.disabled !== true);
  }
  if (!hasEnabled) return len - 1;
  for (let i = len - 1; i >= 0; i--) {
    if (flatItems[i]!.item.disabled !== true) return i;
  }
  return len - 1;
}

function stepSelectableIndex(
  flatItems: readonly RankedCommandItem[],
  current: number,
  dir: 1 | -1,
  stepCount: number,
): number {
  const len = flatItems.length;
  if (len === 0) return -1;
  if (current < 0 || current >= len) {
    return boundarySelectableIndex(flatItems, dir === 1 ? "first" : "last");
  }
  const hasEnabled = flatItems.some((r) => r.item.disabled !== true);
  let lastValid = current;
  let moved = 0;
  for (let idx = current + dir; idx >= 0 && idx < len && moved < stepCount; idx += dir) {
    if (!hasEnabled || flatItems[idx]!.item.disabled !== true) {
      lastValid = idx;
      moved++;
    }
  }
  return lastValid;
}

function subPageBreadcrumbTitle(
  page: Exclude<ReturnType<typeof currentCommandPage>, { readonly kind: "root" }>,
  dataSource: CommandDialogDataSource,
): string {
  const base = COMMAND_DIALOG_MESSAGES.subPages.titles[page.kind];
  if (page.kind === "panel-actions") {
    const panel = dataSource.panels.find((p) => p.id === page.panelId);
    return panel ? `${base} · ${panel.title}` : base;
  }
  if (page.kind === "entity-code" && dataSource.openDocument.kind === "ok") {
    const entity = dataSource.openDocument.resolved.entities.get(page.entityId);
    if (entity) return `${base} · ${page.entityId}`;
  }
  return base;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    "then" in value &&
    typeof (value as { readonly then?: unknown }).then === "function"
  );
}

function formatActionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface CommandActionExecution {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly completeAndClose: (
    transfersFocus: boolean,
    afterCloseFocus?: (() => void) | null,
  ) => void;
  readonly settleKeepOpen: () => void;
}

interface CommandActionLifecycle {
  beginExecution(): CommandActionExecution;
  cancelAll(): void;
}

function CommandDialogOpenContent({
  store,
  frecency,
  dataSource,
  hostActions,
  inputRef,
  onSearchQueryChange,
  lifecycle,
}: {
  readonly store: CommandDialogStore;
  readonly frecency?: FrecencyStore;
  readonly dataSource: CommandDialogDataSource;
  readonly hostActions: CommandDialogHostActions;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onSearchQueryChange?: (parsed: ParsedCommandQuery) => void;
  readonly lifecycle?: CommandActionLifecycle;
}) {
  const m = COMMAND_DIALOG_MESSAGES;
  const state = useStore(store, (s) => s);
  const openSeq = store.openSeq();
  const pageSeq = store.pageSeq();

  // Always read safe fallbacks when closed while awaiting close animation teardown.
  const isOpen = state.status === "open";
  const mode = isOpen ? state.mode : "command";
  const scope = isOpen ? state.scope : "all";
  const query = currentCommandQuery(state);
  const page = currentCommandPage(state);
  const pageKind = currentCommandPageKind(state);
  const scopeSource = currentCommandScopeSource(state);
  const isSubPage = pageKind === "sub";
  const addComponentTab = page.kind === "add-component" ? page.sourceTab : "all";

  const nextExecIdRef = useRef(0);
  const inFlightExecIdRef = useRef<number | null>(null);
  const inFlightExecRef = useRef<CommandActionExecution | null>(null);
  const unmountedRef = useRef(false);
  useEffect(
    () => () => {
      unmountedRef.current = true;
    },
    [],
  );
  useEffect(() => {
    // Switching openings/pages must not keep a prior opening's async action active or blocking.
    inFlightExecIdRef.current = null;
    const prevExec = inFlightExecRef.current;
    inFlightExecRef.current = null;
    if (prevExec && !prevExec.signal.aborted) {
      prevExec.abort();
    }
    return () => {
      inFlightExecIdRef.current = null;
      const activeExec = inFlightExecRef.current;
      inFlightExecRef.current = null;
      if (activeExec && !activeExec.signal.aborted) {
        activeExec.abort();
      }
    };
  }, [openSeq, pageSeq]);

  const [createFileError, setCreateFileError] = useState<{
    readonly openSeq: number;
    readonly pageSeq: number;
    readonly query: string;
    readonly message: string;
  } | null>(null);

  useEffect(() => {
    setCreateFileError((prev) =>
      page.kind === "create-code-file" &&
      prev !== null &&
      prev.openSeq === openSeq &&
      prev.pageSeq === pageSeq &&
      prev.query === query
        ? prev
        : null,
    );
  }, [openSeq, pageSeq, page.kind, query]);

  const parsedQuery = useMemo(
    () =>
      parseCommandQuery(query, mode, scope, {
        scopeSource,
        allowPrefix: mode === "quickOpen",
        pageKind,
      }),
    [query, mode, scope, scopeSource, pageKind],
  );

  useEffect(() => {
    if (!isOpen) return;
    onSearchQueryChange?.(parsedQuery);
  }, [isOpen, parsedQuery, onSearchQueryChange]);

  const pushPage = useCallback(
    (nextPage: SubCommandPage) => {
      store.pushPage(nextPage);
    },
    [store],
  );

  // Focus search input on open (including direct sub-page entry) and across page transitions.
  useEffect(() => {
    if (!isOpen) return;
    inputRef.current?.focus();
  }, [isOpen, openSeq, pageSeq, inputRef]);

  // M3 + S4: Real boolean cross-tab flag without sentinel string hacks; add-component does not rebuild on subsequent chars.
  const isAddSearching = page.kind === "add-component" && query.trim() !== "";
  const createFileQuery = page.kind === "create-code-file" ? query : "";
  const activeSubmitError =
    page.kind === "create-code-file" &&
    createFileError !== null &&
    createFileError.openSeq === openSeq &&
    createFileError.pageSeq === pageSeq &&
    createFileError.query === query
      ? createFileError.message
      : null;

  const subPageResult = useMemo(() => {
    if (!isOpen || page.kind === "root") return null;
    return buildSubPageItems(page, dataSource, hostActions, {
      query: createFileQuery,
      isSearching: isAddSearching,
      ...(activeSubmitError !== null ? { submitError: activeSubmitError } : {}),
    });
  }, [
    isOpen,
    page,
    isAddSearching,
    createFileQuery,
    activeSubmitError,
    // Narrow data dependencies for sub-pages (avoids rebuilds from unrelated symbol streams):
    dataSource.openDocument,
    dataSource.registry,
    dataSource.getComponentIcon,
    dataSource.layouts,
    dataSource.fileKinds,
    dataSource.particleFiles,
    dataSource.contentMeta,
    dataSource.dataMap,
    dataSource.panels,
    dataSource.codeTree,
    dataSource.hasCodeWorkspace,
    dataSource.hasShell,
    dataSource.scheme,
    dataSource.density,
    hostActions,
  ]);

  // S4: Memoize every root provider strictly on its narrow domain slices (independent of symbol updates).
  const panelAndTabItems = useMemo(
    () => buildPanelsAndTabsItems(dataSource, hostActions, { pushPage }),
    [
      dataSource.visualTabs,
      dataSource.editorMode,
      dataSource.activeDiff,
      dataSource.codeTabs,
      dataSource.activeCodeFile,
      dataSource.panels,
      dataSource.activePanelId,
      dataSource.hasServices,
      dataSource.servicesOpen,
      dataSource.contentMeta,
      dataSource.particleFiles,
      hostActions,
      pushPage,
    ],
  );

  const commandItems = useMemo(
    () => buildCommandsItems(dataSource, hostActions),
    [
      dataSource.selection,
      dataSource.openDocument,
      dataSource.editorMode,
      dataSource.activeCodeFile,
      dataSource.hasCodeWorkspace,
      dataSource.hasShell,
      dataSource.panels,
      dataSource.actions,
      dataSource.activeToolId,
      dataSource.getActionBlocked,
      dataSource.viewportSettings,
      dataSource.unsavedFiles,
      dataSource.codeTabs,
      dataSource.hasActiveLocalDraft,
      dataSource.hasActiveRun,
      dataSource.runEnvMode,
      dataSource.layouts,
      dataSource.scheme,
      dataSource.density,
      dataSource.isDesktop,
      dataSource.platform,
      hostActions,
    ],
  );

  const documentItems = useMemo(
    () => buildDocumentsItems(dataSource, hostActions),
    [
      dataSource.documents,
      dataSource.startScene,
      dataSource.unsavedFiles,
      dataSource.openDocument,
      dataSource.canInstantiatePrefab,
      hostActions,
    ],
  );

  const entityItems = useMemo(
    () => buildEntitiesItems(dataSource, hostActions),
    [dataSource.openDocument, dataSource.registry, dataSource.getEntityIcon, hostActions],
  );

  const assetItems = useMemo(
    () => buildAssetsItems(dataSource, hostActions),
    [
      dataSource.assets,
      dataSource.canAssignSpriteTexture,
      dataSource.isDesktop,
      dataSource.platform,
      hostActions,
    ],
  );

  // S4: Consolidated single code-file filtering pass shared across plain browsing and `:line:col`.
  const preparedCodeCandidates = useMemo(
    () =>
      prepareCodeFileCandidates({
        codeTree: dataSource.codeTree,
        codeTabs: dataSource.codeTabs,
        visualTabs: dataSource.visualTabs,
        activeCodeFile: dataSource.activeCodeFile,
      }),
    [dataSource.codeTree, dataSource.codeTabs, dataSource.visualTabs, dataSource.activeCodeFile],
  );

  const codeLine = parsedQuery.kind === "standard" ? parsedQuery.line : undefined;
  const codeColumn = parsedQuery.kind === "standard" ? (parsedQuery.column ?? 1) : 1;

  const codeFileItems = useMemo(
    () =>
      materializeCodeFileItems(
        preparedCodeCandidates,
        {
          activeCodeFile: dataSource.activeCodeFile,
          codeTreeError: dataSource.codeTreeError,
          documents: dataSource.documents,
          fileKinds: dataSource.fileKinds,
          ...(dataSource.canOpenVisual ? { canOpenVisual: dataSource.canOpenVisual } : {}),
        },
        hostActions,
        codeLine !== undefined ? { line: codeLine, column: codeColumn } : undefined,
        { groupByQuickOpenSection: mode === "quickOpen" },
      ),
    [
      preparedCodeCandidates,
      dataSource.activeCodeFile,
      dataSource.codeTreeError,
      dataSource.documents,
      dataSource.fileKinds,
      dataSource.canOpenVisual,
      hostActions,
      codeLine,
      codeColumn,
      mode,
    ],
  );

  const workspaceSymbolItems = useMemo(
    () => buildWorkspaceSymbolItems(dataSource, hostActions),
    [dataSource.workspaceSymbols, hostActions],
  );

  const docSymbolItems = useMemo(
    () => buildDocSymbolItems(dataSource, hostActions),
    [dataSource.activeCodeFile, dataSource.documentSymbols, hostActions],
  );

  const dataBaseItems = useMemo(
    () => buildDataAndProblemsBaseItems(dataSource, hostActions),
    [dataSource.diagnostics, dataSource.contentMeta, dataSource.dataMap, hostActions],
  );

  const needDataGated =
    page.kind === "root" &&
    parsedQuery.kind === "standard" &&
    (parsedQuery.effectiveScope === "data" ||
      (parsedQuery.effectiveScope === "all" && parsedQuery.fuzzyQuery.length >= 2));

  const dataGatedItems = useMemo(
    () => (needDataGated ? buildDataAndProblemsGatedEntries(dataSource, hostActions) : []),
    [needDataGated, dataSource.contentMeta, dataSource.dataMap, hostActions],
  );

  const rootItems = useMemo<readonly CommandItem[]>(() => {
    if (!isOpen || page.kind !== "root") return [];
    if (parsedQuery.kind === "doc-symbol") {
      return docSymbolItems;
    }
    if (parsedQuery.kind === "workspace-symbol") {
      return workspaceSymbolItems;
    }

    const eff = parsedQuery.effectiveScope;
    const hasLineCol = parsedQuery.line !== undefined;
    if (hasLineCol) {
      if (parsedQuery.fuzzyQuery === "" && dataSource.activeCodeFile !== null) {
        return [
          buildActiveLineJumpItem(
            dataSource.activeCodeFile,
            parsedQuery.line!,
            parsedQuery.column ?? 1,
            hostActions,
          ),
        ];
      }
      if (eff === "all" || eff === "code") {
        return codeFileItems;
      }
    }

    const providerItems: CommandItem[] = [];
    if (
      mode !== "quickOpen" &&
      (eff === "all" || eff === "commands" || eff === "code" || eff === "scenes")
    ) {
      providerItems.push(...panelAndTabItems);
    }
    if (eff === "all" || eff === "commands") {
      providerItems.push(...commandItems);
    }
    if (eff === "all" || eff === "scenes") {
      providerItems.push(...documentItems);
    }
    if (eff === "all" || eff === "entities") {
      providerItems.push(...entityItems);
    }
    if (eff === "all" || eff === "assets") {
      providerItems.push(...assetItems);
    }
    if (eff === "all" || eff === "code") {
      providerItems.push(...codeFileItems, ...workspaceSymbolItems);
    }
    if (eff === "all" || eff === "data") {
      providerItems.push(...dataBaseItems, ...dataGatedItems);
    }
    return providerItems;
  }, [
    isOpen,
    mode,
    page.kind,
    parsedQuery,
    dataSource.activeCodeFile,
    hostActions,
    panelAndTabItems,
    commandItems,
    documentItems,
    entityItems,
    assetItems,
    codeFileItems,
    workspaceSymbolItems,
    docSymbolItems,
    dataBaseItems,
    dataGatedItems,
  ]);

  const ranked = useMemo(() => {
    const rawItems = subPageResult ? subPageResult.items : rootItems;
    return rankCommandItems(rawItems, {
      query,
      mode,
      scope: isSubPage ? "all" : scope,
      scopeSource,
      pageKind,
      ...(frecency ? { frecency } : {}),
    });
  }, [subPageResult, rootItems, query, mode, isSubPage, scope, scopeSource, pageKind, frecency]);

  const { sections, flatItems } = ranked;

  // M2: Key visible selection by unique occurrence (`sectionId + item.id`) so `ArrowDown` advances
  // cleanly past a `Recent` duplicate onto its normal occurrence while retaining `item.id` auth.
  const flatOccurrences = useMemo<readonly FlatRankedOccurrence[]>(() => {
    const out: FlatRankedOccurrence[] = [];
    const seen = new Map<string, number>();
    for (const section of sections) {
      for (const entry of section.items) {
        const base = `${section.id}\0${entry.item.id}`;
        const n = (seen.get(base) ?? 0) + 1;
        seen.set(base, n);
        out.push({
          occurrenceKey: n === 1 ? base : `${base}#${n}`,
          sectionId: section.id,
          entry,
        });
      }
    }
    return out;
  }, [sections]);

  const [selectionState, setSelectionState] = useState<{
    readonly activeOccurrenceKey: string | null;
    readonly manualAuthorizedItemId: string | null;
  }>(() => {
    const idx = defaultActiveIndex(flatItems);
    return {
      activeOccurrenceKey: idx >= 0 ? (flatOccurrences[idx]?.occurrenceKey ?? null) : null,
      manualAuthorizedItemId: null,
    };
  });
  const selectionRef = useRef(selectionState);

  const resolvedActiveIndex = useMemo(() => {
    if (flatOccurrences.length === 0) return -1;
    if (selectionState.activeOccurrenceKey !== null) {
      const foundIdx = flatOccurrences.findIndex(
        (entry) => entry.occurrenceKey === selectionState.activeOccurrenceKey,
      );
      if (foundIdx >= 0) return foundIdx;
    }
    return defaultActiveIndex(flatItems);
  }, [flatOccurrences, flatItems, selectionState.activeOccurrenceKey]);

  const activeOccurrence =
    resolvedActiveIndex >= 0 && resolvedActiveIndex < flatOccurrences.length
      ? flatOccurrences[resolvedActiveIndex]!
      : null;

  const resolvedManualAuthorizedItemId =
    activeOccurrence !== null &&
    selectionState.activeOccurrenceKey === activeOccurrence.occurrenceKey &&
    selectionState.manualAuthorizedItemId === activeOccurrence.entry.item.id
      ? selectionState.manualAuthorizedItemId
      : null;

  selectionRef.current = {
    activeOccurrenceKey: activeOccurrence?.occurrenceKey ?? null,
    manualAuthorizedItemId: resolvedManualAuthorizedItemId,
  };

  const commitActiveSelection = useCallback(
    (index: number, manualKeyboardAuth: boolean) => {
      const target = index >= 0 && index < flatOccurrences.length ? flatOccurrences[index]! : null;
      const next = {
        activeOccurrenceKey: target?.occurrenceKey ?? null,
        manualAuthorizedItemId: manualKeyboardAuth && target ? target.entry.item.id : null,
      };
      selectionRef.current = next;
      setSelectionState(next);
    },
    [flatOccurrences],
  );

  // Reset active highlight and clear keyboard destructive auth when query/scope/page changes.
  useEffect(() => {
    const idx = defaultActiveIndex(flatItems);
    const next = {
      activeOccurrenceKey: idx >= 0 ? (flatOccurrences[idx]?.occurrenceKey ?? null) : null,
      manualAuthorizedItemId: null,
    };
    selectionRef.current = next;
    setSelectionState(next);
  }, [openSeq, pageSeq, query, scope, page.kind, addComponentTab]);

  // M2: Synchronize missing occurrence OR zero-row update immediately so manual auth never survives.
  useEffect(() => {
    if (flatOccurrences.length === 0) {
      if (
        selectionState.activeOccurrenceKey !== null ||
        selectionState.manualAuthorizedItemId !== null
      ) {
        const empty = { activeOccurrenceKey: null, manualAuthorizedItemId: null };
        selectionRef.current = empty;
        setSelectionState(empty);
      }
      return;
    }
    if (
      selectionState.activeOccurrenceKey === null ||
      !flatOccurrences.some((e) => e.occurrenceKey === selectionState.activeOccurrenceKey)
    ) {
      const idx = defaultActiveIndex(flatItems);
      const next = {
        activeOccurrenceKey: idx >= 0 ? (flatOccurrences[idx]?.occurrenceKey ?? null) : null,
        manualAuthorizedItemId: null,
      };
      selectionRef.current = next;
      setSelectionState(next);
    }
  }, [
    flatOccurrences,
    flatItems,
    selectionState.activeOccurrenceKey,
    selectionState.manualAuthorizedItemId,
  ]);

  const listboxRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<number, HTMLDivElement>());
  const scopeTabRefs = useRef(new Map<string, HTMLButtonElement>());
  const sourceTabRefs = useRef(new Map<string, HTMLButtonElement>());
  const ignoreHoverUntilPointerMoveRef = useRef(false);
  const lastPointerPosRef = useRef<{ readonly x: number; readonly y: number } | null>(null);

  const setRowRef = useCallback((index: number, el: HTMLDivElement | null) => {
    if (el) rowRefs.current.set(index, el);
    else rowRefs.current.delete(index);
  }, []);

  const scrollRowIntoView = useCallback((index: number) => {
    const el = rowRefs.current.get(index);
    el?.scrollIntoView({ block: "nearest" });
  }, []);

  // S3: Keep active row scrolled into view across filter/ranking/async/layout updates as well as keys.
  const activeOccurrenceKey = activeOccurrence?.occurrenceKey ?? null;
  const listLayoutKey = useMemo(
    () => sections.map((s) => `${s.id}:${s.items.length}`).join("|"),
    [sections],
  );
  useEffect(() => {
    if (isOpen && resolvedActiveIndex >= 0) {
      scrollRowIntoView(resolvedActiveIndex);
    }
  }, [
    isOpen,
    resolvedActiveIndex,
    activeOccurrenceKey,
    listLayoutKey,
    openSeq,
    pageSeq,
    scrollRowIntoView,
  ]);

  const handleRowPointerMove = useCallback(
    (index: number, event: PointerEvent<HTMLDivElement>) => {
      if (ignoreHoverUntilPointerMoveRef.current) {
        const last = lastPointerPosRef.current;
        const moved =
          last === null ||
          Math.abs(event.clientX - last.x) > 2 ||
          Math.abs(event.clientY - last.y) > 2;
        if (!moved) return;
        ignoreHoverUntilPointerMoveRef.current = false;
      }
      lastPointerPosRef.current = { x: event.clientX, y: event.clientY };
      const occ = flatOccurrences[index];
      if (!occ || occ.entry.item.disabled === true) return;
      if (
        occ.occurrenceKey !== selectionRef.current.activeOccurrenceKey ||
        selectionRef.current.manualAuthorizedItemId !== null
      ) {
        // Hover never grants keyboard destructive authorization.
        commitActiveSelection(index, false);
      }
    },
    [flatOccurrences, commitActiveSelection],
  );

  // M1: Execute action bound strictly to live store opening & page ownership counters.
  const runActionWithContract = useCallback(
    (item: CommandItem, action: CommandItemAction | undefined, eligibleForFrecency: boolean) => {
      if (inFlightExecIdRef.current !== null) return;
      const startedState = store.state;
      if (startedState.status !== "open") return;
      const startedOpenSeq = store.openSeq();
      const startedPageSeq = store.pageSeq();
      const startedPageKind = currentCommandPage(startedState).kind;
      const startedQuery = currentCommandQuery(startedState);
      const execId = ++nextExecIdRef.current;
      let settled = false;
      const exec = lifecycle?.beginExecution();
      if (exec) inFlightExecRef.current = exec;

      const isCurrentOpeningAndPage = () => {
        if (exec?.signal.aborted) return false;
        const liveState = store.state;
        return (
          liveState.status === "open" &&
          store.openSeq() === startedOpenSeq &&
          store.pageSeq() === startedPageSeq &&
          currentCommandPage(liveState).kind === startedPageKind
        );
      };

      const onFailure = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (inFlightExecRef.current === exec) inFlightExecRef.current = null;
        if (exec?.signal.aborted) {
          exec.abort();
          return;
        }
        exec?.settleKeepOpen();
        if (error !== undefined) {
          hostActions.reportError?.(error);
        }
        const liveState = store.state;
        const livePage = currentCommandPage(liveState);
        if (
          !unmountedRef.current &&
          isCurrentOpeningAndPage() &&
          livePage.kind === "create-code-file" &&
          currentCommandQuery(liveState) === startedQuery
        ) {
          setCreateFileError({
            openSeq: startedOpenSeq,
            pageSeq: startedPageSeq,
            query: startedQuery,
            message:
              error !== undefined
                ? formatActionError(error)
                : m.subPages.createCodeFile.invalidPath,
          });
        }
      };

      const onSuccess = () => {
        if (settled) return;
        settled = true;
        if (inFlightExecRef.current === exec) inFlightExecRef.current = null;
        if (!isCurrentOpeningAndPage()) {
          exec?.abort();
          return;
        }
        if (
          frecency &&
          eligibleForFrecency &&
          item.frecencyEligible !== false &&
          startedPageKind === "root"
        ) {
          frecency.recordUse(item.id);
        }
        if (!action?.keepOpenOnSuccess) {
          const doc =
            inputRef.current?.ownerDocument ??
            (typeof document !== "undefined" ? document : undefined);
          const active = doc?.activeElement ?? null;
          const dialogRoot =
            inputRef.current?.closest("[role=dialog], [data-command-dialog]") ?? null;
          const movedFocusOutside =
            active !== null &&
            doc !== undefined &&
            active !== doc.body &&
            (dialogRoot === null || !dialogRoot.contains(active));
          const scheduledFocus = takeScheduledDocumentFocus();
          exec?.completeAndClose(
            action?.transfersFocus === true || scheduledFocus !== null || movedFocusOutside,
            scheduledFocus,
          );
          store.close();
        } else {
          exec?.settleKeepOpen();
        }
      };

      if (!action?.run) {
        onSuccess();
        return;
      }

      let raw: CommandActionOutcome;
      try {
        raw = action.run(exec ? { signal: exec.signal } : undefined);
      } catch (error) {
        onFailure(error);
        return;
      }

      if (isThenable(raw)) {
        inFlightExecIdRef.current = execId;
        void Promise.resolve(raw).then(
          (outcome) => {
            if (inFlightExecIdRef.current === execId) {
              inFlightExecIdRef.current = null;
            }
            if (outcome === false) onFailure();
            else onSuccess();
          },
          (error) => {
            if (inFlightExecIdRef.current === execId) {
              inFlightExecIdRef.current = null;
            }
            onFailure(error);
          },
        );
      } else if (raw === false) {
        onFailure();
      } else {
        onSuccess();
      }
    },
    [frecency, hostActions, inputRef, lifecycle, m.subPages.createCodeFile.invalidPath, store],
  );

  const executePrimary = useCallback(
    (index: number, viaPointer: boolean) => {
      const occ = flatOccurrences[index];
      if (!occ) return;
      const { item } = occ.entry;
      const authorized =
        viaPointer ||
        (selectionRef.current.activeOccurrenceKey === occ.occurrenceKey &&
          selectionRef.current.manualAuthorizedItemId === item.id);
      if (
        !canActivateCommandAction(item, item.primaryAction, ranked.fuzzyQuery, authorized, true)
      ) {
        return;
      }
      if (item.subPage) {
        store.pushPage(item.subPage);
        return;
      }
      const primary = item.primaryAction;
      if (primary && isSubPageAction(primary)) {
        void Promise.resolve(primary.run?.()).catch((error) => {
          hostActions.reportError?.(error);
        });
        return;
      }
      const eligible = primary?.frecencyEligible ?? item.frecencyEligible !== false;
      runActionWithContract(item, primary, eligible);
    },
    [flatOccurrences, hostActions, ranked.fuzzyQuery, runActionWithContract, store],
  );

  const executeSecondary = useCallback(
    (index: number, viaPointer = false) => {
      const occ = flatOccurrences[index];
      if (!occ) return;
      const { item } = occ.entry;
      const secondary = item.secondaryAction;
      if (!secondary?.run) return;
      const authorized =
        viaPointer ||
        (selectionRef.current.activeOccurrenceKey === occ.occurrenceKey &&
          selectionRef.current.manualAuthorizedItemId === item.id);
      if (!canActivateCommandAction(item, secondary, ranked.fuzzyQuery, authorized, true)) {
        return;
      }
      if (isSubPageAction(secondary)) {
        void Promise.resolve(secondary.run()).catch((error) => {
          hostActions.reportError?.(error);
        });
        return;
      }
      const eligible = secondary.frecencyEligible === true && item.frecencyEligible !== false;
      runActionWithContract(item, secondary, eligible);
    },
    [flatOccurrences, hostActions, ranked.fuzzyQuery, runActionWithContract],
  );

  const handleRowClick = useCallback(
    (index: number) => {
      commitActiveSelection(index, false);
      executePrimary(index, true);
    },
    [commitActiveSelection, executePrimary],
  );

  const handleRowSecondaryClick = useCallback(
    (index: number) => {
      commitActiveSelection(index, false);
      executeSecondary(index, true);
    },
    [commitActiveSelection, executeSecondary],
  );

  const cycleScope = useCallback(
    (dir: 1 | -1) => {
      if (page.kind === "add-component") {
        const curIdx = SOURCE_TAB_ORDER.indexOf(addComponentTab);
        const nextIdx = (curIdx + dir + SOURCE_TAB_ORDER.length) % SOURCE_TAB_ORDER.length;
        store.setAddComponentTab(SOURCE_TAB_ORDER[nextIdx]!);
        return;
      }
      if (isSubPage) return;
      const curIdx = COMMAND_SCOPES.findIndex((s) => s.id === scope);
      const nextIdx = (curIdx + dir + COMMAND_SCOPES.length) % COMMAND_SCOPES.length;
      store.setScope(COMMAND_SCOPES[nextIdx]!.id);
    },
    [page.kind, addComponentTab, isSubPage, scope, store],
  );

  const computePageStep = (): number => {
    const height = listboxRef.current?.clientHeight ?? 0;
    if (height <= 0) return DEFAULT_PAGE_STEP;
    return Math.max(1, Math.floor(height / ROW_HEIGHT_PX) - 1);
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposing(event)) return;
    const native = (event.nativeEvent ?? event) as unknown as globalThis.KeyboardEvent;
    if (matches(native, "Mod+K")) {
      event.preventDefault();
      event.stopPropagation();
      store.toggleCommand();
      return;
    }
    if (matches(native, "Mod+P")) {
      event.preventDefault();
      event.stopPropagation();
      store.toggleQuickOpen();
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isComposing(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }

    const currentIdx = (() => {
      if (flatOccurrences.length === 0) return -1;
      const key = selectionRef.current.activeOccurrenceKey;
      if (key !== null) {
        const idx = flatOccurrences.findIndex((entry) => entry.occurrenceKey === key);
        if (idx >= 0) return idx;
      }
      return defaultActiveIndex(flatItems);
    })();
    const activeOcc = currentIdx >= 0 ? flatOccurrences[currentIdx] : undefined;

    const native = (event.nativeEvent ?? event) as unknown as globalThis.KeyboardEvent;
    const isModEnter = matches(native, "Mod+Enter");
    const isAltEnter =
      (mode === "quickOpen" || activeOcc?.entry.item.quickOpenSourcePath !== undefined) &&
      event.key === "Enter" &&
      event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey;
    const hasModifier = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    const isPlainEnter = event.key === "Enter" && !hasModifier;
    const isCtrlN =
      event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === "n";
    const isCtrlP =
      event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === "p";

    // S3: Allow Shift+Arrow and Shift/Mod+Home/End native input text selection without interference.
    if ((!hasModifier && event.key === "ArrowDown") || isCtrlN) {
      event.preventDefault();
      ignoreHoverUntilPointerMoveRef.current = true;
      const next = nextSelectableIndex(flatItems, currentIdx, 1);
      if (next >= 0) commitActiveSelection(next, true);
      return;
    }

    if ((!hasModifier && event.key === "ArrowUp") || isCtrlP) {
      event.preventDefault();
      ignoreHoverUntilPointerMoveRef.current = true;
      const next = nextSelectableIndex(flatItems, currentIdx, -1);
      if (next >= 0) commitActiveSelection(next, true);
      return;
    }

    if (!hasModifier && event.key === "PageDown") {
      event.preventDefault();
      ignoreHoverUntilPointerMoveRef.current = true;
      const next = stepSelectableIndex(flatItems, currentIdx, 1, computePageStep());
      if (next >= 0) commitActiveSelection(next, true);
      return;
    }

    if (!hasModifier && event.key === "PageUp") {
      event.preventDefault();
      ignoreHoverUntilPointerMoveRef.current = true;
      const next = stepSelectableIndex(flatItems, currentIdx, -1, computePageStep());
      if (next >= 0) commitActiveSelection(next, true);
      return;
    }

    if (!hasModifier && event.key === "Home") {
      event.preventDefault();
      ignoreHoverUntilPointerMoveRef.current = true;
      const next = boundarySelectableIndex(flatItems, "first");
      if (next >= 0) commitActiveSelection(next, true);
      return;
    }

    if (!hasModifier && event.key === "End") {
      event.preventDefault();
      ignoreHoverUntilPointerMoveRef.current = true;
      const next = boundarySelectableIndex(flatItems, "last");
      if (next >= 0) commitActiveSelection(next, true);
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      if (currentIdx < 0) return;
      if (isModEnter || isAltEnter) executeSecondary(currentIdx, false);
      else if (isPlainEnter) executePrimary(currentIdx, false);
      return;
    }

    if (event.key === "ArrowRight" && !hasModifier) {
      const inputEl = event.currentTarget;
      const atEnd =
        inputEl.selectionStart === query.length && inputEl.selectionEnd === query.length;
      const occ = currentIdx >= 0 ? flatOccurrences[currentIdx] : undefined;
      if (atEnd && occ?.entry.item.subPage && occ.entry.item.disabled !== true) {
        event.preventDefault();
        store.pushPage(occ.entry.item.subPage);
      }
      return;
    }

    // S3: Forward `Tab` cycles scopes/source tabs; `Shift+Tab` traverses dialog controls cleanly.
    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      (!isSubPage || page.kind === "add-component")
    ) {
      event.preventDefault();
      cycleScope(1);
      return;
    }

    if (event.key === "Backspace" && query === "" && !hasModifier) {
      if (!isSubPage && scopeSource === "prefix") {
        event.preventDefault();
        store.setScope("all");
        return;
      }
      if (isSubPage) {
        event.preventDefault();
        store.popPage();
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (isSubPage) store.popPage();
      else store.close();
    }
  };

  const handleScopeTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const curIdx = COMMAND_SCOPES.findIndex((s) => s.id === scope);
    let nextIdx = curIdx >= 0 ? curIdx : 0;
    if (event.key === "ArrowRight") nextIdx = (nextIdx + 1) % COMMAND_SCOPES.length;
    else if (event.key === "ArrowLeft")
      nextIdx = (nextIdx - 1 + COMMAND_SCOPES.length) % COMMAND_SCOPES.length;
    else if (event.key === "Home") nextIdx = 0;
    else nextIdx = COMMAND_SCOPES.length - 1;
    const target = COMMAND_SCOPES[nextIdx]!;
    store.setScope(target.id);
    scopeTabRefs.current.get(target.id)?.focus();
  };

  const handleSourceTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowRight" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    event.preventDefault();
    const curIdx = SOURCE_TAB_ORDER.indexOf(addComponentTab);
    let nextIdx = curIdx >= 0 ? curIdx : 0;
    if (event.key === "ArrowRight") nextIdx = (nextIdx + 1) % SOURCE_TAB_ORDER.length;
    else if (event.key === "ArrowLeft")
      nextIdx = (nextIdx - 1 + SOURCE_TAB_ORDER.length) % SOURCE_TAB_ORDER.length;
    else if (event.key === "Home") nextIdx = 0;
    else nextIdx = SOURCE_TAB_ORDER.length - 1;
    const target = SOURCE_TAB_ORDER[nextIdx]!;
    store.setAddComponentTab(target);
    sourceTabRefs.current.get(target)?.focus();
  };

  const diagErrorCount = dataSource.diagnostics.filter(
    (d) =>
      d.kind === "conflict" ||
      d.kind === "disk" ||
      d.kind === "refused" ||
      (d.kind === "ts" && d.severity === "error") ||
      (d.kind === "problem" && d.problem.severity === "error"),
  ).length;
  const diagTotalCount = dataSource.diagnostics.length;

  const placeholder =
    page.kind !== "root"
      ? m.placeholders.subPage(page)
      : parsedQuery.kind === "doc-symbol"
        ? m.placeholders.docSymbol
        : parsedQuery.kind === "workspace-symbol"
          ? m.placeholders.workspaceSymbol
          : mode === "quickOpen"
            ? m.placeholders.quickOpen
            : m.placeholders.command;

  const activeEntry = activeOccurrence?.entry ?? null;
  const activeDescendantId = activeEntry !== null ? rowDomId(resolvedActiveIndex) : undefined;
  const isManualAuth =
    activeOccurrence !== null && resolvedManualAuthorizedItemId === activeOccurrence.entry.item.id;
  const canExecutePrimary =
    activeEntry !== null &&
    canActivateCommandAction(
      activeEntry.item,
      activeEntry.item.primaryAction,
      ranked.fuzzyQuery,
      isManualAuth,
      true,
    );
  const canExecuteSecondary =
    activeEntry !== null &&
    activeEntry.item.secondaryAction?.run !== undefined &&
    canActivateCommandAction(
      activeEntry.item,
      activeEntry.item.secondaryAction,
      ranked.fuzzyQuery,
      isManualAuth,
      true,
    );
  const activeScopeMeta =
    !isSubPage && scopeSource === "prefix"
      ? COMMAND_SCOPES.find((s) => s.id === scope && s.prefix !== undefined)
      : undefined;

  const addTabs = subPageResult?.addComponentTabs;
  const wsStatus = dataSource.workspaceSymbolStatus ?? IDLE_SYMBOL_STATUS;
  const docStatus = dataSource.docSymbolStatus ?? IDLE_SYMBOL_STATUS;
  const emptyText = (() => {
    if (subPageResult?.emptyMessage) return subPageResult.emptyMessage;
    if (parsedQuery.kind === "doc-symbol") {
      if (dataSource.activeCodeFile === null) return m.blocked.noActiveFile;
      if (docStatus.kind === "loading") return m.empty.loadingDocSymbols;
      if (docStatus.kind === "error") return m.empty.symbolLoadError(docStatus.message);
      return m.empty.noDocSymbols;
    }
    if (parsedQuery.kind === "workspace-symbol") {
      if (wsStatus.kind === "loading") return m.empty.loadingSymbols;
      if (wsStatus.kind === "error") return m.empty.symbolLoadError(wsStatus.message);
      return m.empty.quickOpen;
    }
    if (mode === "quickOpen" && dataSource.codeTreeLoading) return m.empty.loadingFiles;
    if (mode === "quickOpen") return m.empty.quickOpen;
    return m.empty.command;
  })();

  // S5: Announce loading/error/empty status via polite live region even when options exist outside Empty.
  const liveStatusText = (() => {
    if (activeSubmitError !== null)
      return m.subPages.createCodeFile.createFailed(activeSubmitError);
    if (sections.length === 0) return emptyText;
    if (dataSource.codeTreeError && mode === "quickOpen") return m.empty.codeTreeError;
    if (wsStatus.kind === "loading") return m.empty.loadingSymbols;
    if (wsStatus.kind === "error") return m.empty.symbolLoadError(wsStatus.message);
    if (docStatus.kind === "loading") return m.empty.loadingDocSymbols;
    if (docStatus.kind === "error") return m.empty.symbolLoadError(docStatus.message);
    return "";
  })();

  let flatCursor = 0;

  if (!isOpen) return null;

  return (
    <div
      {...stylex.props(styles.card)}
      data-command-dialog=""
      data-command-mode={mode}
      data-command-scope={scope}
      data-command-page={page.kind}
      onKeyDown={handleDialogKeyDown}
    >
      {/* Inset Search Frame */}
      <div {...stylex.props(styles.searchWrap)}>
        <div {...stylex.props(styles.searchFrame)}>
          {isSubPage ? (
            <button
              type="button"
              aria-label={m.labels.back}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                store.popPage();
                inputRef.current?.focus();
              }}
              {...stylex.props(styles.backBtn)}
            >
              <Icon name="back" size={14} />
            </button>
          ) : (
            <Icon name="search" size={14} />
          )}

          {page.kind !== "root" && (
            <span data-command-breadcrumb="" {...stylex.props(styles.chip)}>
              {subPageBreadcrumbTitle(page, dataSource)}
            </span>
          )}

          {activeScopeMeta && (
            <button
              type="button"
              aria-label={m.labels.removePrefix}
              data-command-prefix-chip={activeScopeMeta.prefix}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                store.setScope("all");
                inputRef.current?.focus();
              }}
              {...stylex.props(styles.chip)}
            >
              <span {...stylex.props(styles.chipPrefix)}>{activeScopeMeta.prefix}</span>
              <span>{activeScopeMeta.label}</span>
            </button>
          )}

          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls={LISTBOX_ID}
            aria-autocomplete="list"
            aria-activedescendant={activeDescendantId}
            aria-label={placeholder}
            placeholder={placeholder}
            value={query}
            onChange={(event) => store.applyInput(event.target.value)}
            onKeyDown={handleInputKeyDown}
            {...stylex.props(styles.input)}
          />

          {query !== "" && (
            <IconButton
              small
              icon="close"
              label={m.labels.clearSearch}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                store.setQuery("");
                inputRef.current?.focus();
              }}
            />
          )}
        </div>
      </div>

      {/* Scope Tab Strip (Root) or Source Filter Tabs (`add-component`) with roving tabIndex & Arrow navigation */}
      {!isSubPage && (
        <div
          role="tablist"
          aria-label={m.labels.scopeTabs}
          onKeyDown={handleScopeTabListKeyDown}
          {...stylex.props(styles.scopeBar)}
        >
          {COMMAND_SCOPES.map((tab) => {
            const isActive = scope === tab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  if (el) scopeTabRefs.current.set(tab.id, el);
                  else scopeTabRefs.current.delete(tab.id);
                }}
                type="button"
                role="tab"
                tabIndex={isActive ? 0 : -1}
                data-scope-tab={tab.id}
                aria-selected={isActive}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  store.setScope(tab.id);
                  inputRef.current?.focus();
                }}
                {...stylex.props(styles.scopeTab, isActive && styles.scopeTabActive)}
              >
                <span>{tab.label}</span>
                {tab.id === "data" && diagTotalCount > 0 && (
                  <Badge tone={diagErrorCount > 0 ? "error" : "warning"}>{diagTotalCount}</Badge>
                )}
              </button>
            );
          })}
        </div>
      )}

      {addTabs && (
        <div
          role="tablist"
          aria-label={m.subPages.addComponentTabs.label}
          onKeyDown={handleSourceTabListKeyDown}
          {...stylex.props(styles.scopeBar)}
        >
          {addTabs.map((tab) => {
            const isSelected = addComponentTab === tab.id;
            const isVisuallyActive = !isAddSearching && isSelected;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  if (el) sourceTabRefs.current.set(tab.id, el);
                  else sourceTabRefs.current.delete(tab.id);
                }}
                type="button"
                role="tab"
                tabIndex={isSelected ? 0 : -1}
                data-source-tab={tab.id}
                aria-selected={isVisuallyActive}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  store.setAddComponentTab(tab.id);
                  inputRef.current?.focus();
                }}
                {...stylex.props(
                  styles.scopeTab,
                  isVisuallyActive && styles.scopeTabActive,
                  isAddSearching && isSelected && styles.scopeTabSearchAll,
                )}
              >
                <span>{tab.label}</span>
                <span {...stylex.props(styles.tabCount)}>{tab.count}</span>
              </button>
            );
          })}
          {isAddSearching && (
            <span data-cross-tab-search="" {...stylex.props(styles.crossTabHint)}>
              {m.subPages.addComponentTabs.crossTabHint}
            </span>
          )}
        </div>
      )}

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-command-live-status=""
        {...stylex.props(styles.srOnly)}
      >
        {liveStatusText}
      </div>

      {/* Capped Scannable Grouped List with Opaque Sticky Section Headers */}
      <div
        ref={listboxRef}
        id={LISTBOX_ID}
        role="listbox"
        aria-label={m.labels.resultsList}
        {...stylex.props(styles.listbox)}
      >
        {sections.length === 0 ? (
          <Empty>{emptyText}</Empty>
        ) : (
          sections.map((section) => (
            <section
              key={section.id}
              data-command-section={section.id}
              {...stylex.props(styles.section)}
            >
              <div
                role="presentation"
                data-command-sticky-header=""
                {...stylex.props(styles.sectionHeader)}
              >
                <span>{section.title}</span>
                {section.truncatedCount > 0 && (
                  <span {...stylex.props(styles.sectionTruncated)}>
                    {m.footer.moreMatches(section.truncatedCount)}
                  </span>
                )}
              </div>
              {section.items.map(() => {
                const idx = flatCursor++;
                const occ = flatOccurrences[idx]!;
                return (
                  <CommandRow
                    key={occ.occurrenceKey}
                    id={rowDomId(idx)}
                    index={idx}
                    ranked={occ.entry}
                    isActive={idx === resolvedActiveIndex}
                    setRowRef={setRowRef}
                    onPointerMove={handleRowPointerMove}
                    onClick={handleRowClick}
                    onSecondaryClick={handleRowSecondaryClick}
                  />
                );
              })}
            </section>
          ))
        )}
      </div>

      {/* 36px Dynamic Footer */}
      <CommandFooter
        activeItem={activeEntry}
        isSubPage={isSubPage}
        hasSourceTabs={Boolean(addTabs)}
        canExecutePrimary={canExecutePrimary}
        canExecuteSecondary={canExecuteSecondary}
        showBackspaceHint={isSubPage && query === ""}
        truncatedCount={ranked.truncatedCount}
      />
    </div>
  );
}

function CommandDialogFrame({
  store,
  inputRef,
  children,
}: {
  readonly store: CommandDialogStore;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly children: (lifecycle: CommandActionLifecycle) => ReactNode;
}) {
  const m = COMMAND_DIALOG_MESSAGES;
  const open = useStore(store, (s) => s.status === "open");
  const mode = useStore(store, (s) => (s.status === "open" ? s.mode : "command"));
  const pageKind = useStore(store, currentCommandPageKind);
  const popupRoot = usePopupRoot();
  const dialogLabel = mode === "quickOpen" ? m.labels.quickOpen : m.labels.command;
  const closeTransfersFocusRef = useRef(false);
  const pendingFocusRef = useRef<(() => void) | null>(null);
  const initiatingFocusRef = useRef<HTMLElement | null>(null);
  const prevOpenRef = useRef(false);
  const prevStoreRef = useRef(store);
  const activeAbortRef = useRef<AbortController | null>(null);

  const cancelInFlight = useCallback(() => {
    const controller = activeAbortRef.current;
    activeAbortRef.current = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
  }, []);

  if (open && (!prevOpenRef.current || prevStoreRef.current !== store)) {
    closeTransfersFocusRef.current = false;
    pendingFocusRef.current = null;
    takeScheduledDocumentFocus();
    cancelInFlight();
    const doc =
      inputRef.current?.ownerDocument ?? (typeof document !== "undefined" ? document : undefined);
    const active = doc?.activeElement ?? null;
    initiatingFocusRef.current =
      active !== null &&
      doc !== undefined &&
      active !== doc.body &&
      typeof (active as { focus?: unknown }).focus === "function"
        ? (active as HTMLElement)
        : null;
  }
  prevOpenRef.current = open;
  prevStoreRef.current = store;

  useEffect(() => {
    if (!open) cancelInFlight();
  }, [cancelInFlight, open]);

  useEffect(
    () => () => {
      cancelInFlight();
    },
    [cancelInFlight, store],
  );

  const lifecycle = useMemo<CommandActionLifecycle>(
    () => ({
      beginExecution() {
        cancelInFlight();
        const controller = new AbortController();
        activeAbortRef.current = controller;
        let ended = false;
        return {
          signal: controller.signal,
          abort() {
            if (ended) return;
            ended = true;
            if (activeAbortRef.current === controller) {
              activeAbortRef.current = null;
            }
            if (!controller.signal.aborted) {
              controller.abort();
            }
          },
          completeAndClose(transfersFocus, afterCloseFocus) {
            if (ended) return;
            ended = true;
            if (activeAbortRef.current === controller) {
              activeAbortRef.current = null;
            }
            closeTransfersFocusRef.current = transfersFocus;
            pendingFocusRef.current = afterCloseFocus ?? null;
          },
          settleKeepOpen() {
            if (ended) return;
            ended = true;
            if (activeAbortRef.current === controller) {
              activeAbortRef.current = null;
            }
          },
        };
      },
      cancelAll: cancelInFlight,
    }),
    [cancelInFlight],
  );

  return (
    <BaseDialog.Root
      open={open}
      onOpenChange={(next, details) => {
        if (next) return;
        if (details.reason === "escape-key" && pageKind === "sub") {
          details.cancel();
          store.popPage();
          return;
        }
        closeTransfersFocusRef.current = false;
        pendingFocusRef.current = null;
        cancelInFlight();
        store.close();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (nextOpen || store.state.status === "open") return;
        const focusAfterClose = pendingFocusRef.current;
        pendingFocusRef.current = null;
        focusAfterClose?.();
      }}
    >
      <BaseDialog.Portal container={popupRoot}>
        <BaseDialog.Backdrop {...stylex.props(styles.backdrop)} />
        <BaseDialog.Popup
          aria-modal
          aria-label={dialogLabel}
          initialFocus={inputRef}
          finalFocus={() => {
            if (closeTransfersFocusRef.current) return false;
            const target = initiatingFocusRef.current;
            return target && target.isConnected ? target : true;
          }}
          {...stylex.props(styles.popup)}
        >
          <OutsideToolbar>{open && children(lifecycle)}</OutsideToolbar>
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}

/** Pure prop-driven Command Dialog modal view (usable standalone in tests or wrapped by `EditorCommandDialog`). */
export function CommandDialogView({
  store,
  frecency,
  dataSource,
  hostActions,
  onSearchQueryChange,
}: {
  readonly store: CommandDialogStore;
  readonly frecency?: FrecencyStore;
  readonly dataSource: CommandDialogDataSource;
  readonly hostActions: CommandDialogHostActions;
  readonly onSearchQueryChange?: (parsed: ParsedCommandQuery) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <CommandDialogFrame store={store} inputRef={inputRef}>
      {(lifecycle) => (
        <CommandDialogOpenContent
          store={store}
          {...(frecency ? { frecency } : {})}
          dataSource={dataSource}
          hostActions={hostActions}
          inputRef={inputRef}
          lifecycle={lifecycle}
          {...(onSearchQueryChange ? { onSearchQueryChange } : {})}
        />
      )}
    </CommandDialogFrame>
  );
}

function EditorCommandDialogOpenBridge(
  props: EditorCommandDialogAdapterProps & {
    readonly inputRef: RefObject<HTMLInputElement | null>;
    readonly lifecycle: CommandActionLifecycle;
  },
) {
  const { dataSource, hostActions } = useEditorCommandDialogAdapter(props);
  return (
    <CommandDialogOpenContent
      store={props.store}
      {...(props.frecency ? { frecency: props.frecency } : {})}
      dataSource={dataSource}
      hostActions={hostActions}
      inputRef={props.inputRef}
      lifecycle={props.lifecycle}
    />
  );
}

function EditorCommandDialog(props: EditorCommandDialogAdapterProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <CommandDialogFrame store={props.store} inputRef={inputRef}>
      {(lifecycle) => (
        <EditorCommandDialogOpenBridge {...props} inputRef={inputRef} lifecycle={lifecycle} />
      )}
    </CommandDialogFrame>
  );
}

/**
 * Centered Carbon Craft Command Dialog (`Mod+K` command hub & `Mod+P` Quick Open).
 * Mounts heavy editor subscriptions strictly while open; supports standalone `dataSource`/`hostActions` in tests.
 */
export function CommandDialog(props: CommandDialogProps) {
  if (props.dataSource !== undefined && props.hostActions !== undefined) {
    return (
      <CommandDialogView
        store={props.store}
        {...(props.frecency ? { frecency: props.frecency } : {})}
        dataSource={props.dataSource}
        hostActions={props.hostActions}
        {...(props.onSearchQueryChange ? { onSearchQueryChange: props.onSearchQueryChange } : {})}
      />
    );
  }
  return (
    <EditorCommandDialog
      store={props.store}
      {...(props.frecency ? { frecency: props.frecency } : {})}
      {...(props.shell !== undefined ? { shell: props.shell } : {})}
      {...(props.play !== undefined ? { play: props.play } : {})}
      {...(props.services !== undefined ? { services: props.services } : {})}
      {...(props.desktopBridge !== undefined ? { desktopBridge: props.desktopBridge } : {})}
    />
  );
}
