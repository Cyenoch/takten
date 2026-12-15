import type { DataRoot, ExpectedValue } from "@takten/commands";
import type { ParamValue } from "@takten/i18n";
import {
  extractParamContract,
  isParamKindAssignable,
  parseMessage,
  previewMessage,
  validateOverlay,
  type CatalogContract,
  type MessageParamContract,
  type ParamKind,
} from "@takten/i18n/compiler";

import type { ContentTargetUsage, I18nMeta } from "../../client/api";

/** Role of a managed `.messages` file within the project's i18n configuration. */
export type CatalogFileRole =
  | { readonly kind: "source"; readonly locale: string }
  | { readonly kind: "locale"; readonly locale: string }
  | {
      readonly kind: "overlay";
      readonly target: string;
      readonly locale: string;
      readonly isSourceLocale: boolean;
    };

export interface CatalogFileTab {
  readonly file: string;
  readonly label: string;
  readonly role: CatalogFileRole;
}

export type CatalogRowStatus = "ok" | "missing" | "error";

export interface CatalogRow {
  readonly key: string;
  readonly namespace: string;
  readonly sourceText: string | undefined;
  readonly sourceContract: MessageParamContract | null;
  readonly sourceError: string | null;
  readonly currentText: string | undefined;
  readonly valueError: string | null;
  readonly status: CatalogRowStatus;
}

export type CatalogFilter = "all" | "missing" | "error" | "unused";

export interface NamespaceItem {
  /** Full dot-separated prefix (`""` for all, `"__root__"` for ungrouped keys). */
  readonly prefix: string;
  /** Segment display label (e.g. `"weapons"` for `"shop.weapons"`). */
  readonly label: string;
  /** Immediate parent prefix (`""` for top-level entries). */
  readonly parent: string;
  readonly depth: number;
  readonly count: number;
  readonly hasChildren: boolean;
}

/**
 * Explicit 4-state discriminated union for the active editing cell:
 * - `submitting` carries a monotonic `requestId` so late responses never clobber another cell
 *   and duplicate submits / target switches during in-flight I/O are rejected.
 */
export type ActiveCell =
  | { readonly kind: "idle" }
  | {
      readonly kind: "editing";
      readonly file: string;
      readonly key: string;
      readonly baseExpected: ExpectedValue;
      readonly draftText: string;
      readonly error?: string;
    }
  | {
      readonly kind: "submitting";
      readonly requestId: number;
      readonly file: string;
      readonly key: string;
      readonly baseExpected: ExpectedValue;
      readonly draftText: string;
      readonly fromConflict: boolean;
    }
  | {
      readonly kind: "conflict";
      readonly file: string;
      readonly key: string;
      readonly draftText: string;
      readonly actual: ExpectedValue;
      readonly message: string;
    };

export type ActiveCellEvent =
  | {
      readonly type: "beginEdit";
      readonly file: string;
      readonly key: string;
      readonly currentValue: string | undefined;
      readonly error?: string;
    }
  | { readonly type: "changeDraft"; readonly text: string; readonly error?: string }
  | { readonly type: "validationError"; readonly message: string }
  | { readonly type: "submitStart"; readonly requestId: number }
  | { readonly type: "submitSuccess"; readonly requestId: number }
  | {
      readonly type: "submitConflict";
      readonly requestId: number;
      readonly actual: ExpectedValue;
      readonly message: string;
    }
  | { readonly type: "submitError"; readonly requestId: number; readonly message: string }
  | { readonly type: "keepExternal" }
  | { readonly type: "cancel" }
  | { readonly type: "fileChanged" }
  | { readonly type: "keyRemoved"; readonly key: string };

export interface DataSetCommitPayload {
  readonly file: string;
  readonly path: readonly [string];
  readonly value?: string;
  readonly expected: ExpectedValue;
}

export interface KeyMutationGuard {
  readonly allowed: boolean;
  readonly overridable?: boolean;
  readonly reason?: string;
}

export type DraftTransitionDecision =
  | { readonly kind: "proceed" }
  | { readonly kind: "commit-first"; readonly key: string }
  | { readonly kind: "block"; readonly reason: string };

