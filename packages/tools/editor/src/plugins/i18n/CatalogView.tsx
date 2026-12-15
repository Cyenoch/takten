import * as stylex from "@stylexjs/stylex";
import type { MessageParamContract, ParamKind } from "@takten/i18n/compiler";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from "react";

import {
  CoveragePopover,
  createPinnedRangeExtractor,
  locateJsonLineForKey,
  openCodeLocation,
  useContentMeta,
  useContentReferences,
  useEditor,
  useFocusedCell,
  useSession,
  useStore,
  type ContentTargetUsage,
  type I18nMeta,
} from "../../client/api";
import {
  Badge,
  Button,
  Dialog,
  Empty,
  Icon,
  IconButton,
  PanelToolbar,
  SearchInput,
  Separator,
  TextInput,
  Toolbar,
  isComposing,
  shared,
  useScrollFade,
} from "../../ui";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import { useVirtualFocusTarget } from "../../ui/useVirtualFocusTarget";
import { getCatalogDraftSession } from "./catalogDraftSession";
import {
  analyzeMessageParams,
  buildInlineMessageSegments,
  consumePendingSelection,
  extractUsedParamNames,
  insertParamAtSelection,
  insertParamIntoTextArea,
  type KeyedSelection,
  type MessageParamAnalysis,
  type MissingParamInfo,
  type TextRange,
} from "./messageParams";
import {
  adjacentCatalogKey,
  buildCatalogRows,
  catalogTabsOf,
  classifyCatalogFile,
  computeLocaleCompletion,
  computeNamespaceTree,
  defaultSampleParams,
  escapeAttrValue,
  filterCatalogRows,
  findNextMissingKey,
  formatExpectedValue,
  guardKeyMutation,
  readCatalogMap,
  renderCatalogPreview,
  summarizeCatalogCounts,
  validateCatalogDraft,
  visibleNamespaceItems,
  withRetainedActiveRow,
  type ActiveCell,
  type CatalogFileRole,
  type CatalogFilter,
  type CatalogRow,
} from "./catalogState";

const styles = stylex.create({
  root: {
    display: "flex",
    flexDirection: "column",
    width: "100%",
    height: "100%",
    minHeight: 0,
    backgroundColor: color.panel,
    color: color.ink,
    fontSize: size.text,
  },
  header: {
    flexWrap: "wrap",
    gap: space.m,
    backgroundColor: color.panel,
  },
  tabs: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    flexWrap: "wrap",
  },
  completionPct: {
    color: color.muted,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
  },
  filters: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
  },
  searchBox: {
    minWidth: 180,
    maxWidth: 280,
  },
  banner: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    paddingInline: space.xl,
    paddingBlock: space.s,
    backgroundColor: color.warningSoft,
    color: color.warning,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    fontSize: size.small,
  },
  body: {
    flexGrow: 1,
    display: "flex",
    minHeight: 0,
    overflow: "hidden",
  },
  sidebar: {
    width: 164,
    flexShrink: 0,
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    padding: space.l,
    borderInlineEndWidth: 1,
    borderInlineEndStyle: "solid",
    borderInlineEndColor: color.line,
    overflowY: "auto",
  },
  nsRow: {
    display: "flex",
    alignItems: "center",
    width: "100%",
    minHeight: size.row,
    borderRadius: radius.control,
    backgroundColor: { default: "transparent", ":hover": color.hover },
    color: color.ink,
    transitionProperty: "background-color, color",
    transitionDuration: motion.fast,
  },
  nsRowActive: {
    backgroundColor: color.accentSoft,
    color: color.accent,
  },
  nsToggle: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 18,
    height: 18,
    flexShrink: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.control,
    backgroundColor: "transparent",
    color: color.muted,
    cursor: "default",
  },
  nsSpacer: {
    width: 18,
    flexShrink: 0,
  },
  nsSelect: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.s,
    flexGrow: 1,
    minWidth: 0,
    minHeight: size.row,
    paddingInlineEnd: space.m,
    paddingBlock: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "inherit",
    fontWeight: "inherit",
    fontSize: size.small,
    textAlign: "start",
    cursor: "default",
  },
  gridWrap: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",
    minWidth: 0,
    minHeight: 0,
  },
  gridHead: {
    flexShrink: 0,
    display: "grid",
    alignItems: "center",
    gap: space.l,
    paddingInline: space.xl,
    minHeight: 30,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    color: color.muted,
    fontSize: size.small,
    fontWeight: font.strong,
    backgroundColor: color.rail,
    cursor: "default",
  },
  colsSource: {
    gridTemplateColumns: "minmax(180px, 1.1fr) 72px minmax(260px, 2.2fr) 72px",
  },
  colsTranslation: {
    gridTemplateColumns: "minmax(170px, 1fr) 68px minmax(180px, 1.2fr) minmax(240px, 1.8fr) 56px",
  },
  scroller: {
    flexGrow: 1,
    minHeight: 0,
    overflowY: "auto",
    position: "relative",
  },
  virtualCanvas: {
    width: "100%",
    position: "relative",
  },
  virtualRow: {
    position: "absolute",
    top: 0,
    left: 0,
    width: "100%",
  },
  entryRow: {
    display: "grid",
    alignItems: "start",
    gap: space.l,
    paddingInline: space.xl,
    paddingBlock: space.m,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: { default: "transparent", ":hover": color.hover },
    cursor: "default",
    transitionProperty: "background-color",
    transitionDuration: motion.fast,
  },
  entryRowSelected: {
    backgroundColor: color.accentSoft,
  },
  entryRowFocused: {
    backgroundColor: { default: color.accentSoft, ":hover": color.accentSoft },
  },
  keyCell: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    minWidth: 0,
  },
  keyLine: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
  },
  focusDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  keyName: {
    fontFamily: font.code,
    fontSize: size.small,
    color: color.ink,
    overflowWrap: "anywhere",
    userSelect: "text",
    cursor: "text",
  },
  paramToken: {
    display: "inline",
    paddingInline: 3,
    paddingBlock: 0,
    borderRadius: 4,
    fontFamily: font.code,
    fontSize: "0.92em",
    fontWeight: font.strong,
    lineHeight: "inherit",
  },
  paramTokenDeclared: {
    backgroundColor: color.accentSoft,
    color: color.accent,
    boxShadow: `inset 0 0 0 1px ${color.accent}`,
  },
  paramTokenError: {
    backgroundColor: color.error,
    color: color.panel,
  },
  searchMark: {
    backgroundColor: color.warningSoft,
    color: color.ink,
    borderRadius: 2,
    paddingBlock: 0,
  },
  searchMarkOnError: {
    backgroundColor: color.warning,
    color: color.panel,
    borderRadius: 2,
    paddingBlock: 0,
  },
  missingParamsBadge: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    marginInlineStart: space.m,
    paddingInline: space.s,
    paddingBlock: 0,
    borderRadius: radius.sm,
    backgroundColor: color.warningSoft,
    color: color.warning,
    fontFamily: font.code,
    fontSize: size.small,
    lineHeight: "1.35",
    verticalAlign: "baseline",
  },
  paramHelperBar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.xs,
    paddingTop: 2,
  },
  paramInsertChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
    height: 20,
    paddingInline: space.m,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    fontFamily: font.code,
    fontSize: size.small,
    lineHeight: "1",
    cursor: "default",
    userSelect: "none",
    transitionProperty: "background-color, border-color, color",
    transitionDuration: motion.fast,
  },
  paramInsertChipUnused: {
    borderColor: color.accent,
    backgroundColor: { default: color.accentSoft, ":hover": color.pressed },
    color: color.accent,
  },
  paramInsertChipUsed: {
    borderColor: color.line,
    backgroundColor: { default: color.field, ":hover": color.pressed },
    color: color.muted,
  },
  paramInsertKind: {
    fontFamily: font.ui,
    fontSize: 10,
  },
  refCell: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-start",
  },
  refButton: {
    height: 22,
    paddingInline: space.m,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
  },
  refWarn: {
    color: color.warning,
  },
  selectableText: {
    userSelect: "text",
    cursor: "text",
  },
  sourceText: {
    color: color.muted,
    overflowWrap: "anywhere",
    whiteSpace: "pre-wrap",
    lineHeight: "1.45",
    paddingTop: 2,
  },
  valueCell: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
    minWidth: 0,
  },
  textarea: {
    height: "auto",
    minHeight: size.control,
    paddingBlock: space.xs,
    lineHeight: "1.45",
    resize: "none",
  },
  valueRead: {
    display: "block",
    width: "100%",
    minHeight: size.control,
    paddingInline: space.m,
    paddingBlock: space.xs,
    borderRadius: radius.control,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: { default: "transparent", ":hover": color.line },
    backgroundColor: { default: "transparent", ":hover": color.field },
    color: color.ink,
    textAlign: "start",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    lineHeight: "1.45",
    cursor: "default",
    transitionProperty: "background-color, border-color",
    transitionDuration: motion.fast,
  },
  valuePlaceholder: {
    color: color.muted,
    fontStyle: "italic",
  },
  valueErrorBorder: {
    borderColor: color.error,
  },
  editActions: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
  },
  inlineError: {
    color: color.error,
    fontSize: size.small,
    overflowWrap: "anywhere",
    userSelect: "text",
  },
  conflictBox: {
    display: "flex",
    flexDirection: "column",
    gap: space.s,
    padding: space.m,
    borderRadius: radius.control,
    backgroundColor: color.warningSoft,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.warning,
    fontSize: size.small,
  },
  conflictTitle: {
    color: color.warning,
    fontWeight: font.strong,
  },
  conflictActual: {
    fontFamily: font.code,
    color: color.ink,
    overflowWrap: "anywhere",
  },
  actionsCell: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: space.xs,
  },
  previewBar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.l,
    paddingInline: space.xl,
    paddingBlock: space.m,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    backgroundColor: color.raised,
    fontSize: size.small,
  },
  previewInputs: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: space.m,
  },
  previewParam: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.xs,
  },
  previewInput: {
    width: 92,
    height: 22,
  },
  previewOutput: {
    display: "inline-flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  dialogBody: {
    display: "flex",
    flexDirection: "column",
    gap: space.l,
    padding: space.xl,
  },
  dialogField: {
    display: "flex",
    flexDirection: "column",
    gap: space.xs,
  },
  dialogLabel: {
    fontSize: size.small,
    fontWeight: font.strong,
    color: color.muted,
  },
  dialogWarning: {
    display: "flex",
    alignItems: "flex-start",
    gap: space.s,
    padding: space.m,
    borderRadius: radius.control,
    backgroundColor: color.warningSoft,
    color: color.warning,
    fontSize: size.small,
  },
  disabledActionWrap: {
    display: "inline-flex",
  },
  dialogFooter: {
    display: "flex",
    justifyContent: "flex-end",
    gap: space.m,
  },
});

