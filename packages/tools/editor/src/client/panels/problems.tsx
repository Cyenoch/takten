import type { App } from "@takten/core";
import { compareKeys, type DocumentIssue, type SourceDocument } from "@takten/scene";
import * as stylex from "@stylexjs/stylex";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";
import type { ConflictPlace, DiskConflict, DiskProblem } from "@takten/session";
import type { ClientState } from "@takten/session/client";
import type { CodeDiagnostic, TsCodeRefSnapshot } from "@takten/tools-host/lsp";
import {
  type ReactElement,
  type SyntheticEvent,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  Badge,
  Button,
  Empty,
  FileIcon,
  Icon,
  IconButton,
  PanelToolbar,
  Row,
  RowButton,
  ScrollFade,
  SearchInput,
  Select,
  shared,
  Tooltip,
} from "../../ui";
import type { StyleXStyles } from "@stylexjs/stylex";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import { describePlace } from "../conflictPlaces";
import { assetNames } from "../assets/kinds";
import { useOptionalCodeBridge } from "../code/context";
import type { CodeLspBridge } from "../code/lspBridge";
import { codeDiagnostics, openCodeLocation } from "../codeIntel";
import { cellFocusFromPointer, computeCrossFileDiagnostics } from "../contentDiagnostics";
import type { ContentMeta } from "../contentState";
import type { DataFiles, EditorService, Problem } from "../editor";
import { useEditor, useExtensions, useSession } from "../hooks";
import { imports } from "../imports";
import { issuePlace, issueReason, problemPlace } from "../issues";
import { t } from "../messages";
import { missingAssets, missingInData } from "../missingAssets";
import { Store, useStore } from "../store";

const styles = stylex.create({
  panel: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 },
  bar: {
    overflowX: "auto",
    scrollbarWidth: "none",
  },
  search: { flex: "1 1 140px", minWidth: 100, maxWidth: 260 },
  severityGroup: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: 2,
    padding: 2,
    borderRadius: radius.control,
    backgroundColor: color.field,
  },
  filterBtn: { height: 22, paddingInline: space.m, gap: space.s, fontSize: size.small },
  filterErrorActive: {
    backgroundColor: color.errorSoft,
    color: { default: color.error, ":hover": color.error },
  },
  filterWarningActive: {
    backgroundColor: color.warningSoft,
    color: { default: color.warning, ":hover": color.warning },
  },
  filterCount: { color: color.muted },
  filterCountError: { color: color.error },
  filterCountWarning: { color: color.warning },
  source: { flexShrink: 0, minWidth: 112 },
  scroller: {
    flex: "1 1 0",
    minHeight: 0,
    paddingInline: space.s,
    paddingBlock: 0,
    overflow: "auto",
    scrollbarGutter: "stable",
    scrollPaddingTop: `calc(${size.row} + 2px)`,
    "--fade-top-inset": `calc(${size.row} + 1px)`,
  },
  list: { position: "relative" },
  item: { position: "absolute", top: 0, insetInline: 0 },
  groupItem: {
    zIndex: 2,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  stickyItem: {
    position: "sticky",
    top: 0,
    zIndex: 2,
    backgroundColor: color.panel,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  rowTrigger: { width: "100%" },
  groupedItem: { paddingInlineStart: 16 },
  groupRow: { gap: space.m, paddingInline: space.m },
  location: {
    flexShrink: 0,
    maxWidth: "35%",
    textAlign: "end",
    fontFamily: font.code,
    fontSize: size.small,
    color: color.muted,
  },
  arrow: {
    color: color.muted,
    transitionProperty: "transform",
    transitionDuration: motion.fast,
    transform: "none",
  },
  open: { transform: "rotate(90deg)" },
  error: { color: color.error },
  warning: { color: color.warning },
  issue: { display: "block", paddingInlineStart: 32, color: color.muted },
  conflict: { height: "auto", flexWrap: "wrap", paddingBlock: space.xs },
  file: { maxWidth: "100%", fontWeight: font.strong },
  /** One column for each side, under the buttons for all of them. */
  places: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 440px) minmax(0, 192px) minmax(0, 248px)",
    columnGap: space.m,
    height: "auto",
    paddingBlock: space.xs,
  },
  subject: { display: "flex", alignItems: "center", gap: space.l, minWidth: 0 },
  where: { justifyContent: "start", minWidth: 0, marginInlineStart: 24 },
  side: { minWidth: 0 },
  fixed: { flexShrink: 0 },
  /** Its comma belongs to the value. */
  drops: { flexShrink: 0, marginInlineStart: `calc(-1 * ${space.s})` },
  value: { fontWeight: font.strong },
  actions: { display: "flex", gap: space.s },
});

/** A prefab reports its own problems, not every document that uses it. */
export const problemsIn = (
  editor: EditorService,
  file: string,
  document: SourceDocument,
  assets: ReadonlySet<string>,
): readonly Problem[] => [
  ...editor.problemsOf(file).filter((problem) => problem.file === file),
  ...missingAssets(editor.registry, file, document, assets),
];

const EMPTY_PLUGIN_DIAGNOSTICS: readonly Problem[] = [];
const EMPTY_PLUGIN_DIAGNOSTICS_STORE = new Store<{ readonly list: readonly Problem[] }>({
  list: EMPTY_PLUGIN_DIAGNOSTICS,
});