const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Whether `cell` carries unsaved user edits, an in-flight submission, or an unresolved conflict. */
export function isCellDirty(cell: ActiveCell): boolean {
  if (cell.kind === "idle") return false;
  if (cell.kind === "submitting" || cell.kind === "conflict") return true;
  return cell.baseExpected.kind === "absent"
    ? cell.draftText !== ""
    : cell.draftText !== cell.baseExpected.value;
}

/** Whether `cell` should defer an incoming editor page reload. */
export function hasActiveLocalDraft(cell: ActiveCell): boolean {
  return cell.kind !== "idle";
}

/**
 * Unified pre-transition guard before switching rows, clearing an entry, switching tabs,
 * or performing key mutations.
 */
export function decideDraftTransition(
  cell: ActiveCell,
  target?: { readonly file?: string; readonly key?: string },
): DraftTransitionDecision {
  if (cell.kind === "idle") return { kind: "proceed" };
  if (target && target.file === cell.file && target.key === cell.key) {
    return { kind: "proceed" };
  }
  if (cell.kind === "submitting") {
    return { kind: "block", reason: `Saving "${cell.key}"; wait for commit to finish` };
  }
  if (cell.kind === "conflict") {
    return {
      kind: "block",
      reason: `"${cell.key}" has an unresolved write conflict; choose Keep External or Overwrite first`,
    };
  }
  if (!isCellDirty(cell)) return { kind: "proceed" };
  return { kind: "commit-first", key: cell.key };
}

/** Escapes a string for use inside a CSS attribute selector `[data-catalog-key="..."]`. */
export function escapeAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Pure state transition function for `ActiveCell`. */
export function catalogCellReducer(state: ActiveCell, event: ActiveCellEvent): ActiveCell {
  switch (event.type) {
    case "beginEdit": {
      // Never drop or switch away from an in-flight save or an unresolved conflict.
      if (state.kind === "submitting" || state.kind === "conflict") return state;
      const baseExpected: ExpectedValue =
        event.currentValue === undefined
          ? { kind: "absent" }
          : { kind: "value", value: event.currentValue };
      return {
        kind: "editing",
        file: event.file,
        key: event.key,
        baseExpected,
        draftText: event.currentValue ?? "",
        ...(event.error !== undefined && { error: event.error }),
      };
    }
    case "changeDraft": {
      if (state.kind === "editing") {
        return {
          ...state,
          draftText: event.text,
          error: event.error,
        };
      }
      if (state.kind === "conflict") {
        return {
          ...state,
          draftText: event.text,
        };
      }
      return state;
    }
    case "validationError": {
      if (state.kind === "editing") {
        return { ...state, error: event.message };
      }
      if (state.kind === "conflict") {
        return { ...state, message: event.message };
      }
      return state;
    }
    case "submitStart": {
      if (state.kind === "editing") {
        return {
          kind: "submitting",
          requestId: event.requestId,
          file: state.file,
          key: state.key,
          baseExpected: state.baseExpected,
          draftText: state.draftText,
          fromConflict: false,
        };
      }
      if (state.kind === "conflict") {
        return {
          kind: "submitting",
          requestId: event.requestId,
          file: state.file,
          key: state.key,
          baseExpected: state.actual,
          draftText: state.draftText,
          fromConflict: true,
        };
      }
      // Duplicate submit while already submitting or idle is ignored.
      return state;
    }
    case "submitSuccess": {
      if (state.kind !== "submitting" || state.requestId !== event.requestId) return state;
      return { kind: "idle" };
    }
    case "submitConflict": {
      if (state.kind !== "submitting" || state.requestId !== event.requestId) return state;
      return {
        kind: "conflict",
        file: state.file,
        key: state.key,
        draftText: state.draftText,
        actual: event.actual,
        message: event.message,
      };
    }
    case "submitError": {
      if (state.kind !== "submitting" || state.requestId !== event.requestId) return state;
      if (state.fromConflict) {
        return {
          kind: "conflict",
          file: state.file,
          key: state.key,
          draftText: state.draftText,
          actual: state.baseExpected,
          message: event.message,
        };
      }
      return {
        kind: "editing",
        file: state.file,
        key: state.key,
        baseExpected: state.baseExpected,
        draftText: state.draftText,
        error: event.message,
      };
    }
    case "keepExternal":
    case "cancel": {
      if (state.kind === "submitting") return state;
      return { kind: "idle" };
    }
    case "fileChanged": {
      // Dismiss untouched drafts on file switch, but preserve in-flight submissions,
      // unresolved conflicts, and dirty drafts so pending requestId responses and unsaved
      // edits are never silently discarded.
      if (state.kind === "editing" && !isCellDirty(state)) return { kind: "idle" };
      return state;
    }
    case "keyRemoved": {
      if (state.kind === "idle" || state.key !== event.key) return state;
      if (state.kind === "submitting" || state.kind === "conflict") return state;
      if (!isCellDirty(state)) return { kind: "idle" };
      return {
        kind: "conflict",
        file: state.file,
        key: state.key,
        draftText: state.draftText,
        actual: { kind: "absent" },
        message: `Key "${state.key}" was deleted externally`,
      };
    }
  }
}