const FILTER_LABELS: readonly { readonly id: CatalogFilter; readonly label: string }[] = [
  { id: "all", label: "All" },
  { id: "missing", label: "Missing" },
  { id: "error", label: "Errors" },
  { id: "unused", label: "Unused" },
];

export function CatalogView({ file: propFile }: { readonly file: string }) {
  const editor = useEditor();
  const contentMeta = useContentMeta();
  const i18nMeta = contentMeta.i18n;
  const session = useMemo(() => getCatalogDraftSession(editor), [editor]);
  const [viewedFile, setViewedFile] = useState(() => session.viewedFileFor(propFile));

  useEffect(() => {
    setViewedFile(session.viewedFileFor(propFile));
  }, [propFile, session]);

  const activeFile = useMemo(() => {
    if (!i18nMeta) return viewedFile;
    if (classifyCatalogFile(viewedFile, i18nMeta) !== null) return viewedFile;
    return propFile;
  }, [i18nMeta, propFile, viewedFile]);

  const role = useMemo(() => classifyCatalogFile(activeFile, i18nMeta), [activeFile, i18nMeta]);

  const selectCatalogFile = useCallback(
    (targetFile: string) => {
      session.setViewedFile(propFile, targetFile);
      setViewedFile(targetFile);
    },
    [propFile, session],
  );

  if (!i18nMeta || !role) {
    return (
      <div {...stylex.props(styles.root)}>
        <Empty>
          {i18nMeta === null
            ? "Loading project i18n configuration…"
            : `File "${activeFile}" is not registered in project i18n configuration`}
        </Empty>
      </div>
    );
  }

  return (
    <ManagedCatalogView
      file={activeFile}
      propFile={propFile}
      role={role}
      i18nMeta={i18nMeta}
      onSelectCatalogFile={selectCatalogFile}
    />
  );
}