const found = new WeakMap<
  EditorService,
  Pick<ClientState, "documents" | "data"> & {
    readonly assets: ReadonlySet<string>;
    readonly dataFiles: readonly DataFiles[];
    readonly app: App | null;
    readonly contentMeta: ContentMeta;
    readonly codeRefSnapshot: TsCodeRefSnapshot | null;
    readonly pluginDiagnostics: readonly Problem[];
    readonly problems: readonly Problem[];
  }
>();

/** Of the whole project. Computed once per version of it. */
export function allProblems(editor: EditorService): readonly Problem[] {
  const { documents, data } = editor.connection.state;
  const assets = assetNames(editor);
  const { dataFiles } = editor.extensions.state;
  const app = editor.view.state.current?.app ?? null;
  const contentMeta = editor.contentMeta.state;
  const codeRefSnapshot = editor.codeRefSnapshot.state.current;
  const pluginDiagnostics = editor.pluginDiagnostics?.state.list ?? EMPTY_PLUGIN_DIAGNOSTICS;
  const last = found.get(editor);
  if (
    last?.documents === documents &&
    last.data === data &&
    last.assets === assets &&
    last.dataFiles === dataFiles &&
    last.app === app &&
    last.contentMeta === contentMeta &&
    last.codeRefSnapshot === codeRefSnapshot &&
    last.pluginDiagnostics === pluginDiagnostics
  ) {
    return last.problems;
  }
  const dataKinds = editor.allDataKinds;
  const problems = [
    ...pluginDiagnostics,
    ...[...documents]
      .sort(([a], [b]) => compareKeys(a, b))
      .flatMap(([file, document]) => problemsIn(editor, file, document, assets)),
    ...[...data]
      .sort(([a], [b]) => compareKeys(a, b))
      .flatMap(([file, content]) => [
        ...missingInData(dataKinds, file, content, assets, documents),
        ...dataFiles
          .filter((def) => file.endsWith(def.suffix))
          .flatMap((def) => def.problems?.(file, content, app) ?? []),
      ]),
    ...computeCrossFileDiagnostics({
      documents,
      data,
      registry: editor.registry,
      meta: contentMeta,
      codeRefSnapshot,
    }),
  ];
  found.set(editor, {
    documents,
    data,
    assets,
    dataFiles,
    app,
    contentMeta,
    codeRefSnapshot,
    pluginDiagnostics,
    problems,
  });
  return problems;
}

export function useProblems(): readonly Problem[] {
  const editor = useEditor();
  useSession((state) => state.documents);
  useSession((state) => state.assets);
  useSession((state) => state.data);
  useExtensions((state) => state.dataFiles);
  useStore(editor.view, (state) => state.current);
  useStore(editor.contentMeta, (state) => state);
  useStore(editor.codeRefSnapshot, (state) => state.current);
  useStore(editor.pluginDiagnostics ?? EMPTY_PLUGIN_DIAGNOSTICS_STORE, (state) => state.list);
  return allProblems(editor);
}

export const hasNoProblems = (editor: EditorService): boolean =>
  editor.connection.state.status.conflicts.length === 0 &&
  editor.connection.state.status.diskProblems.length === 0 &&
  imports.state.refused.length === 0 &&
  codeDiagnostics.state.status !== "unavailable" &&
  codeDiagnostics.state.diagnostics.length === 0 &&
  allProblems(editor).length === 0;

function ensureVisualModeFor(codeBridge: CodeLspBridge | null): (() => void) | undefined {
  if (!codeBridge) return undefined;
  return () => {
    if (codeBridge.store.state.mode !== "visual") {
      void codeBridge.handoffCleanManagedTabs?.();
      codeBridge.store.setMode("visual");
    }
  };
}

function open(editor: EditorService, file: string, onEnsureVisualMode?: () => void): void {
  if (editor.canOpen(file)) {
    onEnsureVisualMode?.();
    editor.open(file);
  } else {
    openCodeLocation(editor, { file });
  }
}

export interface GoToProblemOptions {
  readonly onEnsureVisualMode?: () => void;
  readonly openCodeLocation?: (loc: {
    readonly file: string;
    readonly line?: number;
    readonly column?: number;
  }) => void | boolean | Promise<unknown>;
}

function isTabularDataFile(editor: EditorService, file: string): boolean {
  if (file.endsWith(".csv") || file.endsWith(".messages")) return true;
  const meta = editor.contentMeta.state;
  if (meta.tables.some((table) => table.file === file)) return true;
  const { i18n } = meta;
  if (!i18n) return false;
  if (i18n.sourceFile === file) return true;
  if (Object.values(i18n.files).includes(file)) return true;
  return Object.values(i18n.targetOverlays).some((overlays) =>
    Object.values(overlays).includes(file),
  );
}