/**
 * Builds the conditional `data.set` payload for committing the active cell:
 * - Always carries `expected` (`actual` on conflict retry, `baseExpected` on initial edit), never blind overwrite.
 * - For non-source files (locales / overlays), an empty string removes the key to fall back cleanly.
 */
export function buildCommitCommand(
  cell: Extract<ActiveCell, { readonly kind: "editing" | "conflict" | "submitting" }>,
  role: CatalogFileRole,
): DataSetCommitPayload {
  const expected: ExpectedValue = cell.kind === "conflict" ? cell.actual : cell.baseExpected;
  if (role.kind !== "source" && cell.draftText === "") {
    return { file: cell.file, path: [cell.key], expected };
  }
  return { file: cell.file, path: [cell.key], value: cell.draftText, expected };
}

/**
 * Builds a conditional `data.set` payload for creating a brand-new source key.
 * Uses `expected: { kind: "absent" }` so concurrent creation of the same key raises `CONFLICT`.
 */
export function buildCreateKeyCommand(
  sourceFile: string,
  key: string,
  value: string,
): DataSetCommitPayload {
  return {
    file: sourceFile,
    path: [key],
    value,
    expected: { kind: "absent" },
  };
}

/** Formats an `ExpectedValue` for display inside inline conflict banners. */
export function formatExpectedValue(expected: ExpectedValue): string {
  if (expected.kind === "absent") return "(cleared)";
  if (typeof expected.value === "string") return expected.value;
  return JSON.stringify(expected.value);
}

/** Determines whether `file` is the base source catalog, a target locale, or a target overlay. */
export function classifyCatalogFile(file: string, meta: I18nMeta | null): CatalogFileRole | null {
  if (!meta) return null;
  if (file === meta.sourceFile) {
    return { kind: "source", locale: meta.source };
  }
  for (const locale of Object.keys(meta.files)) {
    if (meta.files[locale] === file) {
      return locale === meta.source ? { kind: "source", locale } : { kind: "locale", locale };
    }
  }
  for (const target of Object.keys(meta.targetOverlays).sort(compareKeys)) {
    const overlays = meta.targetOverlays[target]!;
    for (const locale of Object.keys(overlays).sort(compareKeys)) {
      if (overlays[locale] === file) {
        return { kind: "overlay", target, locale, isSourceLocale: locale === meta.source };
      }
    }
  }
  return null;
}

/** Lists all managed catalog tabs (source first, then target locales, then target overlays). */
export function catalogTabsOf(meta: I18nMeta | null): readonly CatalogFileTab[] {
  if (!meta) return [];
  const tabs: CatalogFileTab[] = [
    {
      file: meta.sourceFile,
      label: `${meta.source} (Source)`,
      role: { kind: "source", locale: meta.source },
    },
  ];
  for (const locale of [...meta.locales].sort(compareKeys)) {
    const file = meta.files[locale];
    if (!file || file === meta.sourceFile) continue;
    tabs.push({ file, label: locale, role: { kind: "locale", locale } });
  }
  for (const target of Object.keys(meta.targetOverlays).sort(compareKeys)) {
    const overlays = meta.targetOverlays[target]!;
    for (const locale of Object.keys(overlays).sort(compareKeys)) {
      const file = overlays[locale];
      if (!file) continue;
      tabs.push({
        file,
        label: `${locale} · ${target}`,
        role: { kind: "overlay", target, locale, isSourceLocale: locale === meta.source },
      });
    }
  }
  return tabs;
}