function ManagedCatalogView({
  file,
  propFile,
  role,
  i18nMeta,
  onSelectCatalogFile,
}: {
  readonly file: string;
  readonly propFile: string;
  readonly role: CatalogFileRole;
  readonly i18nMeta: I18nMeta;
  onSelectCatalogFile(targetFile: string): void;
}) {
  const editor = useEditor();
  const data = useSession((state) => state.data);
  const refs = useContentReferences();
  const focusedCell = useFocusedCell();

  const tabs = useMemo(() => catalogTabsOf(i18nMeta), [i18nMeta]);

  const sourceFile = i18nMeta.sourceFile;
  const sourceMap = useMemo(() => readCatalogMap(data.get(sourceFile)), [data, sourceFile]);
  const currentMap = useMemo(() => readCatalogMap(data.get(file)), [data, file]);

  const session = useMemo(() => getCatalogDraftSession(editor), [editor]);
  const activeCell = useStore(session.store, (state) => state.activeCell);
  const createModal = useStore(session.store, (state) => state.createModal);
  const renameModal = useStore(session.store, (state) => state.renameModal);

  const baseRows = useMemo(
    () => buildCatalogRows(sourceMap, currentMap, role),
    [sourceMap, currentMap, role],
  );
  const rows = useMemo(
    () => withRetainedActiveRow(baseRows, activeCell, file),
    [baseRows, activeCell, file],
  );

  const usageByKey = useMemo(() => {
    const map = new Map<string, ContentTargetUsage>();
    for (const row of rows) {
      map.set(row.key, refs.get({ kind: "message", key: row.key }));
    }
    return map;
  }, [rows, refs]);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<CatalogFilter>("all");
  const [namespace, setNamespace] = useState("");
  const [collapsedNamespaces, setCollapsedNamespaces] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [selectedKey, setSelectedKey] = useState<string | null>(() =>
    session.activeCell.kind !== "idle" && session.activeCell.file === file
      ? session.activeCell.key
      : null,
  );
  const fileRef = useRef(file);
  fileRef.current = file;
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  const activeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pendingSelectionRef = useRef<KeyedSelection | null>(null);
  const lastSelectionRef = useRef<KeyedSelection | null>(null);
  const restoreFocusKeyRef = useRef<string | null>(null);

  // Per-row live preview sample inputs.
  const [sampleOverrides, setSampleOverrides] = useState<Readonly<Record<string, string>>>({});

  const activeKey = activeCell.kind !== "idle" && activeCell.file === file ? activeCell.key : null;
  const activeDraftText =
    activeCell.kind !== "idle" && activeCell.file === file ? activeCell.draftText : null;
  const isSubmitting = activeCell.kind === "submitting";

  useLayoutEffect(() => {
    const { nextPending, applied } = consumePendingSelection(
      pendingSelectionRef.current,
      activeKey,
      activeTextareaRef.current,
    );
    pendingSelectionRef.current = nextPending;
    if (applied) {
      lastSelectionRef.current = applied;
    }
  }, [activeKey, activeDraftText]);

  useEffect(() => {
    if (activeKey !== null) return;
    const key = restoreFocusKeyRef.current;
    if (key === null) return;
    restoreFocusKeyRef.current = null;
    const root = scrollerRef.current;
    if (!root || typeof document === "undefined") return;
    const activeEl = document.activeElement;
    if (activeEl === null || activeEl === document.body || root.contains(activeEl)) {
      const targetEl = root.querySelector<HTMLElement>(
        `[data-catalog-key="${escapeAttrValue(key)}"]`,
      );
      targetEl?.focus({ preventScroll: true });
    }
  }, [activeKey]);

  // Transition a dirty editing draft into conflict(actual: absent) if its source key was concurrently deleted.
  useEffect(() => {
    if (activeCell.kind !== "editing" || activeCell.file !== file || role.kind !== "source") {
      return;
    }
    if (!baseRows.some((r) => r.key === activeCell.key)) {
      session.dispatch({ type: "keyRemoved", key: activeCell.key });
    }
  }, [baseRows, activeCell, file, role.kind, session]);

  const counts = useMemo(
    () => summarizeCatalogCounts(baseRows, usageByKey),
    [baseRows, usageByKey],
  );
  const namespaces = useMemo(() => computeNamespaceTree(baseRows), [baseRows]);
  const visibleNamespaces = useMemo(
    () => visibleNamespaceItems(namespaces, collapsedNamespaces),
    [namespaces, collapsedNamespaces],
  );

  const toggleNamespace = useCallback((prefix: string) => {
    setCollapsedNamespaces((prev) => {
      const next = new Set(prev);
      if (next.has(prefix)) next.delete(prefix);
      else next.add(prefix);
      return next;
    });
  }, []);

  const visibleRows = useMemo(
    () =>
      filterCatalogRows(rows, {
        search,
        filter,
        namespace,
        usageByKey,
        activeKey,
      }),
    [rows, search, filter, namespace, usageByKey, activeKey],
  );

  const activeRowIndex = useMemo(
    () => (activeKey === null ? -1 : visibleRows.findIndex((r) => r.key === activeKey)),
    [visibleRows, activeKey],
  );

  const scrollerRef = useRef<HTMLDivElement>(null);
  const scrollFadeRef = useScrollFade(scrollerRef, "y");

  const rangeExtractor = useMemo(
    () => createPinnedRangeExtractor(activeRowIndex >= 0 ? activeRowIndex : null),
    [activeRowIndex],
  );

  const virtualizer = useVirtualizer({
    count: visibleRows.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => 56,
    getItemKey: (index) => visibleRows[index]?.key ?? index,
    rangeExtractor,
    overscan: 6,
  });

  const prepareCatalogFocus = useCallback(
    (target: {
      readonly key: string;
      readonly seq: number;
      readonly align?: "auto" | "center";
    }) => {
      const targetIdx = visibleRows.findIndex((r) => r.key === target.key);
      if (targetIdx < 0) return { ready: false, selector: null };
      virtualizer.scrollToIndex(targetIdx, { align: target.align ?? "center" });
      return {
        ready: true,
        selector: `[data-catalog-key="${escapeAttrValue(target.key)}"]`,
      };
    },
    [virtualizer, visibleRows],
  );

  const { requestFocus, clearFocus } = useVirtualFocusTarget<{
    readonly key: string;
    readonly seq: number;
    readonly align?: "auto" | "center";
  }>({
    scrollerRef,
    prepare: prepareCatalogFocus,
    maxAttempts: 12,
  });

  // Reset per-file selection/focus state when switching catalog files; activeCell & modals live in `session`.
  useEffect(() => {
    setSelectedKey(
      session.activeCell.kind !== "idle" && session.activeCell.file === file
        ? session.activeCell.key
        : null,
    );
    clearFocus();
    pendingSelectionRef.current = null;
    lastSelectionRef.current = null;
    restoreFocusKeyRef.current = null;
  }, [clearFocus, file, session]);

  // Phase 1 of cross-panel jump (`ProblemsPanel` / `CodeUsagesDialog` → `focusCell(file, key)`):
  // wait until the target key exists, clear filters if hidden, and queue Phase 2 on committed `visibleRows`.
  const lastFocusSeq = useRef(0);
  useEffect(() => {
    if (!focusedCell || focusedCell.seq === lastFocusSeq.current) {
      return;
    }
    if (focusedCell.file === propFile && focusedCell.file !== file) {
      onSelectCatalogFile(focusedCell.file);
      return;
    }
    if (focusedCell.file !== file) {
      return;
    }
    const targetKey = focusedCell.rowId;
    if (!targetKey || !rows.some((r) => r.key === targetKey)) return;

    lastFocusSeq.current = focusedCell.seq;
    setSelectedKey(targetKey);
    requestFocus({ key: targetKey, seq: focusedCell.seq, align: "center" });

    if (!visibleRows.some((r) => r.key === targetKey)) {
      setSearch("");
      setFilter("all");
      setNamespace("");
    }
  }, [focusedCell, file, onSelectCatalogFile, propFile, requestFocus, rows, visibleRows]);

  const commitCell = useCallback(
    async (row: CatalogRow, restoreFocus = false): Promise<boolean> => {
      const current = session.activeCell;
      if (current.kind !== "editing" && current.kind !== "conflict") return false;
      if (current.file !== file || current.key !== row.key) return false;
      if (restoreFocus) restoreFocusKeyRef.current = row.key;
      const committed = await session.commitActive(role, row.sourceContract);
      if (!committed && restoreFocus) {
        restoreFocusKeyRef.current = null;
      }
      return committed;
    },
    [file, role, session],
  );

  const ensureDraftSettled = useCallback(
    (target?: { readonly file?: string; readonly key?: string }): Promise<boolean> =>
      session.ensureDraftSettled(target),
    [session],
  );

  const startEditing = useCallback(
    async (row: CatalogRow) => {
      restoreFocusKeyRef.current = null;
      pendingSelectionRef.current = null;
      const settled = await ensureDraftSettled({ file, key: row.key });
      if (!settled || !mountedRef.current || fileRef.current !== file) return;
      const current = session.activeCell;
      if (current.kind !== "idle" && !(current.file === file && current.key === row.key)) {
        return;
      }
      setSelectedKey(row.key);
      const initialError =
        row.currentText !== undefined
          ? (validateCatalogDraft(row.currentText, role, row.sourceContract, row.key) ?? undefined)
          : undefined;
      session.dispatch({
        type: "beginEdit",
        file,
        key: row.key,
        currentValue: row.currentText,
        ...(initialError !== undefined && { error: initialError }),
      });
    },
    [ensureDraftSettled, file, role, session],
  );

  const applyDraftChange = useCallback(
    (row: CatalogRow, nextText: string, selection?: TextRange) => {
      if (session.activeCell.kind === "submitting") return;
      if (selection) {
        pendingSelectionRef.current = null;
        lastSelectionRef.current = { key: row.key, start: selection.start, end: selection.end };
      }
      if (
        (session.activeCell.kind === "editing" || session.activeCell.kind === "conflict") &&
        session.activeCell.draftText === nextText
      ) {
        return;
      }
      const err = validateCatalogDraft(nextText, role, row.sourceContract, row.key) ?? undefined;
      session.dispatch({
        type: "changeDraft",
        text: nextText,
        ...(err !== undefined && { error: err }),
      });
    },
    [role, session],
  );

  const handleInsertParam = useCallback(
    (row: CatalogRow, paramName: string) => {
      const current = session.activeCell;
      if (current.kind !== "editing" && current.kind !== "conflict") return;
      if (current.file !== file || current.key !== row.key) return;
      const textarea = activeTextareaRef.current;
      const fallback = lastSelectionRef.current?.key === row.key ? lastSelectionRef.current : null;
      const result = textarea
        ? insertParamIntoTextArea(
            textarea,
            paramName,
            (nextText) => applyDraftChange(row, nextText),
            fallback,
          )
        : (() => {
            const start = fallback?.start ?? current.draftText.length;
            const end = fallback?.end ?? start;
            const inserted = insertParamAtSelection(current.draftText, start, end, paramName);
            applyDraftChange(row, inserted.text, {
              start: inserted.caret,
              end: inserted.caret,
            });
            return inserted;
          })();

      const nextSel: KeyedSelection = { key: row.key, start: result.caret, end: result.caret };
      lastSelectionRef.current = nextSel;
      // Only defer selection sync to useLayoutEffect when draftText actually changes (a re-render occurs);
      // if draftText is unchanged, insertParamIntoTextArea already set focus and selection synchronously.
      pendingSelectionRef.current = textarea && result.text !== current.draftText ? nextSel : null;
    },
    [applyDraftChange, file, session],
  );

  const handleCancelEdit = useCallback(
    (key: string) => {
      pendingSelectionRef.current = null;
      restoreFocusKeyRef.current = key;
      session.dispatch({ type: "cancel" });
    },
    [session],
  );

  const handleKeepExternal = useCallback(
    (key: string) => {
      pendingSelectionRef.current = null;
      restoreFocusKeyRef.current = key;
      session.dispatch({ type: "keepExternal" });
    },
    [session],
  );

  const handleClearEntry = useCallback(
    async (row: CatalogRow) => {
      await session.clearEntry(file, row, role);
    },
    [file, role, session],
  );

  const handleFillFromSource = useCallback(
    async (row: CatalogRow) => {
      await session.fillFromSource(file, row, role);
    },
    [file, role, session],
  );

  const handleNextMissing = useCallback(async () => {
    const settled = await ensureDraftSettled();
    if (!settled || !mountedRef.current || fileRef.current !== file) return;
    // Re-read live catalog maps after ensureDraftSettled commits; closure rows are pre-commit.
    const liveData = editor.connection.state.data;
    const liveSourceMap = readCatalogMap(liveData.get(sourceFile));
    const liveCurrentMap = readCatalogMap(liveData.get(file));
    const liveBaseRows = buildCatalogRows(liveSourceMap, liveCurrentMap, role);
    const liveActiveCell = session.activeCell;
    const liveActiveKey =
      liveActiveCell.kind !== "idle" && liveActiveCell.file === file ? liveActiveCell.key : null;
    const liveRows = withRetainedActiveRow(liveBaseRows, liveActiveCell, file);
    const liveVisibleRows = filterCatalogRows(liveRows, {
      search,
      filter,
      namespace,
      usageByKey,
      activeKey: liveActiveKey,
    });
    let targetKey = findNextMissingKey(liveVisibleRows, selectedKey);
    if (targetKey === null && liveBaseRows.some((r) => r.status === "missing")) {
      targetKey = findNextMissingKey(liveBaseRows, selectedKey);
      if (targetKey !== null) {
        setSearch("");
        setFilter("all");
        setNamespace("");
      }
    }
    if (targetKey === null) return;
    setSelectedKey(targetKey);
    requestFocus({ key: targetKey, align: "center" });
  }, [
    editor,
    ensureDraftSettled,
    file,
    filter,
    namespace,
    requestFocus,
    role,
    search,
    selectedKey,
    session,
    sourceFile,
    usageByKey,
  ]);

  const navigateRow = useCallback(
    (direction: 1 | -1, fromKey?: string) => {
      const nextKey = adjacentCatalogKey(visibleRows, fromKey ?? selectedKey, direction);
      if (nextKey === null) return;
      setSelectedKey(nextKey);
      requestFocus({ key: nextKey, align: "auto" });
    },
    [requestFocus, selectedKey, visibleRows],
  );

  const handleSwitchTab = useCallback(
    async (targetFile: string) => {
      if (targetFile === file) return;
      const settled = await ensureDraftSettled();
      if (!settled || !mountedRef.current) return;
      onSelectCatalogFile(targetFile);
    },
    [ensureDraftSettled, file, onSelectCatalogFile],
  );

  const [deleteOverrideModal, setDeleteOverrideModal] = useState<{
    readonly key: string;
    readonly reason: string;
    readonly saving: boolean;
    readonly error: string | null;
  } | null>(null);

  const runDeleteKey = useCallback(
    async (key: string, allowIncompleteCoverage = false): Promise<boolean> => {
      const ok = await editor.attempt(
        editor.connection.run("i18n.key.delete", {
          key,
          ...(allowIncompleteCoverage ? { allowIncompleteCoverage: true } : {}),
        }),
      );
      if (ok && mountedRef.current) {
        session.dispatch({ type: "keyRemoved", key });
        setSelectedKey((prev) => (prev === key ? null : prev));
      }
      return ok;
    },
    [editor, session],
  );

  const handleDeleteKey = useCallback(
    async (key: string, overrideReason?: string) => {
      const settled = await ensureDraftSettled();
      if (!settled || !mountedRef.current) return;
      if (overrideReason !== undefined) {
        setDeleteOverrideModal({ key, reason: overrideReason, saving: false, error: null });
        return;
      }
      await runDeleteKey(key, false);
    },
    [ensureDraftSettled, runDeleteKey],
  );

  const confirmDeleteOverride = async () => {
    if (!deleteOverrideModal || deleteOverrideModal.saving) return;
    const targetKey = deleteOverrideModal.key;
    setDeleteOverrideModal((prev) => (prev ? { ...prev, saving: true, error: null } : null));
    const ok = await runDeleteKey(targetKey, true);
    if (!mountedRef.current) return;
    if (ok) {
      setDeleteOverrideModal(null);
    } else {
      setDeleteOverrideModal((prev) =>
        prev
          ? {
              ...prev,
              saving: false,
              error: `Failed to delete "${targetKey}". Check code references or file conflicts.`,
            }
          : null,
      );
    }
  };

  const createValidationError = useMemo(() => {
    const trimmed = createModal.key.trim();
    if (trimmed === "") return "Enter a message key";
    if (Object.hasOwn(sourceMap, trimmed)) return `Key "${trimmed}" already exists`;
    return validateCatalogDraft(
      createModal.text,
      { kind: "source", locale: i18nMeta.source },
      null,
      trimmed,
    );
  }, [createModal.key, createModal.text, sourceMap, i18nMeta.source]);

  const handleCreateSubmit = async () => {
    const result = await session.submitCreate(sourceFile, i18nMeta.source);
    if (result.ok && mountedRef.current) {
      setSelectedKey(result.key);
    }
  };

  const renameValidationError = useMemo(() => {
    if (renameModal.target === null) return null;
    const trimmed = renameModal.to.trim();
    if (trimmed === "") return "New key cannot be empty";
    if (trimmed === renameModal.target) return "New key matches the current key";
    if (Object.hasOwn(sourceMap, trimmed)) return `Key "${trimmed}" already exists`;
    return null;
  }, [renameModal.target, renameModal.to, sourceMap]);

  const renameTargetGuard = useMemo(
    () =>
      renameModal.target !== null
        ? guardKeyMutation("rename", usageByKey.get(renameModal.target))
        : null,
    [renameModal.target, usageByKey],
  );

  const handleRenameSubmit = async () => {
    const result = await session.submitRename(sourceFile, renameTargetGuard?.overridable === true);
    if (result.ok && mountedRef.current) {
      setSelectedKey(result.to);
    }
  };

  // Live preview for the currently selected/editing parameterized row.
  const previewRow = useMemo(() => {
    const key = activeKey ?? selectedKey;
    if (key === null) return null;
    return rows.find((r) => r.key === key) ?? null;
  }, [activeKey, selectedKey, rows]);

  const previewContract = previewRow?.sourceContract ?? null;
  const previewKey = previewRow?.key ?? null;
  useEffect(() => {
    setSampleOverrides({});
  }, [previewKey]);
  const previewParamNames = useMemo(
    () => (previewContract ? Object.keys(previewContract) : []),
    [previewContract],
  );
  const previewInputs = useMemo(() => {
    if (!previewContract) return {};
    return { ...defaultSampleParams(previewContract), ...sampleOverrides };
  }, [previewContract, sampleOverrides]);

  const previewSourceResult = useMemo(() => {
    if (!previewRow || !previewContract || previewParamNames.length === 0) return null;
    const text =
      role.kind === "source" &&
      activeCell.kind !== "idle" &&
      activeCell.file === file &&
      activeCell.key === previewRow.key
        ? activeCell.draftText
        : previewRow.sourceText;
    return renderCatalogPreview(text, i18nMeta.source, previewContract, previewInputs);
  }, [
    previewRow,
    previewContract,
    previewParamNames.length,
    role,
    activeCell,
    file,
    i18nMeta.source,
    previewInputs,
  ]);

  const previewCurrentResult = useMemo(() => {
    if (
      !previewRow ||
      !previewContract ||
      previewParamNames.length === 0 ||
      role.kind === "source"
    ) {
      return null;
    }
    const text =
      activeCell.kind !== "idle" && activeCell.file === file && activeCell.key === previewRow.key
        ? activeCell.draftText === ""
          ? undefined
          : activeCell.draftText
        : previewRow.currentText;
    return renderCatalogPreview(text, role.locale, previewContract, previewInputs);
  }, [
    previewRow,
    previewContract,
    previewParamNames.length,
    role,
    activeCell,
    file,
    previewInputs,
  ]);

  const messageUnknownReasons = useMemo(
    () => refs.unknownReasons.filter((r) => r.scope === "all" || r.scope === "messages"),
    [refs.unknownReasons],
  );

  const coverageBannerText = useMemo(() => {
    const cov = refs.messagesCoverage;
    if (cov === "complete") return null;
    if (cov === "stale")
      return "Syncing code references; delete and rename are temporarily unavailable";
    if (cov === "unavailable") return "LSP unavailable; delete and rename are disabled";
    return "Coverage incomplete (dynamic keys); delete and rename require confirmation";
  }, [refs.messagesCoverage]);

  const colsStyle = role.kind === "source" ? styles.colsSource : styles.colsTranslation;
  const selectedRow = useMemo(
    () => (selectedKey !== null ? (rows.find((r) => r.key === selectedKey) ?? null) : null),
    [rows, selectedKey],
  );
  const canFillSelected =
    role.kind !== "source" &&
    selectedRow !== null &&
    selectedRow.sourceText !== undefined &&
    selectedRow.sourceText !== "" &&
    selectedRow.currentText !== selectedRow.sourceText;

  const handleRootKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposing(event)) return;
    if (event.key === "F8" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (role.kind !== "locale" || counts.missing === 0 || isSubmitting) return;
      event.preventDefault();
      event.stopPropagation();
      void handleNextMissing();
    }
  };

  return (
    <div onKeyDown={handleRootKeyDown} {...stylex.props(styles.root)}>
      <PanelToolbar label="i18n catalog toolbar" style={styles.header}>
        <Toolbar label="Catalog files" style={styles.tabs}>
          {tabs.map((tab) => {
            const completion =
              tab.role.kind === "locale"
                ? computeLocaleCompletion(sourceMap, readCatalogMap(data.get(tab.file)), tab.role)
                : null;
            return (
              <Button
                key={tab.file}
                look="quiet"
                pressed={tab.file === file}
                disabled={isSubmitting && tab.file !== file}
                title={
                  completion
                    ? `${tab.label}: ${completion.translated} / ${completion.total} translated (${completion.percent}%)`
                    : undefined
                }
                onClick={() => void handleSwitchTab(tab.file)}
              >
                <span>{tab.label}</span>
                {completion && (
                  <span data-locale-completion={tab.file} {...stylex.props(styles.completionPct)}>
                    {completion.percent}%
                  </span>
                )}
              </Button>
            );
          })}
        </Toolbar>

        <Separator />

        <div {...stylex.props(styles.filters)}>
          {FILTER_LABELS.map((item) => (
            <Button
              key={item.id}
              look="quiet"
              pressed={filter === item.id}
              onClick={() => setFilter(item.id)}
            >
              {item.label}
              <Badge
                look="subtle"
                tone={
                  item.id === "error" && counts.error > 0
                    ? "error"
                    : item.id === "missing" && counts.missing > 0
                      ? "warning"
                      : "muted"
                }
              >
                {counts[item.id]}
              </Badge>
            </Button>
          ))}
        </div>

        <SearchInput
          label="Search messages"
          clearLabel="Clear search"
          placeholder="Search key, source, or translation…"
          value={search}
          onChange={setSearch}
          style={styles.searchBox}
        />

        {role.kind === "source" ? (
          <Button
            look="primary"
            icon="plus"
            disabled={isSubmitting || createModal.saving}
            onClick={() => {
              void ensureDraftSettled().then((settled) => {
                if (!settled || !mountedRef.current) return;
                session.openCreateModal();
              });
            }}
          >
            New Message
          </Button>
        ) : (
          <>
            {role.kind === "locale" && (
              <Button
                look="quiet"
                disabled={isSubmitting || counts.missing === 0}
                title="Jump to next untranslated entry (F8)"
                onClick={() => void handleNextMissing()}
              >
                Next Missing
              </Button>
            )}
            <Button
              look="quiet"
              disabled={!canFillSelected || isSubmitting}
              title="Copy source text into selected entry"
              onClick={() => {
                if (selectedRow) void handleFillFromSource(selectedRow);
              }}
            >
              Fill from Source
            </Button>
          </>
        )}
        <IconButton
          icon="code"
          label="View Source"
          onClick={() => {
            const key = selectedKey;
            void (async () => {
              let line: number | undefined;
              let column: number | undefined;
              if (key) {
                try {
                  const res = (await editor.service.post("/_editor/code/read", { file })) as {
                    readonly text?: string;
                  };
                  if (typeof res.text === "string") {
                    const pos = locateJsonLineForKey(res.text, key);
                    if (pos) {
                      line = pos.line;
                      column = pos.column;
                    }
                  }
                } catch {
                  // Fall back to opening file at top.
                }
              }
              openCodeLocation(editor, {
                file,
                ...(line !== undefined ? { line } : {}),
                ...(column !== undefined ? { column } : {}),
              });
            })();
          }}
        />
      </PanelToolbar>

      {coverageBannerText !== null && (
        <div role="status" {...stylex.props(styles.banner)}>
          <Icon name="problem" size={14} />
          <span {...stylex.props(shared.grow, shared.ellipsis)}>{coverageBannerText}</span>
          {messageUnknownReasons.length > 0 && (
            <CoveragePopover
              coverage={refs.messagesCoverage}
              reasons={messageUnknownReasons}
              label="Message code coverage"
            />
          )}
        </div>
      )}

      {activeCell.kind !== "idle" && activeCell.file !== file && (
        <div role="status" {...stylex.props(styles.banner)}>
          <Icon name="problem" size={14} />
          <span>
            {activeCell.kind === "submitting"
              ? `Saving "${activeCell.key}" in "${activeCell.file}"…`
              : activeCell.kind === "conflict"
                ? `Unresolved write conflict for "${activeCell.key}" in "${activeCell.file}"`
                : `Unsaved changes for "${activeCell.key}" in "${activeCell.file}"`}
          </span>
          <Button
            look="quiet"
            onClick={() =>
              classifyCatalogFile(activeCell.file, i18nMeta) !== null
                ? onSelectCatalogFile(activeCell.file)
                : editor.open(activeCell.file)
            }
          >
            Go to File
          </Button>
        </div>
      )}

      {role.kind !== "source" && (createModal.open || renameModal.target !== null) && (
        <div role="status" {...stylex.props(styles.banner)}>
          <Icon name="problem" size={14} />
          <span>
            {createModal.open
              ? createModal.error
                ? `Create message conflict in source catalog: ${createModal.error}`
                : "Pending New Message dialog in source catalog"
              : `Pending Rename Key dialog in source catalog (${renameModal.target})`}
          </span>
          <Button look="quiet" onClick={() => onSelectCatalogFile(sourceFile)}>
            Go to Source Catalog
          </Button>
        </div>
      )}

      <div {...stylex.props(styles.body)}>
        <aside aria-label="Namespaces" {...stylex.props(styles.sidebar)}>
          {visibleNamespaces.map((ns) => {
            const isCollapsed = collapsedNamespaces.has(ns.prefix);
            return (
              <div
                key={ns.prefix || "__all__"}
                style={{ paddingInlineStart: `${4 + ns.depth * 14}px` }}
                {...stylex.props(styles.nsRow, namespace === ns.prefix && styles.nsRowActive)}
              >
                {ns.hasChildren ? (
                  <button
                    type="button"
                    aria-label={isCollapsed ? `Expand ${ns.prefix}` : `Collapse ${ns.prefix}`}
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleNamespace(ns.prefix)}
                    {...stylex.props(styles.nsToggle)}
                  >
                    <Icon name={isCollapsed ? "chevron" : "down"} size={12} />
                  </button>
                ) : (
                  <span {...stylex.props(styles.nsSpacer)} />
                )}
                <button
                  type="button"
                  onClick={() => setNamespace(ns.prefix)}
                  {...stylex.props(styles.nsSelect)}
                >
                  <span {...stylex.props(shared.ellipsis)}>{ns.label}</span>
                  <span {...stylex.props(shared.number, shared.muted)}>{ns.count}</span>
                </button>
              </div>
            );
          })}
        </aside>

        <div {...stylex.props(styles.gridWrap)}>
          <div {...stylex.props(styles.gridHead, colsStyle)}>
            <span>Key</span>
            <span>Refs</span>
            {role.kind !== "source" && <span>Source ({i18nMeta.source})</span>}
            <span>
              {role.kind === "source"
                ? `Source (${role.locale})`
                : role.kind === "overlay"
                  ? `Overlay (${role.locale} · ${role.target})`
                  : `Translation (${role.locale})`}
            </span>
            <span />
          </div>

          <div
            ref={scrollFadeRef}
            onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
              const target = event.target as { closest?: (selector: string) => unknown } | null;
              if (
                target &&
                typeof target.closest === "function" &&
                target.closest('button, input, textarea, select, [contenteditable="true"]')
              ) {
                return;
              }
              if (isComposing(event) || activeKey !== null || isSubmitting) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                navigateRow(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                navigateRow(-1);
              } else if (event.key === "Enter" && selectedRow) {
                event.preventDefault();
                void startEditing(selectedRow);
              }
            }}
            {...stylex.props(styles.scroller)}
          >
            {visibleRows.length === 0 ? (
              <Empty>No matching messages</Empty>
            ) : (
              <div
                {...stylex.props(styles.virtualCanvas)}
                style={{ height: `${virtualizer.getTotalSize()}px` }}
              >
                {virtualizer.getVirtualItems().map((vItem) => {
                  const row = visibleRows[vItem.index];
                  if (!row) return null;
                  const usage = usageByKey.get(row.key);
                  const isActive =
                    activeCell.kind !== "idle" &&
                    activeCell.file === file &&
                    activeCell.key === row.key;
                  const isSelected = selectedKey === row.key;
                  const isFocused = focusedCell?.file === file && focusedCell.rowId === row.key;

                  return (
                    <div
                      key={row.key}
                      data-index={vItem.index}
                      ref={virtualizer.measureElement}
                      {...stylex.props(styles.virtualRow)}
                      style={{ transform: `translateY(${vItem.start}px)` }}
                    >
                      <CatalogEntryRow
                        row={row}
                        role={role}
                        search={search}
                        activeCell={isActive ? activeCell : null}
                        isSelected={isSelected}
                        isFocused={isFocused}
                        isSubmitting={isSubmitting}
                        usage={usage}
                        textareaRef={isActive ? activeTextareaRef : undefined}
                        onSelectRow={setSelectedKey}
                        onOpenUsages={(key) =>
                          editor.openTargetUsages({ kind: "message", key }, key)
                        }
                        onStartEdit={(targetRow) => void startEditing(targetRow)}
                        onDraftChange={applyDraftChange}
                        onSelectionTrack={(key, sel) => {
                          pendingSelectionRef.current = null;
                          lastSelectionRef.current = { key, start: sel.start, end: sel.end };
                        }}
                        onInsertParam={handleInsertParam}
                        onCommit={(targetRow, restoreFocus) =>
                          void commitCell(targetRow, restoreFocus)
                        }
                        onCancel={handleCancelEdit}
                        onKeepExternal={handleKeepExternal}
                        onOpenRename={(key) => {
                          void ensureDraftSettled().then((settled) => {
                            if (!settled || !mountedRef.current) return;
                            session.openRenameModal(key);
                          });
                        }}
                        onDeleteKey={(key, overrideReason) =>
                          void handleDeleteKey(key, overrideReason)
                        }
                        onClearEntry={(targetRow) => void handleClearEntry(targetRow)}
                        onFillFromSource={(targetRow) => void handleFillFromSource(targetRow)}
                        onNavigateRow={(direction, fromKey) => navigateRow(direction, fromKey)}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {previewRow && previewParamNames.length > 0 && previewContract && (
        <div {...stylex.props(styles.previewBar)}>
          <span>
            <span {...stylex.props(shared.muted)}>Preview </span>
            <span data-selectable="true" {...stylex.props(styles.keyName)}>
              {previewRow.key}
            </span>
          </span>
          <div {...stylex.props(styles.previewInputs)}>
            {previewParamNames.map((name) => (
              <label key={name} {...stylex.props(styles.previewParam)}>
                <span {...stylex.props(shared.muted)}>{name}=</span>
                <TextInput
                  label={`Sample parameter ${name}`}
                  value={previewInputs[name] ?? ""}
                  onChange={(val) => setSampleOverrides((prev) => ({ ...prev, [name]: val }))}
                  style={styles.previewInput}
                />
              </label>
            ))}
          </div>
          {previewSourceResult && (
            <span {...stylex.props(styles.previewOutput)}>
              <span {...stylex.props(shared.muted)}>{i18nMeta.source}: </span>
              <span
                data-selectable="true"
                {...stylex.props(
                  styles.selectableText,
                  !previewSourceResult.ok && styles.inlineError,
                )}
              >
                {previewSourceResult.ok ? previewSourceResult.text : previewSourceResult.error}
              </span>
            </span>
          )}
          {previewCurrentResult && (
            <span {...stylex.props(styles.previewOutput)}>
              <span {...stylex.props(shared.muted)}>{role.locale}: </span>
              <span
                data-selectable="true"
                {...stylex.props(
                  styles.selectableText,
                  !previewCurrentResult.ok && styles.inlineError,
                )}
              >
                {previewCurrentResult.ok ? previewCurrentResult.text : previewCurrentResult.error}
              </span>
            </span>
          )}
        </div>
      )}

      <Dialog
        label="New Message"
        titled
        open={role.kind === "source" && createModal.open}
        onClose={() => session.closeCreateModal()}
      >
        <div {...stylex.props(styles.dialogBody)}>
          <label {...stylex.props(styles.dialogField)}>
            <span {...stylex.props(styles.dialogLabel)}>Key</span>
            <TextInput
              autoFocus
              label="Key"
              placeholder="e.g. menu.play"
              disabled={createModal.saving}
              value={createModal.key}
              onChange={(val) => session.updateCreateDraft({ key: val })}
            />
          </label>
          <label {...stylex.props(styles.dialogField)}>
            <span {...stylex.props(styles.dialogLabel)}>Source text</span>
            <textarea
              aria-label="Source text"
              aria-invalid={
                createModal.error !== null ||
                (createValidationError !== null && createModal.key.trim() !== "")
              }
              disabled={createModal.saving}
              placeholder="Enter source message text (supports ICU parameters like {count, plural, one {# egg} other {# eggs}})"
              rows={3}
              value={createModal.text}
              onChange={(event) => session.updateCreateDraft({ text: event.target.value })}
              {...stylex.props(shared.field, styles.textarea)}
            />
          </label>
          {(createModal.error !== null ||
            (createValidationError !== null && createModal.key.trim() !== "")) && (
            <span role="alert" data-selectable="true" {...stylex.props(styles.inlineError)}>
              {createModal.error ?? createValidationError}
            </span>
          )}
          <div {...stylex.props(styles.dialogFooter)}>
            <Button
              look="quiet"
              disabled={createModal.saving}
              onClick={() => session.closeCreateModal()}
            >
              Cancel
            </Button>
            <Button
              look="primary"
              disabled={createModal.saving || createValidationError !== null}
              onClick={() => void handleCreateSubmit()}
            >
              {createModal.saving ? "Creating…" : "Create"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        label={`Rename Key ${renameModal.target ?? ""}`}
        titled
        open={role.kind === "source" && renameModal.target !== null}
        onClose={() => session.closeRenameModal()}
      >
        <div {...stylex.props(styles.dialogBody)}>
          {renameTargetGuard?.overridable && (
            <div role="status" {...stylex.props(styles.dialogWarning)}>
              <Icon name="problem" size={14} />
              <span>
                {renameTargetGuard.reason ?? "Code reference coverage is incomplete"}. Dynamic code
                references will not be updated automatically.
              </span>
            </div>
          )}
          <label {...stylex.props(styles.dialogField)}>
            <span {...stylex.props(styles.dialogLabel)}>New key</span>
            <TextInput
              autoFocus
              label="New message key"
              disabled={renameModal.saving}
              value={renameModal.to}
              onChange={(val) => session.updateRenameTo(val)}
              onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
                if (isComposing(event)) return;
                if (
                  event.key === "Enter" &&
                  !renameModal.saving &&
                  renameValidationError === null
                ) {
                  event.preventDefault();
                  void handleRenameSubmit();
                }
              }}
            />
          </label>
          {(renameModal.error ?? renameValidationError) && (
            <span role="alert" data-selectable="true" {...stylex.props(styles.inlineError)}>
              {renameModal.error ?? renameValidationError}
            </span>
          )}
          <div {...stylex.props(styles.dialogFooter)}>
            <Button
              look="quiet"
              disabled={renameModal.saving}
              onClick={() => session.closeRenameModal()}
            >
              Cancel
            </Button>
            <Button
              look="primary"
              disabled={renameModal.saving || renameValidationError !== null}
              onClick={() => void handleRenameSubmit()}
            >
              {renameModal.saving
                ? "Renaming…"
                : renameTargetGuard?.overridable
                  ? "Rename anyway"
                  : "Rename"}
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        label={deleteOverrideModal ? `Delete Key: ${deleteOverrideModal.key}` : "Delete Key"}
        titled
        open={role.kind === "source" && deleteOverrideModal !== null}
        onClose={() => {
          if (!deleteOverrideModal?.saving) setDeleteOverrideModal(null);
        }}
      >
        {deleteOverrideModal && (
          <div {...stylex.props(styles.dialogBody)}>
            <div role="status" {...stylex.props(styles.dialogWarning)}>
              <Icon name="problem" size={14} />
              <span>
                {deleteOverrideModal.reason}. Zero dynamic code references cannot be verified
                automatically.
              </span>
            </div>
            <span>Delete message key "{deleteOverrideModal.key}" across all locale files?</span>
            {deleteOverrideModal.error && (
              <span role="alert" data-selectable="true" {...stylex.props(styles.inlineError)}>
                {deleteOverrideModal.error}
              </span>
            )}
            <div {...stylex.props(styles.dialogFooter)}>
              <Button
                look="quiet"
                disabled={deleteOverrideModal.saving}
                onClick={() => setDeleteOverrideModal(null)}
              >
                Cancel
              </Button>
              <Button
                look="danger"
                disabled={deleteOverrideModal.saving}
                onClick={() => void confirmDeleteOverride()}
              >
                {deleteOverrideModal.saving ? "Deleting…" : "Delete anyway"}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}

/** Renders plain text with case-insensitive search match highlights. */
export function HighlightedText({
  text,
  search,
}: {
  readonly text: string;
  readonly search: string;
}) {
  const segments = buildInlineMessageSegments(text, [], search);
  return (
    <>
      {segments.map((seg, i) =>
        seg.kind === "text" && seg.highlighted ? (
          <mark key={i} {...stylex.props(styles.searchMark)}>
            {seg.text}
          </mark>
        ) : (
          <Fragment key={i}>{seg.kind === "text" ? seg.text : null}</Fragment>
        ),
      )}
    </>
  );
}

/**
 * Renders an ICU message string with inline parameter capsules (declared vs unknown/incompatible)
 * composed cleanly with search keyword highlights without dropping or shifting characters.
 */
export function HighlightedMessageText({
  text,
  search,
  analysis,
  mode = "source",
  sourceContract = null,
}: {
  readonly text: string;
  readonly search: string;
  readonly analysis?: MessageParamAnalysis;
  readonly mode?: "source" | "target";
  readonly sourceContract?: MessageParamContract | null;
}) {
  const resolved = analysis ?? analyzeMessageParams(text, { mode, sourceContract });
  const segments = buildInlineMessageSegments(text, resolved.tokens, search);
  return (
    <span data-message-text="">
      {segments.map((seg, i) => {
        if (seg.kind === "text") {
          return seg.highlighted ? (
            <mark key={i} {...stylex.props(styles.searchMark)}>
              {seg.text}
            </mark>
          ) : (
            <Fragment key={i}>{seg.text}</Fragment>
          );
        }
        const isError = seg.token.status !== "declared";
        return (
          <span
            key={i}
            title={seg.token.tooltip}
            data-param-name={seg.token.name}
            data-param-kind={seg.token.kind}
            data-param-status={seg.token.status}
            {...stylex.props(
              styles.paramToken,
              isError ? styles.paramTokenError : styles.paramTokenDeclared,
            )}
          >
            {seg.runs.map((run, j) =>
              run.highlighted ? (
                <mark
                  key={j}
                  {...stylex.props(isError ? styles.searchMarkOnError : styles.searchMark)}
                >
                  {run.text}
                </mark>
              ) : (
                <Fragment key={j}>{run.text}</Fragment>
              ),
            )}
          </span>
        );
      })}
    </span>
  );
}

/** Compact tail marker listing declared parameters omitted from a non-empty translation. */
export function MissingParamsBadge({ missing }: { readonly missing: readonly MissingParamInfo[] }) {
  if (missing.length === 0) return null;
  const namesText = missing.map((p) => `{${p.name}}`).join(" ");
  const titleText = `Missing declared parameters: ${missing.map((p) => `{${p.name}} (${p.kind})`).join(", ")}`;
  return (
    <span
      data-missing-params={missing.map((p) => p.name).join(",")}
      title={titleText}
      {...stylex.props(styles.missingParamsBadge)}
    >
      Missing {namesText}
    </span>
  );
}

/** Compact clickable parameter helper bar shown directly under the active cell editor. */
export function ParamHelperBar({
  params,
  usedParams,
  disabled = false,
  onInsert,
}: {
  readonly params: readonly (readonly [string, ParamKind])[];
  readonly usedParams: ReadonlySet<string>;
  readonly disabled?: boolean;
  readonly onInsert: (name: string) => void;
}) {
  if (params.length === 0) return null;
  return (
    <div role="toolbar" aria-label="Insert parameter" {...stylex.props(styles.paramHelperBar)}>
      {params.map(([name, kind]) => {
        const used = usedParams.has(name);
        return (
          <button
            key={name}
            type="button"
            disabled={disabled}
            data-param-insert={name}
            data-param-used={used ? "true" : "false"}
            title={`Insert {${name}} at cursor (${kind}, ${used ? "used" : "unused"})`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              onInsert(name);
            }}
            {...stylex.props(
              shared.focus,
              styles.paramInsertChip,
              used ? styles.paramInsertChipUsed : styles.paramInsertChipUnused,
            )}
          >
            <span>{`{${name}}`}</span>
            <span {...stylex.props(styles.paramInsertKind)}>{kind}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface CatalogEntryRowProps {
  readonly row: CatalogRow;
  readonly role: CatalogFileRole;
  readonly search: string;
  readonly activeCell: Exclude<ActiveCell, { readonly kind: "idle" }> | null;
  readonly isSelected: boolean;
  readonly isFocused: boolean;
  readonly isSubmitting: boolean;
  readonly usage: ContentTargetUsage | undefined;
  readonly textareaRef?: Ref<HTMLTextAreaElement> | undefined;
  onSelectRow(key: string): void;
  onOpenUsages(key: string): void;
  onStartEdit(row: CatalogRow): void;
  onDraftChange(row: CatalogRow, text: string, selection?: TextRange): void;
  onSelectionTrack(key: string, selection: TextRange): void;
  onInsertParam(row: CatalogRow, paramName: string): void;
  onCommit(row: CatalogRow, restoreFocus?: boolean): void;
  onCancel(key: string): void;
  onKeepExternal(key: string): void;
  onOpenRename(key: string): void;
  onDeleteKey(key: string, overrideReason?: string): void;
  onClearEntry(row: CatalogRow): void;
  onFillFromSource?(row: CatalogRow): void;
  onNavigateRow?(direction: 1 | -1, fromKey: string): void;
}

/** Single row in the virtualized catalog grid. */
export function CatalogEntryRow({
  row,
  role,
  search,
  activeCell,
  isSelected,
  isFocused,
  isSubmitting,
  usage,
  textareaRef,
  onSelectRow,
  onOpenUsages,
  onStartEdit,
  onDraftChange,
  onSelectionTrack,
  onInsertParam,
  onCommit,
  onCancel,
  onKeepExternal,
  onOpenRename,
  onDeleteKey,
  onClearEntry,
  onFillFromSource,
  onNavigateRow,
}: CatalogEntryRowProps) {
  const colsStyle = role.kind === "source" ? styles.colsSource : styles.colsTranslation;
  const deleteGuard = guardKeyMutation("delete", usage);
  const renameGuard = guardKeyMutation("rename", usage);
  const paramEntries = row.sourceContract ? Object.entries(row.sourceContract) : [];
  const currentAnalysis =
    row.currentText !== undefined && activeCell === null
      ? analyzeMessageParams(row.currentText, {
          mode: role.kind === "source" ? "source" : "target",
          sourceContract: row.sourceContract,
        })
      : null;

  return (
    <div
      onClick={() => onSelectRow(row.key)}
      {...stylex.props(
        styles.entryRow,
        colsStyle,
        isSelected && styles.entryRowSelected,
        isFocused && styles.entryRowFocused,
      )}
    >
      <div {...stylex.props(styles.keyCell)}>
        <div {...stylex.props(styles.keyLine)}>
          {isFocused && <span {...stylex.props(styles.focusDot)} aria-hidden />}
          <span data-selectable="true" {...stylex.props(styles.keyName)}>
            <HighlightedText text={row.key} search={search} />
          </span>
        </div>
      </div>

      <div {...stylex.props(styles.refCell)}>
        <Button
          look="quiet"
          title={
            usage && usage.coverage !== "complete"
              ? (usage.unknownReasons[0] ?? "Coverage incomplete")
              : "View all references"
          }
          style={[styles.refButton, usage && usage.coverage !== "complete" && styles.refWarn]}
          onClick={(event) => {
            event.stopPropagation();
            onOpenUsages(row.key);
          }}
        >
          {usage
            ? usage.coverage === "complete"
              ? String(usage.totalCount)
              : `${usage.totalCount} · ?`
            : "?"}
        </Button>
      </div>

      {role.kind !== "source" && (
        <div
          data-selectable={row.sourceText !== undefined ? "true" : undefined}
          {...stylex.props(
            styles.sourceText,
            row.sourceText !== undefined && styles.selectableText,
          )}
        >
          {row.sourceText !== undefined ? (
            <HighlightedMessageText
              text={row.sourceText}
              search={search}
              mode="source"
              sourceContract={row.sourceContract}
            />
          ) : (
            "(Key missing from source catalog)"
          )}
        </div>
      )}

      <div {...stylex.props(styles.valueCell)}>
        {activeCell !== null ? (
          (() => {
            const draftError =
              activeCell.kind === "editing"
                ? (activeCell.error ?? null)
                : activeCell.kind === "conflict"
                  ? validateCatalogDraft(activeCell.draftText, role, row.sourceContract, row.key)
                  : null;
            const usedInDraft =
              paramEntries.length > 0 ? extractUsedParamNames(activeCell.draftText) : null;
            return (
              <>
                <textarea
                  ref={textareaRef}
                  autoFocus
                  data-catalog-key={row.key}
                  aria-label={`Edit ${row.key}`}
                  aria-invalid={draftError !== null}
                  disabled={isSubmitting}
                  rows={Math.min(6, Math.max(1, activeCell.draftText.split("\n").length))}
                  value={activeCell.draftText}
                  onSelect={(event) => {
                    const el = event.currentTarget;
                    onSelectionTrack(row.key, {
                      start: el.selectionStart,
                      end: el.selectionEnd,
                    });
                  }}
                  onKeyUp={(event) => {
                    const el = event.currentTarget;
                    onSelectionTrack(row.key, {
                      start: el.selectionStart,
                      end: el.selectionEnd,
                    });
                  }}
                  onMouseUp={(event) => {
                    const el = event.currentTarget;
                    onSelectionTrack(row.key, {
                      start: el.selectionStart,
                      end: el.selectionEnd,
                    });
                  }}
                  onChange={(event) => {
                    const el = event.currentTarget;
                    onDraftChange(row, el.value, {
                      start: el.selectionStart,
                      end: el.selectionEnd,
                    });
                  }}
                  onKeyDown={(event: KeyboardEvent<HTMLTextAreaElement>) => {
                    if (isComposing(event)) return;
                    if (event.key === "Escape") {
                      event.preventDefault();
                      onCancel(row.key);
                    } else if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
                      event.preventDefault();
                      onCommit(row, true);
                    }
                  }}
                  {...stylex.props(shared.field, styles.textarea)}
                />

                {usedInDraft !== null && (
                  <ParamHelperBar
                    params={paramEntries}
                    usedParams={usedInDraft}
                    disabled={isSubmitting}
                    onInsert={(paramName) => onInsertParam(row, paramName)}
                  />
                )}

                {draftError !== null && (
                  <span role="alert" data-selectable="true" {...stylex.props(styles.inlineError)}>
                    {draftError}
                  </span>
                )}

                {activeCell.kind === "conflict" ? (
                  <div role="alert" {...stylex.props(styles.conflictBox)}>
                    <span {...stylex.props(styles.conflictTitle)}>
                      {activeCell.actual.kind === "absent" && role.kind === "source"
                        ? "Source key was deleted externally (draft preserved)"
                        : "Entry modified externally"}
                    </span>
                    {(() => {
                      const actualDisplay = formatExpectedValue(activeCell.actual);
                      const selectableActual =
                        activeCell.actual.kind !== "absent" && actualDisplay !== "";
                      return (
                        <span {...stylex.props(styles.conflictActual)}>
                          <span {...stylex.props(shared.muted)}>Current: </span>
                          <span
                            data-selectable={selectableActual ? "true" : undefined}
                            {...stylex.props(selectableActual && styles.selectableText)}
                          >
                            {actualDisplay}
                          </span>
                        </span>
                      );
                    })()}
                    <div {...stylex.props(styles.editActions)}>
                      <Button
                        look="plain"
                        disabled={isSubmitting}
                        onClick={() => onKeepExternal(row.key)}
                      >
                        {activeCell.actual.kind === "absent" && role.kind === "source"
                          ? "Discard Draft"
                          : "Keep External"}
                      </Button>
                      <Button
                        look="primary"
                        disabled={isSubmitting || draftError !== null}
                        onClick={() => onCommit(row, true)}
                      >
                        {activeCell.actual.kind === "absent" && role.kind === "source"
                          ? "Recreate Key"
                          : "Overwrite"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div {...stylex.props(styles.editActions)}>
                    <Button
                      look="primary"
                      disabled={isSubmitting || draftError !== null}
                      onClick={() => onCommit(row, true)}
                    >
                      {isSubmitting ? "Saving…" : "Save"}
                    </Button>
                    <Button look="quiet" disabled={isSubmitting} onClick={() => onCancel(row.key)}>
                      Cancel
                    </Button>
                  </div>
                )}
              </>
            );
          })()
        ) : (
          <>
            <div
              role="button"
              tabIndex={isSubmitting ? -1 : 0}
              aria-disabled={isSubmitting || undefined}
              data-catalog-key={row.key}
              onClick={(event) => {
                if (isSubmitting) return;
                const sel = event.currentTarget.ownerDocument.defaultView?.getSelection();
                if (sel && !sel.isCollapsed && sel.toString().length > 0) return;
                event.stopPropagation();
                onStartEdit(row);
              }}
              onKeyDown={(event) => {
                if (isSubmitting) return;
                if (event.key === "ArrowDown" && onNavigateRow) {
                  event.preventDefault();
                  event.stopPropagation();
                  onNavigateRow(1, row.key);
                  return;
                }
                if (event.key === "ArrowUp" && onNavigateRow) {
                  event.preventDefault();
                  event.stopPropagation();
                  onNavigateRow(-1, row.key);
                  return;
                }
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  event.stopPropagation();
                  onStartEdit(row);
                }
              }}
              {...stylex.props(
                shared.focus,
                styles.valueRead,
                row.currentText === undefined && styles.valuePlaceholder,
                row.valueError !== null && styles.valueErrorBorder,
              )}
            >
              {row.currentText !== undefined && currentAnalysis !== null ? (
                <>
                  <span data-selectable="true" {...stylex.props(styles.selectableText)}>
                    <HighlightedMessageText
                      text={row.currentText}
                      search={search}
                      analysis={currentAnalysis}
                    />
                  </span>
                  {role.kind !== "source" && currentAnalysis.missingParams.length > 0 && (
                    <MissingParamsBadge missing={currentAnalysis.missingParams} />
                  )}
                </>
              ) : role.kind === "overlay" ? (
                "Not overridden (uses base)"
              ) : (
                "Untranslated (falls back to source)"
              )}
            </div>
            {row.valueError !== null && (
              <span data-selectable="true" {...stylex.props(styles.inlineError)}>
                {row.valueError}
              </span>
            )}
          </>
        )}
      </div>

      <div {...stylex.props(styles.actionsCell)}>
        {role.kind === "source" ? (
          <>
            {(() => {
              const renameBlocked = !renameGuard.allowed && !renameGuard.overridable;
              const renameLabel = renameGuard.allowed
                ? "Rename key"
                : renameGuard.overridable
                  ? `Rename key (${renameGuard.reason ?? "incomplete coverage"})`
                  : (renameGuard.reason ?? "Rename unavailable");
              const btn = (
                <IconButton
                  small
                  icon="edit"
                  label={renameLabel}
                  focusableWhenDisabled={false}
                  disabled={renameBlocked || isSubmitting}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenRename(row.key);
                  }}
                />
              );
              return renameBlocked ? (
                <span title={renameLabel} {...stylex.props(styles.disabledActionWrap)}>
                  {btn}
                </span>
              ) : (
                btn
              );
            })()}
            {(() => {
              const deleteBlocked = !deleteGuard.allowed && !deleteGuard.overridable;
              const deleteLabel = deleteGuard.allowed
                ? "Delete key"
                : deleteGuard.overridable
                  ? `Delete key (${deleteGuard.reason ?? "incomplete coverage"})`
                  : (deleteGuard.reason ?? "Delete unavailable");
              const btn = (
                <IconButton
                  small
                  icon="trash"
                  label={deleteLabel}
                  focusableWhenDisabled={false}
                  disabled={deleteBlocked || isSubmitting}
                  onClick={(event) => {
                    event.stopPropagation();
                    onDeleteKey(row.key, deleteGuard.overridable ? deleteGuard.reason : undefined);
                  }}
                />
              );
              return deleteBlocked ? (
                <span title={deleteLabel} {...stylex.props(styles.disabledActionWrap)}>
                  {btn}
                </span>
              ) : (
                btn
              );
            })()}
          </>
        ) : (
          <>
            {onFillFromSource && (
              <IconButton
                small
                icon="copy"
                label="Fill from source"
                disabled={
                  row.sourceText === undefined ||
                  row.sourceText === "" ||
                  row.currentText === row.sourceText ||
                  isSubmitting
                }
                onClick={(event) => {
                  event.stopPropagation();
                  onFillFromSource(row);
                }}
              />
            )}
            <IconButton
              small
              icon="reset"
              label={
                role.kind === "overlay"
                  ? "Clear override"
                  : "Clear translation (fall back to source)"
              }
              disabled={row.currentText === undefined || isSubmitting}
              onClick={(event) => {
                event.stopPropagation();
                onClearEntry(row);
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}