/** Navigates directly to a scene, prefab, tabular data, or code-backed problem. */
export function goToProblem(
  editor: EditorService,
  problem: DocumentIssue,
  options: GoToProblemOptions = {},
): void | boolean | Promise<unknown> {
  const { file } = problem;
  const { onEnsureVisualMode, openCodeLocation: openCodeTarget } = options;
  const jumpCode = (loc: {
    readonly file: string;
    readonly line?: number;
    readonly column?: number;
  }): void | boolean | Promise<unknown> => {
    if (openCodeTarget) return openCodeTarget(loc);
    openCodeLocation(editor, loc);
    return true;
  };

  if (editor.connection.state.data.has(file)) {
    if (isTabularDataFile(editor, file)) {
      const cell = cellFocusFromPointer(problem.path);
      if (cell) {
        onEnsureVisualMode?.();
        editor.focusCell(file, cell.rowId, cell.column);
        return true;
      }
    }
    if (editor.canOpen(file)) {
      onEnsureVisualMode?.();
      editor.open(file);
      return true;
    }
    return jumpCode({ file });
  }
  if (editor.canOpen(file)) {
    onEnsureVisualMode?.();
    editor.open(file);
    const now = editor.document;
    if (now.kind !== "ok" || now.file !== file) return true;
    const { entity, component, field } = problemPlace(problem);
    const id = now.resolved.entities.has(entity) ? entity : now.resolved.instances.get(entity);
    if (id === undefined) return true;
    editor.showPanel("components");
    editor.goTo(
      file,
      [id],
      component === undefined ? null : { component, ...(field === undefined ? {} : { field }) },
    );
    return true;
  }
  const lineMatch = /^L(\d+)(?::(\d+))?$/.exec(problem.path);
  return jumpCode({
    file,
    ...(lineMatch ? { line: Number(lineMatch[1]), column: Number(lineMatch[2] ?? "1") } : {}),
  });
}

export function ProblemsBadge() {
  const conflicts = useSession((state) => state.status.conflicts).length;
  const onDisk = useSession((state) => state.status.diskProblems).length;
  const refused = useStore(imports, (state) => state.refused).length;
  const tsProblems = useStore(codeDiagnostics, (state) => state.diagnostics);
  const tsUnavailable = useStore(codeDiagnostics, (state) => state.status === "unavailable");
  const problems = useProblems();
  const base = conflicts + onDisk + refused;
  const errors =
    base +
    problems.filter(({ severity }) => severity === "error").length +
    tsProblems.filter(({ severity }) => severity === "error").length;
  const count = problems.length + tsProblems.length + base + (tsUnavailable ? 1 : 0);
  const tone = errors > 0 ? "error" : "warning";
  return count === 0 ? null : <Badge tone={tone}>{count}</Badge>;
}

const SIDES = ["editor", "disk"] as const;
/** The values of the editor are the person's unsaved work. */
const LOOKS = { editor: "plain", disk: "danger" } as const;

/** Values that changed both here and on disk. The choice is made by pressing the one to keep. */
function ConflictPlaces({
  conflict,
  onEnsureVisualMode,
}: {
  readonly conflict: DiskConflict;
  readonly onEnsureVisualMode?: () => void;
}) {
  const editor = useEditor();
  const { file, places } = conflict;
  const keep = (side: "disk" | "editor", of: readonly ConflictPlace[]) =>
    void editor.attempt(
      editor.connection.request({ type: "resolveConflict", file, keep: side, seen: of }),
    );
  return (
    <>
      <Row style={styles.places}>
        <span {...stylex.props(styles.subject)}>
          <Icon name="problem" style={styles.error} />
          <TruncatedText text={file} style={styles.file} />
          <span {...stylex.props(shared.muted, shared.ellipsis)}>{t.problems.sameValues}</span>
        </span>
        {places.length > 1 &&
          SIDES.map((side) => (
            <Button
              key={side}
              look={LOOKS[side]}
              style={styles.side}
              onClick={() => keep(side, places)}
            >
              {side === "disk" ? t.problems.allOf.disk(places.length) : t.problems.allOf.editor}
            </Button>
          ))}
      </Row>
      {places.map((place) => {
        const { title, entity, focus, ...texts } = describePlace(editor, file, place);
        return (
          <Row key={place.path.join("/")} style={styles.places}>
            {entity === null ? (
              <TruncatedText text={title} style={styles.where} />
            ) : (
              <OverflowTooltipButton
                look="link"
                tooltip={title}
                style={styles.where}
                onClick={() => {
                  onEnsureVisualMode?.();
                  editor.goTo(file, [entity], focus);
                }}
              >
                <span data-truncated-text={title} {...stylex.props(shared.ellipsis)}>
                  {title}
                </span>
              </OverflowTooltipButton>
            )}
            {SIDES.map((side) => {
              const drops = side === "disk" ? t.problems.dropsEdit : "";
              const label = `${t.problems.use[side]} ${texts[side]}${drops}`;
              return (
                <OverflowTooltipButton
                  key={side}
                  look={LOOKS[side]}
                  tooltip={label}
                  aria-label={`${title}: ${label}`}
                  style={styles.side}
                  onClick={() => keep(side, [place])}
                >
                  <span {...stylex.props(styles.fixed)}>{t.problems.use[side]}</span>
                  <span
                    data-truncated-text={label}
                    {...stylex.props(styles.value, shared.ellipsis, shared.number)}
                  >
                    {texts[side]}
                  </span>
                  {drops && <span {...stylex.props(styles.drops)}>{drops}</span>}
                </OverflowTooltipButton>
              );
            })}
          </Row>
        );
      })}
    </>
  );
}

/** What to do about a file that is something else on disk, e.g. a folder. */
const unreadable = ({ issues: [issue] }: DiskConflict): string | undefined =>
  (t.problems.unreadable as Readonly<Record<string, string>>)[issue?.message ?? ""];