/** Safely reads own string entries from a `DataRoot` into a null-prototype map (`__proto__`-safe). */
export function readCatalogMap(data: DataRoot | undefined): Readonly<Record<string, string>> {
  const out = Object.create(null) as Record<string, string>;
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;
  for (const key of Object.keys(data)) {
    const val = (data as Readonly<Record<string, unknown>>)[key];
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

/** Validates a draft ICU value in real time against its file role and base source contract. */
export function validateCatalogDraft(
  draft: string,
  role: CatalogFileRole,
  sourceContract: MessageParamContract | null,
  key: string,
): string | null {
  if (role.kind === "source") {
    if (draft === "") return "Source message cannot be empty";
    try {
      parseMessage(draft);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  // In target locale or overlay files, empty string clears the entry (falls back to source/base).
  if (draft === "") return null;

  if (sourceContract === null) {
    return `Key "${key}" does not exist in source catalog`;
  }

  if (role.kind === "overlay") {
    const baseContract = Object.create(null) as Record<string, MessageParamContract>;
    baseContract[key] = sourceContract;
    const overlayObj = Object.create(null) as Record<string, string>;
    overlayObj[key] = draft;
    const issues = validateOverlay(baseContract as CatalogContract, overlayObj, {
      locale: role.locale,
      isSourceLocale: role.isSourceLocale,
    });
    return issues[0]?.message ?? null;
  }

  let ast;
  try {
    ast = parseMessage(draft);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  const transParams = extractParamContract(ast);
  for (const name of Object.keys(transParams).sort(compareKeys)) {
    const expected = transParams[name]!;
    const provided = Object.hasOwn(sourceContract, name) ? sourceContract[name] : undefined;
    if (provided === undefined) {
      return `Source message does not declare parameter "${name}"`;
    }
    if (!isParamKindAssignable(provided, expected)) {
      return `Parameter "${name}" is declared as ${provided} in source message and cannot be used as ${expected}`;
    }
  }
  return null;
}

/** Returns the full dot-separated namespace prefix before the last `.` (or `""` if key has no `.`). */
export function namespaceOfKey(key: string): string {
  const lastDot = key.lastIndexOf(".");
  return lastDot > 0 ? key.slice(0, lastDot) : "";
}

/** Whether `key` belongs to the selected namespace prefix (`""` = all, `"__root__"` = ungrouped). */
export function matchesNamespace(key: string, selectedPrefix: string): boolean {
  if (selectedPrefix === "") return true;
  if (selectedPrefix === "__root__") return namespaceOfKey(key) === "";
  return key.startsWith(`${selectedPrefix}.`);
}

/** Builds all sorted `CatalogRow` entries by merging base source keys with the active file's values. */
export function buildCatalogRows(
  sourceMap: Readonly<Record<string, string>>,
  currentMap: Readonly<Record<string, string>>,
  role: CatalogFileRole,
): readonly CatalogRow[] {
  const keys = new Set<string>([...Object.keys(sourceMap), ...Object.keys(currentMap)]);
  const rows: CatalogRow[] = [];

  for (const key of [...keys].sort(compareKeys)) {
    const sourceText = Object.hasOwn(sourceMap, key) ? sourceMap[key] : undefined;
    let sourceContract: MessageParamContract | null = null;
    let sourceError: string | null = null;
    if (sourceText !== undefined) {
      if (sourceText === "") {
        sourceError = "Source message cannot be empty";
      } else {
        try {
          sourceContract = extractParamContract(parseMessage(sourceText));
        } catch (error) {
          sourceError = error instanceof Error ? error.message : String(error);
        }
      }
    }

    const rawCurrent = Object.hasOwn(currentMap, key) ? currentMap[key] : undefined;
    // Normal locale files treat "" as untranslated (absent); overlays forbid "" on disk.
    const currentText = role.kind === "locale" && rawCurrent === "" ? undefined : rawCurrent;

    let valueError: string | null = null;
    if (role.kind === "source") {
      valueError = sourceError;
    } else if (role.kind === "overlay" && rawCurrent === "") {
      valueError = `Overlay files cannot leave key "${key}" empty`;
    } else if (currentText !== undefined) {
      valueError = validateCatalogDraft(currentText, role, sourceContract, key);
    }

    let status: CatalogRowStatus = "ok";
    if (valueError !== null || (role.kind === "source" && sourceError !== null)) {
      status = "error";
    } else if (role.kind === "locale" && currentText === undefined) {
      status = "missing";
    }

    rows.push({
      key,
      namespace: namespaceOfKey(key),
      sourceText,
      sourceContract,
      sourceError,
      currentText,
      valueError,
      status,
    });
  }

  return rows;
}

/**
 * Ensures an active editing/submitting/conflict cell on `file` stays present in the row list even
 * if the key was concurrently deleted from disk, so the user can inspect/copy/discard/recreate it.
 */
export function withRetainedActiveRow(
  rows: readonly CatalogRow[],
  activeCell: ActiveCell,
  file: string,
): readonly CatalogRow[] {
  if (activeCell.kind === "idle" || activeCell.file !== file) return rows;
  if (rows.some((r) => r.key === activeCell.key)) return rows;
  const synthetic: CatalogRow = {
    key: activeCell.key,
    namespace: namespaceOfKey(activeCell.key),
    sourceText: undefined,
    sourceContract: null,
    sourceError: null,
    currentText: undefined,
    valueError: null,
    status: "ok",
  };
  return [synthetic, ...rows];
}

/**
 * Builds a multi-level `.`-delimited namespace prefix tree in DFS preorder.
 * E.g. `"shop.weapons.sword"` and `"shop.items.potion"` yield `"shop"` → `"shop.items"`, `"shop.weapons"`.
 */
export function computeNamespaceTree(rows: readonly CatalogRow[]): readonly NamespaceItem[] {
  const counts = new Map<string, number>();
  const childrenByParent = new Map<string, Set<string>>();
  let ungrouped = 0;

  for (const row of rows) {
    const ns = row.namespace;
    if (ns === "") {
      ungrouped++;
      continue;
    }
    const segments = ns.split(".");
    let parent = "";
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg === "") continue;
      const prefix = parent === "" ? seg : `${parent}.${seg}`;
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
      let siblings = childrenByParent.get(parent);
      if (!siblings) {
        siblings = new Set();
        childrenByParent.set(parent, siblings);
      }
      siblings.add(prefix);
      parent = prefix;
    }
  }

  const items: NamespaceItem[] = [
    { prefix: "", label: "All", parent: "", depth: 0, count: rows.length, hasChildren: false },
  ];

  const visit = (parent: string, depth: number): void => {
    const children = childrenByParent.get(parent);
    if (!children) return;
    for (const prefix of [...children].sort(compareKeys)) {
      const lastDot = prefix.lastIndexOf(".");
      const label = lastDot >= 0 ? prefix.slice(lastDot + 1) : prefix;
      const hasChildren = (childrenByParent.get(prefix)?.size ?? 0) > 0;
      items.push({
        prefix,
        label,
        parent,
        depth,
        count: counts.get(prefix) ?? 0,
        hasChildren,
      });
      visit(prefix, depth + 1);
    }
  };

  visit("", 0);

  if (ungrouped > 0 && items.length > 1) {
    items.push({
      prefix: "__root__",
      label: "(Ungrouped)",
      parent: "",
      depth: 0,
      count: ungrouped,
      hasChildren: false,
    });
  }

  return items;
}

/** Filters DFS-ordered `NamespaceItem`s by omitting descendants of any collapsed prefix. */
export function visibleNamespaceItems(
  items: readonly NamespaceItem[],
  collapsed: ReadonlySet<string>,
): readonly NamespaceItem[] {
  if (collapsed.size === 0) return items;
  return items.filter((item) => {
    let parent = item.parent;
    while (parent !== "") {
      if (collapsed.has(parent)) return false;
      const dot = parent.lastIndexOf(".");
      parent = dot >= 0 ? parent.slice(0, dot) : "";
    }
    return true;
  });
}

/**
 * Returns true ONLY when code/content coverage is `"complete"` and `totalCount === 0`.
 * Never classifies unknown/stale/unavailable coverage entries as unused.
 */
export function isRowConfirmedUnused(usage: ContentTargetUsage | undefined): boolean {
  return usage !== undefined && usage.coverage === "complete" && usage.totalCount === 0;
}

export interface FilterCatalogOptions {
  readonly search: string;
  readonly filter: CatalogFilter;
  readonly namespace: string;
  readonly usageByKey?: ReadonlyMap<string, ContentTargetUsage>;
  readonly activeKey?: string | null;
}

/**
 * Filters rows by multi-level namespace, search query, and status pill while ALWAYS keeping
 * `activeKey` in the result array so the user never loses an in-progress edit when filtering.
 */
export function filterCatalogRows(
  rows: readonly CatalogRow[],
  { search, filter, namespace, usageByKey, activeKey = null }: FilterCatalogOptions,
): readonly CatalogRow[] {
  const q = search.trim().toLowerCase();
  return rows.filter((row) => {
    if (activeKey !== null && row.key === activeKey) return true;
    if (!matchesNamespace(row.key, namespace)) return false;
    if (filter === "missing" && row.status !== "missing") return false;
    if (filter === "error" && row.status !== "error") return false;
    if (filter === "unused" && !isRowConfirmedUnused(usageByKey?.get(row.key))) return false;
    if (q !== "") {
      const inKey = row.key.toLowerCase().includes(q);
      const inSource = row.sourceText?.toLowerCase().includes(q) ?? false;
      const inCurrent = row.currentText?.toLowerCase().includes(q) ?? false;
      if (!inKey && !inSource && !inCurrent) return false;
    }
    return true;
  });
}

/** Evaluates whether a source key can be deleted or renamed given its latest reference usage. */
export function guardKeyMutation(
  action: "delete" | "rename",
  usage: ContentTargetUsage | undefined,
): KeyMutationGuard {
  if (!usage) {
    return { allowed: false, reason: "Reference analysis is not ready yet" };
  }
  const codeRefs = usage.confirmedCode + usage.possibleCode;
  if (codeRefs > 0) {
    return {
      allowed: false,
      reason: `Referenced ${codeRefs} ${codeRefs === 1 ? "time" : "times"} in code; update code references manually in v1`,
    };
  }
  if (action === "delete") {
    const contentRefs = usage.sceneRefs.length + usage.dataRefs.length;
    if (contentRefs > 0) {
      return {
        allowed: false,
        reason: `Still referenced by ${contentRefs} ${contentRefs === 1 ? "scene or table entry" : "scene or table entries"}; clear references first`,
      };
    }
  }
  if (usage.coverage !== "complete") {
    if (usage.coverage === "unknown-code") {
      const label = usage.unknownReasons[0]
        ? `Unanalyzed dynamic calls (${usage.unknownReasons[0]})`
        : "Unanalyzed dynamic calls; cannot verify zero code references";
      return { allowed: false, overridable: true, reason: label };
    }
    const label =
      usage.coverage === "stale"
        ? "Syncing code references; try again shortly"
        : "LSP unavailable; cannot verify zero code references";
    return { allowed: false, reason: label };
  }
  return { allowed: true };
}

/** Produces default sample values for the bottom ICU live preview bar. */
export function defaultSampleParams(
  contract: MessageParamContract,
): Readonly<Record<string, string>> {
  const out = Object.create(null) as Record<string, string>;
  for (const name of Object.keys(contract).sort(compareKeys)) {
    const kind = contract[name]!;
    switch (kind) {
      case "number":
        out[name] = "2";
        break;
      case "date":
        out[name] = String(Date.UTC(2026, 0, 15, 14, 30));
        break;
      case "select":
        out[name] = "other";
        break;
      case "text":
        out[name] = "Example";
        break;
    }
  }
  return out;
}

/** Parses string sample inputs into typed `ParamValue` entries for `previewMessage`. */
export function parsePreviewParams(
  contract: MessageParamContract,
  rawInputs: Readonly<Record<string, string>>,
):
  | { readonly ok: true; readonly params: Readonly<Record<string, ParamValue>> }
  | { readonly ok: false; readonly error: string } {
  const params = Object.create(null) as Record<string, ParamValue>;
  for (const name of Object.keys(contract).sort(compareKeys)) {
    const kind: ParamKind = contract[name]!;
    const raw = Object.hasOwn(rawInputs, name) ? rawInputs[name]! : "";
    if (kind === "number" || kind === "date") {
      const num = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(num)) {
        return { ok: false, error: `Parameter "${name}" requires a finite number` };
      }
      if (kind === "date" && Math.abs(num) > 8.64e15) {
        return { ok: false, error: `Date parameter "${name}" is out of valid millisecond range` };
      }
      params[name] = num;
    } else {
      params[name] = raw;
    }
  }
  return { ok: true, params };
}

/** Renders a live ICU preview string using `@takten/i18n/compiler`'s `previewMessage`. */
export function renderCatalogPreview(
  text: string | undefined,
  locale: string,
  contract: MessageParamContract,
  rawInputs: Readonly<Record<string, string>>,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } {
  if (text === undefined) return { ok: true, text: "(Untranslated; falls back to source)" };
  const parsed = parsePreviewParams(contract, rawInputs);
  if (!parsed.ok) return parsed;
  try {
    return { ok: true, text: previewMessage(text, locale, parsed.params) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Summarizes filter pill counts across all rows (`unused` strictly requires `coverage === "complete"`). */
export function summarizeCatalogCounts(
  rows: readonly CatalogRow[],
  usageByKey?: ReadonlyMap<string, ContentTargetUsage>,
): {
  readonly all: number;
  readonly missing: number;
  readonly error: number;
  readonly unused: number;
} {
  let missing = 0;
  let error = 0;
  let unused = 0;
  for (const row of rows) {
    if (row.status === "missing") missing++;
    if (row.status === "error") error++;
    if (isRowConfirmedUnused(usageByKey?.get(row.key))) unused++;
  }
  return { all: rows.length, missing, error, unused };
}

export interface LocaleCompletion {
  readonly translated: number;
  readonly total: number;
  readonly percent: number;
}

/** Computes translated entry count and completion percentage against the source catalog. */
export function computeLocaleCompletion(
  sourceMap: Readonly<Record<string, string>>,
  targetMap: Readonly<Record<string, string>>,
  role: CatalogFileRole,
): LocaleCompletion {
  const keys = Object.keys(sourceMap);
  const total = keys.length;
  if (total === 0) return { translated: 0, total: 0, percent: 100 };
  let translated = 0;
  for (const key of keys) {
    if (role.kind === "source") {
      if (sourceMap[key] !== "") translated++;
    } else {
      const val = Object.hasOwn(targetMap, key) ? targetMap[key] : undefined;
      if (val !== undefined && val !== "") translated++;
    }
  }
  const percent =
    translated === total
      ? 100
      : translated === 0
        ? 0
        : Math.min(99, Math.round((translated / total) * 100));
  return { translated, total, percent };
}

/** Finds the next untranslated (`status === "missing"`) key after `currentKey`, wrapping around. */
export function findNextMissingKey(
  rows: readonly CatalogRow[],
  currentKey: string | null,
): string | null {
  if (rows.length === 0) return null;
  const startIdx = currentKey !== null ? rows.findIndex((r) => r.key === currentKey) : -1;
  for (let offset = 1; offset <= rows.length; offset++) {
    const idx = (startIdx + offset) % rows.length;
    const row = rows[idx]!;
    if (row.status === "missing") return row.key;
  }
  return null;
}

/** Returns the adjacent key in `rows` (`direction` = 1 or -1) for keyboard navigation. */
export function adjacentCatalogKey(
  rows: readonly CatalogRow[],
  currentKey: string | null,
  direction: 1 | -1,
): string | null {
  if (rows.length === 0) return null;
  if (currentKey === null) return rows[direction === 1 ? 0 : rows.length - 1]!.key;
  const idx = rows.findIndex((r) => r.key === currentKey);
  if (idx < 0) return rows[direction === 1 ? 0 : rows.length - 1]!.key;
  const nextIdx = Math.max(0, Math.min(rows.length - 1, idx + direction));
  return rows[nextIdx]!.key;
}