/** One conflict entry rendered inside the virtualized problem list. */
function ConflictRow({
  conflict,
  onEnsureVisualMode,
}: {
  readonly conflict: DiskConflict;
  readonly onEnsureVisualMode?: () => void;
}) {
  const editor = useEditor();
  const codeBridge = useOptionalCodeBridge();
  const ensureVisualMode = onEnsureVisualMode ?? ensureVisualModeFor(codeBridge);
  const documents = useSession((state) => state.documents);
  const data = useSession((state) => state.data);
  const resolve = (keep: "disk" | "editor") =>
    void editor.attempt(
      editor.connection.request({
        type: "resolveConflict",
        file: conflict.file,
        keep,
        seen: conflict.version,
      }),
    );
  const { file, reason, issues, steps, places, answers } = conflict;
  const repair = unreadable(conflict);
  if (places.length > 0) {
    return (
      <ConflictPlaces
        conflict={conflict}
        {...(ensureVisualMode ? { onEnsureVisualMode: ensureVisualMode } : {})}
      />
    );
  }
  return (
    <>
      <Row style={styles.conflict}>
        <Icon name="problem" style={styles.error} />
        <TruncatedText text={file} style={styles.file} />
        <span {...stylex.props(shared.muted)}>{repair ?? t.problems.conflict[reason]}</span>
        <span {...stylex.props(styles.actions)}>
          {answers.includes("editor") && (
            <Button onClick={() => resolve("editor")}>
              {t.problems.keepEditor(documents.has(file) || data.has(file))}
            </Button>
          )}
          {answers.includes("disk") && (
            <Button look="danger" onClick={() => resolve("disk")}>
              {t.problems.keepDisk(reason !== "deleted", steps)}
            </Button>
          )}
        </span>
      </Row>
      {repair === undefined &&
        issues.map((issue) => (
          <span
            key={issue.path + issue.message}
            data-selectable="true"
            {...stylex.props(styles.issue)}
          >
            {issuePlace(editor, issue)}: {issueReason(issue)}
          </span>
        ))}
    </>
  );
}

const reasonOf = ({ reason, message }: DiskProblem): string =>
  reason === "unwritten" && message.endsWith("is read-only")
    ? t.problems.readOnly
    : t.problems[reason];

export type ProblemSeverityFilter = "all" | "error" | "warning";
export type ProblemSourceFilter = "all" | "content" | "code" | "conflict";

export interface ProblemFilter {
  readonly query: string;
  readonly severity: ProblemSeverityFilter;
  readonly source: ProblemSourceFilter;
}

export type ProblemRow =
  | { readonly kind: "conflict"; readonly key: string; readonly conflict: DiskConflict }
  | { readonly kind: "disk"; readonly key: string; readonly problem: DiskProblem }
  | {
      readonly kind: "refused";
      readonly key: string;
      readonly file: string | undefined;
      readonly message: string;
    }
  | { readonly kind: "lsp-unavailable"; readonly key: string; readonly reason: string | null }
  | { readonly kind: "ts"; readonly key: string; readonly diagnostic: CodeDiagnostic }
  | { readonly kind: "problem"; readonly key: string; readonly problem: Problem };

export type VirtualProblemItem =
  | {
      readonly kind: "group";
      readonly key: string;
      readonly file: string;
      readonly count: number;
      readonly errorCount: number;
      readonly warningCount: number;
      readonly collapsed: boolean;
    }
  | {
      readonly kind: "entry";
      readonly key: string;
      readonly grouped: boolean;
      readonly row: ProblemRow;
    };

export interface FilteredProblemsResult {
  readonly items: readonly VirtualProblemItem[];
  readonly files: readonly string[];
  readonly counts: { readonly total: number; readonly error: number; readonly warning: number };
  readonly matchedCount: number;
}

export function problemRowSeverity(row: ProblemRow): "error" | "warning" {
  switch (row.kind) {
    case "ts":
      return row.diagnostic.severity;
    case "problem":
      return row.problem.severity;
    case "lsp-unavailable":
      return "warning";
    case "conflict":
    case "disk":
    case "refused":
      return "error";
  }
}

export function problemRowSource(row: ProblemRow): Exclude<ProblemSourceFilter, "all"> {
  switch (row.kind) {
    case "conflict":
    case "disk":
      return "conflict";
    case "ts":
    case "lsp-unavailable":
      return "code";
    case "problem":
    case "refused":
      return "content";
  }
}

export function problemRowFile(row: ProblemRow): string | null {
  switch (row.kind) {
    case "conflict":
      return row.conflict.file;
    case "disk":
      return row.problem.file;
    case "refused":
      return row.file ?? null;
    case "lsp-unavailable":
      return null;
    case "ts":
      return row.diagnostic.file;
    case "problem":
      return row.problem.file;
  }
}

function problemRowSearchText(
  row: ProblemRow,
  describeProblem?: (problem: Problem) => string,
): string {
  switch (row.kind) {
    case "conflict":
      return [
        row.conflict.file,
        unreadable(row.conflict) ?? t.problems.conflict[row.conflict.reason],
        ...row.conflict.issues.map((issue) => `${issue.path} ${issueReason(issue)}`),
      ].join(" ");
    case "disk":
      return `${row.problem.file} ${reasonOf(row.problem)} ${row.problem.message}`;
    case "refused":
      return `${row.file ?? ""} ${row.message}`;
    case "lsp-unavailable":
      return `${t.problems.lspUnavailable} ${row.reason ?? ""}`;
    case "ts":
      return `${row.diagnostic.file} ${row.diagnostic.message} ${row.diagnostic.code ?? ""}`;
    case "problem":
      return describeProblem
        ? `${row.problem.file} ${describeProblem(row.problem)} ${row.problem.path} ${row.problem.message}`
        : `${row.problem.file} ${issueReason(row.problem)} ${row.problem.path} ${row.problem.message}`;
  }
}

/** Filters problems by source, search text, and severity, then groups file-scoped items with collapse support. */
export function filterAndGroupProblems(
  rows: readonly ProblemRow[],
  filter: ProblemFilter,
  collapsedFiles: ReadonlySet<string>,
  describeProblem?: (problem: Problem) => string,
): FilteredProblemsResult {
  const needle = filter.query.trim().toLowerCase();
  const baseMatched = rows.filter((row) => {
    if (filter.source !== "all" && problemRowSource(row) !== filter.source) return false;
    if (needle === "") return true;
    return problemRowSearchText(row, describeProblem).toLowerCase().includes(needle);
  });

  let error = 0;
  let warning = 0;
  for (const row of baseMatched) {
    if (problemRowSeverity(row) === "error") error += 1;
    else warning += 1;
  }

  const severityMatched =
    filter.severity === "all"
      ? baseMatched
      : baseMatched.filter((row) => problemRowSeverity(row) === filter.severity);

  const standalone: ProblemRow[] = [];
  const groups = new Map<
    string,
    { rows: ProblemRow[]; errorCount: number; warningCount: number }
  >();

  for (const row of severityMatched) {
    const file = problemRowFile(row);
    if (file === null) {
      standalone.push(row);
      continue;
    }
    let group = groups.get(file);
    if (!group) {
      group = { rows: [], errorCount: 0, warningCount: 0 };
      groups.set(file, group);
    }
    group.rows.push(row);
    if (problemRowSeverity(row) === "error") group.errorCount += 1;
    else group.warningCount += 1;
  }

  const items: VirtualProblemItem[] = standalone.map((row) => ({
    kind: "entry",
    key: row.key,
    grouped: false,
    row,
  }));

  for (const [file, group] of groups) {
    const collapsed = collapsedFiles.has(file);
    items.push({
      kind: "group",
      key: `group:${file}`,
      file,
      count: group.rows.length,
      errorCount: group.errorCount,
      warningCount: group.warningCount,
      collapsed,
    });
    if (!collapsed) {
      for (const row of group.rows) {
        items.push({ kind: "entry", key: row.key, grouped: true, row });
      }
    }
  }

  return {
    items,
    files: [...groups.keys()],
    counts: { total: baseMatched.length, error, warning },
    matchedCount: severityMatched.length,
  };
}

const SEVERITY_OPTIONS: readonly {
  readonly value: ProblemSeverityFilter;
  readonly label: string;
}[] = [
  { value: "all", label: "All" },
  { value: "error", label: "Error" },
  { value: "warning", label: "Warning" },
];

const SOURCE_ITEMS: readonly { readonly value: ProblemSourceFilter; readonly title: string }[] = [
  { value: "all", title: "All sources" },
  { value: "content", title: "Content" },
  { value: "code", title: "Code" },
  { value: "conflict", title: "Conflicts" },
];

/** Returns the index of the latest sticky group header at or before `startIndex`, or `-1`. */
export function findActiveStickyIndex(
  stickyIndices: readonly number[],
  startIndex: number,
): number {
  let active = -1;
  for (const idx of stickyIndices) {
    if (idx <= startIndex) active = idx;
    else break;
  }
  return active;
}

/** Keeps the active sticky group header mounted in the virtualized window. */
export function extractStickyRange(range: Range, stickyIndices: readonly number[]): number[] {
  const base = defaultRangeExtractor(range);
  const active = findActiveStickyIndex(stickyIndices, range.startIndex);
  if (active < 0 || base.includes(active)) return base;
  return [active, ...base];
}

/**
 * Narrows `value` to an `Element` across popped-out secondary documents where `globalThis.Element`
 * differs from the target element's `ownerDocument.defaultView.Element`.
 */
export function asElement(value: unknown, referenceNode?: Node | null): Element | null {
  if (value === null || typeof value !== "object") return null;
  const candidate = value as {
    readonly nodeType?: unknown;
    readonly ownerDocument?: Document | null;
    readonly getBoundingClientRect?: unknown;
    readonly closest?: unknown;
  };
  if (candidate.nodeType !== 1) return null;
  const win =
    candidate.ownerDocument?.defaultView ?? referenceNode?.ownerDocument?.defaultView ?? globalThis;
  const ElementCtor = (win as { readonly Element?: typeof Element }).Element ?? globalThis.Element;
  if (typeof ElementCtor === "function") {
    return value instanceof ElementCtor ? (value as Element) : null;
  }
  return typeof candidate.getBoundingClientRect === "function" &&
    typeof candidate.closest === "function"
    ? (value as Element)
    : null;
}

/**
 * Scrolls `scroller` upward if `target` sits behind a sticky header pinned at the top of `scroller`.
 * Handles focus movement (Tab / Shift+Tab / Arrow) even when `target` is already inside the scrollport.
 */
export function revealFocusedUnderSticky(scroller: HTMLElement, target: EventTarget | null): void {
  const targetEl = asElement(target, scroller);
  if (targetEl === null) return;
  if (targetEl.closest('[data-sticky-group="true"], [data-sticky-header="true"]') !== null) return;
  const scrollerRect = scroller.getBoundingClientRect();
  let stickyBottom = scrollerRect.top;
  const stickyHeaders = scroller.querySelectorAll(
    '[data-sticky-group="true"], [data-sticky-header="true"]',
  );
  for (const header of stickyHeaders) {
    if (header.contains(targetEl)) continue;
    const rect = header.getBoundingClientRect();
    if (rect.height > 0 && rect.top <= scrollerRect.top + 1 && rect.bottom > stickyBottom) {
      stickyBottom = rect.bottom;
    }
  }
  if (stickyBottom <= scrollerRect.top) return;
  const targetRect = targetEl.getBoundingClientRect();
  if (targetRect.height > 0 && targetRect.top < stickyBottom) {
    const delta = Math.ceil(stickyBottom - targetRect.top);
    scroller.scrollTop = Math.max(0, scroller.scrollTop - delta);
  }
}

const isElementOverflowing = (el: HTMLElement): boolean => el.scrollWidth > el.clientWidth;

const preventBaseHandler = (event: unknown): void => {
  (event as { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
};

function collectOverflowTexts(root: HTMLElement): readonly string[] {
  const texts: string[] = [];
  for (const node of root.querySelectorAll<HTMLElement>("[data-truncated-text]")) {
    if (isElementOverflowing(node)) {
      const full = node.dataset.truncatedText;
      if (full) texts.push(full);
    }
  }
  return texts;
}

const guardButtonOverflow = (event: SyntheticEvent<HTMLButtonElement>): void => {
  if (collectOverflowTexts(event.currentTarget).length === 0) {
    preventBaseHandler(event);
  }
};

function OverflowTooltipButton({
  tooltip,
  children,
  ...props
}: Parameters<typeof Button>[0] & { readonly tooltip: string }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const el = buttonRef.current;
    if (!el) return;
    const stopIfNotOverflowing = (event: MouseEvent) => {
      if (collectOverflowTexts(el).length === 0) {
        event.stopImmediatePropagation();
      }
    };
    el.addEventListener("mouseenter", stopIfNotOverflowing);
    return () => el.removeEventListener("mouseenter", stopIfNotOverflowing);
  }, []);
  return (
    <Tooltip text={tooltip}>
      <Button
        ref={buttonRef}
        {...props}
        onPointerEnter={guardButtonOverflow}
        onMouseEnter={guardButtonOverflow}
        onMouseMove={guardButtonOverflow}
        onFocus={guardButtonOverflow}
      >
        {children}
      </Button>
    </Tooltip>
  );
}

function TruncatedText({
  text,
  selectable = false,
  style,
}: {
  readonly text: string;
  readonly selectable?: boolean;
  readonly style?: StyleXStyles;
}) {
  const spanRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = spanRef.current;
    if (!el) return;
    // Registered in useLayoutEffect before Base UI's useEffect mouseenter listener so non-overflowing
    // spans suppress native mouseenter even during TooltipProvider's instant-transition phase.
    const stopIfNotOverflowing = (event: MouseEvent) => {
      if (!isElementOverflowing(el)) {
        event.stopImmediatePropagation();
      }
    };
    el.addEventListener("mouseenter", stopIfNotOverflowing);
    return () => el.removeEventListener("mouseenter", stopIfNotOverflowing);
  }, []);
  const guardHover = (event: SyntheticEvent<HTMLSpanElement>) => {
    if (!isElementOverflowing(event.currentTarget)) {
      preventBaseHandler(event);
    }
  };
  return (
    <Tooltip text={text}>
      <span
        ref={spanRef}
        data-truncated-text={text}
        {...(selectable ? { "data-selectable": "true" } : {})}
        onPointerEnter={guardHover}
        onMouseEnter={guardHover}
        onMouseMove={guardHover}
        onFocus={preventBaseHandler}
        {...stylex.props(shared.ellipsis, style)}
      >
        {text}
      </span>
    </Tooltip>
  );
}

function RowWithFocusTooltip({ children }: { readonly children: ReactElement }) {
  const triggerRef = useRef<HTMLDivElement>(null);
  const [focusText, setFocusText] = useState("");
  useLayoutEffect(() => {
    const el = triggerRef.current;
    if (!el) return;
    const stopHover = (event: MouseEvent) => {
      event.stopImmediatePropagation();
    };
    el.addEventListener("mouseenter", stopHover);
    return () => el.removeEventListener("mouseenter", stopHover);
  }, []);
  return (
    <Tooltip text={focusText}>
      <div
        ref={triggerRef}
        {...stylex.props(styles.rowTrigger)}
        onPointerEnter={preventBaseHandler}
        onMouseEnter={preventBaseHandler}
        onMouseMove={preventBaseHandler}
        onFocus={(event) => {
          const overflowing = collectOverflowTexts(event.currentTarget);
          if (overflowing.length === 0) {
            preventBaseHandler(event);
            return;
          }
          setFocusText(overflowing.join(" — "));
        }}
      >
        {children}
      </div>
    </Tooltip>
  );
}

/** Renders one virtualized group header or diagnostic entry row inside ProblemsPanel. */
export function ProblemVirtualRow({
  item,
  index,
  start,
  isSticky,
  measureRef,
  onToggleFile,
}: {
  readonly item: VirtualProblemItem;
  readonly index: number;
  readonly start: number;
  readonly isSticky: boolean;
  readonly measureRef?: (el: HTMLElement | null) => void;
  readonly onToggleFile: (file: string) => void;
}) {
  const editor = useEditor();
  const codeBridge = useOptionalCodeBridge();
  const ensureVisualMode = ensureVisualModeFor(codeBridge);
  if (item.kind === "group") {
    return (
      <li
        data-index={index}
        data-sticky-group={isSticky ? "true" : "false"}
        ref={measureRef}
        {...stylex.props(styles.item, styles.groupItem, isSticky && styles.stickyItem)}
        style={isSticky ? undefined : { transform: `translateY(${start}px)` }}
      >
        <RowWithFocusTooltip>
          <RowButton
            label={`${item.file} (${item.count})`}
            style={styles.groupRow}
            onPress={() => onToggleFile(item.file)}
          >
            <Icon name="chevron" size={12} style={[styles.arrow, !item.collapsed && styles.open]} />
            <FileIcon path={item.file} size={14} />
            <TruncatedText text={item.file} style={[styles.file, shared.grow]} />
            <Badge look="subtle" tone={item.errorCount > 0 ? "error" : "warning"}>
              {item.count}
            </Badge>
          </RowButton>
        </RowWithFocusTooltip>
      </li>
    );
  }
  const { row } = item;
  return (
    <li
      data-index={index}
      ref={measureRef}
      {...stylex.props(styles.item, item.grouped && styles.groupedItem)}
      style={{ transform: `translateY(${start}px)` }}
    >
      {row.kind === "conflict" ? (
        <ConflictRow
          conflict={row.conflict}
          {...(ensureVisualMode ? { onEnsureVisualMode: ensureVisualMode } : {})}
        />
      ) : row.kind === "disk" ? (
        <Row style={styles.conflict}>
          <Icon name="problem" style={styles.error} />
          <TruncatedText text={row.problem.file} style={styles.file} />
          <TruncatedText
            text={reasonOf(row.problem)}
            selectable
            style={[shared.grow, shared.muted]}
          />
        </Row>
      ) : row.kind === "refused" ? (
        row.file === undefined ? (
          <Row>
            <Icon name="problem" style={styles.error} />
            <TruncatedText text={row.message} selectable style={shared.grow} />
          </Row>
        ) : (
          <RowWithFocusTooltip>
            <RowButton onPress={() => open(editor, row.file as string, ensureVisualMode)}>
              <Icon name="problem" style={styles.error} />
              <TruncatedText text={row.message} selectable style={shared.grow} />
              <TruncatedText text={row.file} style={styles.location} />
            </RowButton>
          </RowWithFocusTooltip>
        )
      ) : row.kind === "lsp-unavailable" ? (
        <Row>
          <Icon name="problem" style={styles.warning} />
          <TruncatedText text={t.problems.lspUnavailable} selectable />
          {row.reason && (
            <TruncatedText text={row.reason} selectable style={[shared.grow, shared.muted]} />
          )}
        </Row>
      ) : row.kind === "ts" ? (
        <RowWithFocusTooltip>
          <RowButton onPress={() => openCodeLocation(editor, row.diagnostic)}>
            <Icon name="problem" style={styles[row.diagnostic.severity]} />
            <TruncatedText
              text={
                row.diagnostic.code
                  ? `${row.diagnostic.message} (${row.diagnostic.code})`
                  : row.diagnostic.message
              }
              selectable
              style={shared.grow}
            />
            <TruncatedText
              text={`${row.diagnostic.file}:${row.diagnostic.line}`}
              style={styles.location}
            />
          </RowButton>
        </RowWithFocusTooltip>
      ) : (
        <RowWithFocusTooltip>
          <RowButton
            onPress={() =>
              goToProblem(
                editor,
                row.problem,
                ensureVisualMode ? { onEnsureVisualMode: ensureVisualMode } : undefined,
              )
            }
          >
            <Icon name="problem" style={styles[row.problem.severity]} />
            <TruncatedText text={issueReason(row.problem)} selectable style={shared.grow} />
            <TruncatedText text={issuePlace(editor, row.problem)} style={styles.location} />
          </RowButton>
        </RowWithFocusTooltip>
      )}
    </li>
  );
}

export function ProblemsPanel() {
  const editor = useEditor();
  const problems = useProblems();
  const conflicts = useSession((state) => state.status.conflicts);
  const diskProblems = useSession((state) => state.status.diskProblems);
  const refused = useStore(imports, (state) => state.refused);
  const tsDiagnostics = useStore(codeDiagnostics, (state) => state.diagnostics);
  const tsStatus = useStore(codeDiagnostics, (state) => state.status);
  const tsReason = useStore(codeDiagnostics, (state) => state.reason);
  const [queryText, setQueryText] = useState("");
  const [debouncedQuery] = useDebouncedValue(queryText, { wait: 100 });
  const query = queryText === "" ? "" : debouncedQuery;
  const [severity, setSeverity] = useState<ProblemSeverityFilter>("all");
  const [source, setSource] = useState<ProblemSourceFilter>("all");
  const [collapsedFiles, setCollapsedFiles] = useState<ReadonlySet<string>>(() => new Set());

  const rows = useMemo<readonly ProblemRow[]>(
    () => [
      ...conflicts.map((conflict): ProblemRow => ({
        kind: "conflict",
        key: `conflict:${conflict.file}`,
        conflict,
      })),
      ...diskProblems.map((problem): ProblemRow => ({
        kind: "disk",
        key: `disk:${problem.file}`,
        problem,
      })),
      ...refused.map(({ file, path, message }): ProblemRow => ({
        kind: "refused",
        key: `refused:${file ?? ""}:${path}:${message}`,
        file,
        message,
      })),
      ...(tsStatus === "unavailable"
        ? [{ kind: "lsp-unavailable" as const, key: "lsp:unavailable", reason: tsReason }]
        : []),
      ...tsDiagnostics.map((diagnostic, index): ProblemRow => ({
        kind: "ts",
        key: `ts:${diagnostic.file}:${diagnostic.line}:${diagnostic.column}:${diagnostic.code ?? ""}:${index}`,
        diagnostic,
      })),
      ...problems.map((problem): ProblemRow => ({
        kind: "problem",
        key: `problem:${problem.file}:${problem.path}:${problem.message}`,
        problem,
      })),
    ],
    [conflicts, diskProblems, refused, tsStatus, tsReason, tsDiagnostics, problems],
  );

  const { items, files, counts } = useMemo(
    () =>
      filterAndGroupProblems(
        rows,
        { query, severity, source },
        collapsedFiles,
        (problem) => `${issueReason(problem)} ${issuePlace(editor, problem)}`,
      ),
    [rows, query, severity, source, collapsedFiles, editor],
  );

  const toggleFile = (file: string) =>
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(file)) next.delete(file);
      else next.add(file);
      return next;
    });

  const allCollapsed = files.length > 0 && files.every((file) => collapsedFiles.has(file));
  const toggleAllGroups = () =>
    setCollapsedFiles((prev) => {
      if (files.length === 0) return prev;
      if (allCollapsed) {
        const next = new Set(prev);
        for (const file of files) next.delete(file);
        return next;
      }
      return new Set([...prev, ...files]);
    });

  const groupIndices = useMemo(() => {
    const indices: number[] = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i]?.kind === "group") indices.push(i);
    }
    return indices;
  }, [items]);
  const activeStickyRef = useRef(-1);
  const rangeExtractor = useCallback(
    (range: Range) => {
      activeStickyRef.current = findActiveStickyIndex(groupIndices, range.startIndex);
      return extractStickyRange(range, groupIndices);
    },
    [groupIndices],
  );

  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 26,
    paddingEnd: 4,
    getItemKey: (index) => items[index]?.key ?? index,
    rangeExtractor,
    overscan: 8,
  });
  const virtualItems = items.length > 0 ? virtualizer.getVirtualItems() : [];
  const hasActiveSticky = activeStickyRef.current >= 0;

  if (rows.length === 0) return <Empty>{t.problems.empty}</Empty>;

  return (
    <div {...stylex.props(styles.panel)}>
      <PanelToolbar label="Problems toolbar" style={[shared.panelBar, styles.bar]}>
        <SearchInput
          label="Search problems"
          clearLabel={t.app.clearSearch}
          placeholder="Search problems..."
          style={styles.search}
          value={queryText}
          onChange={setQueryText}
        />
        <div {...stylex.props(styles.severityGroup)} role="group" aria-label="Severity">
          {SEVERITY_OPTIONS.map((opt) => {
            const active = severity === opt.value;
            const count =
              opt.value === "error"
                ? counts.error
                : opt.value === "warning"
                  ? counts.warning
                  : null;
            return (
              <Button
                key={opt.value}
                look="quiet"
                pressed={active}
                style={[
                  styles.filterBtn,
                  active && opt.value === "error" && styles.filterErrorActive,
                  active && opt.value === "warning" && styles.filterWarningActive,
                ]}
                onClick={() => setSeverity(opt.value)}
              >
                <span>{opt.label}</span>
                {count !== null && (
                  <span
                    {...stylex.props(
                      shared.number,
                      styles.filterCount,
                      active && opt.value === "error" && styles.filterCountError,
                      active && opt.value === "warning" && styles.filterCountWarning,
                    )}
                  >
                    {count}
                  </span>
                )}
              </Button>
            );
          })}
        </div>
        <Select
          label="Source filter"
          value={source}
          items={SOURCE_ITEMS}
          style={styles.source}
          onChange={setSource}
        />
        <IconButton
          icon={allCollapsed ? "chevron" : "down"}
          label={allCollapsed ? "Expand all" : "Collapse all"}
          disabled={files.length === 0}
          onClick={toggleAllGroups}
        />
      </PanelToolbar>
      {items.length === 0 ? (
        <Empty>No matching problems</Empty>
      ) : (
        <ScrollFade
          ref={scroller}
          axis="y"
          inset={hasActiveSticky}
          style={styles.scroller}
          onFocusCapture={(event) => revealFocusedUnderSticky(event.currentTarget, event.target)}
        >
          <ul {...stylex.props(styles.list)} style={{ height: virtualizer.getTotalSize() }}>
            {virtualItems.map((virtualRow) => {
              const item = items[virtualRow.index];
              if (!item) return null;
              return (
                <ProblemVirtualRow
                  key={virtualRow.key}
                  item={item}
                  index={virtualRow.index}
                  start={virtualRow.start}
                  isSticky={item.kind === "group" && virtualRow.index === activeStickyRef.current}
                  measureRef={virtualizer.measureElement}
                  onToggleFile={toggleFile}
                />
              );
            })}
          </ul>
        </ScrollFade>
      )}
    </div>
  );
}
