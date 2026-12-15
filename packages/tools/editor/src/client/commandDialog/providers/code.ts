import type { CodeSymbolKind, LspDocumentSymbol } from "@takten/tools-host/lsp";

import type { CodeTreeEntry } from "../../../codeRoutes";
import type { IconSource } from "../../../ui";
import {
  classifyQuickOpenEntry,
  filterQuickOpenFiles,
  isGeneratedQuickOpenPath,
  isVisualDocumentEntry,
  QUICK_OPEN_SECTION_ORDER,
  resolveQuickOpenDestination,
  type QuickOpenSectionName,
} from "../../code/quickOpenModel";
import { COMMAND_DIALOG_MESSAGES } from "../messages";
import type { ParsedCommandQuery } from "../query";
import type { CommandDialogDataSource, CommandDialogHostActions, CommandItem } from "../types";
import { runWithVisualMode } from "./documents";

const SYMBOL_KIND_ICON: Readonly<Record<CodeSymbolKind, IconSource>> = {
  component: "components",
  function: "command",
  class: "entity",
  interface: "components",
  type: "components",
  variable: "command",
  enum: "components",
  method: "command",
  property: "components",
  other: "command",
};

function lspDocSymbolIcon(kind: number): IconSource {
  switch (kind) {
    case 5: // Class
    case 23: // Struct
      return "entity";
    case 6: // Method
    case 9: // Constructor
    case 12: // Function
      return "command";
    case 7: // Property
    case 8: // Field
    case 10: // Enum
    case 11: // Interface
    case 22: // EnumMember
      return "components";
    default:
      return "code";
  }
}

function parentDirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function flattenDocSymbols(
  symbols: readonly LspDocumentSymbol[],
  out: Array<{ readonly symbol: LspDocumentSymbol; readonly container?: string }> = [],
  container?: string,
): typeof out {
  for (const sym of symbols) {
    out.push({ symbol: sym, ...(container !== undefined ? { container } : {}) });
    if (sym.children && sym.children.length > 0) {
      flattenDocSymbols(sym.children, out, sym.name);
    }
  }
  return out;
}

/** Builds the single direct `:line:col` jump item for the active code file when available. */
export function buildActiveLineJumpItem(
  activeCodeFile: string,
  line: number,
  column: number,
  actions: CommandDialogHostActions,
): CommandItem {
  const m = COMMAND_DIALOG_MESSAGES;
  return {
    id: `jump-active:${activeCodeFile}:${line}:${column}`,
    domain: "codeFile",
    title: `${activeCodeFile}:${line}:${column}`,
    subtitle: m.actions.jumpToLine,
    path: activeCodeFile,
    section: m.sections.codeFiles,
    icon: "file",
    fileIconPath: activeCodeFile,
    prefiltered: true,
    frecencyEligible: false,
    primaryAction: {
      label: m.actions.jumpToLine,
      transfersFocus: true,
      run: (ctx) =>
        actions.openCodeLocation(
          { file: activeCodeFile, line, column },
          ctx?.signal ? { signal: ctx.signal } : undefined,
        ),
    },
    secondaryAction: {
      label: m.actions.openExternal,
      run: (ctx) =>
        actions.openCodeLocation(
          { file: activeCodeFile, line, column },
          { external: true, ...(ctx?.signal ? { signal: ctx.signal } : {}) },
        ),
    },
  };
}

export interface PreparedCodeFileCandidates {
  readonly safeFiles: readonly CodeTreeEntry[];
  readonly openTabSet: ReadonlySet<string>;
}

/** Filters and orders safe project code files + open tabs once per tree/tab snapshot (S4). */
export function prepareCodeFileCandidates(
  source: Pick<CommandDialogDataSource, "codeTree" | "codeTabs" | "activeCodeFile"> & {
    readonly visualTabs?: CommandDialogDataSource["visualTabs"];
  },
): PreparedCodeFileCandidates {
  const mergedOpenTabs = new Set<string>();
  for (const tab of source.codeTabs) mergedOpenTabs.add(tab.file);
  for (const vtab of source.visualTabs ?? []) mergedOpenTabs.add(vtab.file);
  const openTabFiles = [...mergedOpenTabs];
  const safeFiles = filterQuickOpenFiles(source.codeTree, "", {
    openTabs: openTabFiles,
    activeFile: source.activeCodeFile,
    excludeAssets: true,
    limit: Math.max(80, source.codeTree.length),
  });
  return { safeFiles, openTabSet: mergedOpenTabs };
}

function quickOpenSectionTitle(section: QuickOpenSectionName): string {
  const s = COMMAND_DIALOG_MESSAGES.sections;
  switch (section) {
    case "Open":
      return s.openTabs;
    case "Scenes":
      return s.scenes;
    case "Prefabs":
      return s.prefabs;
    case "Data":
      return s.tables;
    case "Source":
      return s.codeFiles;
    case "Assets":
      return s.otherAssets;
  }
}

function resolveCanOpenVisual(
  source: Partial<Pick<CommandDialogDataSource, "canOpenVisual" | "documents" | "fileKinds">>,
): (path: string) => boolean {
  if (source.canOpenVisual) return source.canOpenVisual;
  return (path: string) =>
    Boolean(source.documents?.has(path)) ||
    Boolean(
      source.fileKinds?.some((kind) => {
        if (!kind.view) return false;
        return typeof kind.files === "string" ? path.endsWith(kind.files) : kind.files.test(path);
      }),
    );
}

/** Materializes `CommandItem` rows from prefiltered safe code file candidates, optionally with `:line:col` targets. */
export function materializeCodeFileItems(
  prepared: PreparedCodeFileCandidates,
  source: Pick<CommandDialogDataSource, "activeCodeFile" | "codeTreeError"> &
    Partial<Pick<CommandDialogDataSource, "canOpenVisual" | "documents" | "fileKinds">>,
  actions: CommandDialogHostActions,
  coords?: { readonly line: number; readonly column: number },
  options?: { readonly groupByQuickOpenSection?: boolean },
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = [];
  const line = coords?.line;
  const column = coords?.column ?? 1;
  const { safeFiles, openTabSet } = prepared;
  const canOpenVisual = resolveCanOpenVisual(source);
  const groupByQuickOpenSection = options?.groupByQuickOpenSection === true;

  if (safeFiles.length === 0 && source.codeTreeError) {
    items.push({
      id: "code:retry-tree",
      domain: "codeFile",
      title: m.empty.codeTreeError,
      subtitle: m.empty.retryLoadTree,
      section: m.sections.codeFiles,
      icon: "problem",
      badge: m.actions.retry,
      badgeTone: "warning",
      prefiltered: true,
      frecencyEligible: false,
      primaryAction: {
        label: m.actions.retry,
        keepOpenOnSuccess: true,
        run: () => actions.retryLoadCodeTree?.(),
      },
    });
    return items;
  }

  const buckets = groupByQuickOpenSection
    ? new Map<QuickOpenSectionName, CommandItem[]>(
        QUICK_OPEN_SECTION_ORDER.map((name) => [name, []]),
      )
    : null;

  for (const entry of safeFiles) {
    const dir = parentDirOf(entry.path);
    const loc = line !== undefined ? { file: entry.path, line, column } : { file: entry.path };
    const subtitle =
      line !== undefined ? `${dir !== "" ? `${dir} · ` : ""}:${line}:${column}` : dir || undefined;
    const isCurrent = entry.path === source.activeCodeFile;
    const isOpen = openTabSet.has(entry.path);
    const { category, icon } = classifyQuickOpenEntry(entry);
    const destination = resolveQuickOpenDestination(entry, {
      canOpenVisual,
      hasLineTarget: line !== undefined,
    });
    const visualDefault =
      destination === "visual" && line === undefined && isVisualDocumentEntry(entry, canOpenVisual);
    const quickOpenBucket: QuickOpenSectionName = isOpen ? "Open" : category;
    const section = groupByQuickOpenSection
      ? quickOpenSectionTitle(quickOpenBucket)
      : m.sections.codeFiles;

    const item: CommandItem = {
      id: `codefile:${entry.path}`,
      domain: "codeFile",
      title: entry.name,
      ...(subtitle !== undefined ? { subtitle } : {}),
      path: entry.path,
      keywords: `${entry.path} code file`,
      section,
      ...(isGeneratedQuickOpenPath(entry.path) && { generated: true }),
      ...(isOpen && { openTab: true }),
      icon,
      fileIconPath: entry.path,
      ...(isCurrent
        ? { badge: m.badges.current, badgeTone: "accent" as const }
        : isOpen
          ? { badge: m.badges.open, badgeTone: "neutral" as const }
          : {}),
      ...(visualDefault
        ? {
            quickOpenSourcePath: entry.path,
            primaryAction: {
              label: m.actions.openVisual,
              transfersFocus: true,
              run: (ctx) =>
                runWithVisualMode(actions, () =>
                  actions.openDocument(
                    entry.path,
                    ctx?.signal ? { signal: ctx.signal } : undefined,
                  ),
                ),
            },
            secondaryAction: {
              label: m.actions.viewSource,
              transfersFocus: true,
              run: (ctx) =>
                actions.openCodeLocation(
                  { file: entry.path },
                  ctx?.signal ? { signal: ctx.signal } : undefined,
                ),
            },
          }
        : {
            primaryAction: {
              label: line !== undefined ? m.actions.jumpToLine : m.actions.openCode,
              transfersFocus: true,
              run: (ctx) =>
                actions.openCodeLocation(loc, ctx?.signal ? { signal: ctx.signal } : undefined),
            },
            secondaryAction: {
              label: m.actions.openExternal,
              run: (ctx) =>
                actions.openCodeLocation(loc, {
                  external: true,
                  ...(ctx?.signal ? { signal: ctx.signal } : {}),
                }),
            },
          }),
    };

    if (buckets) {
      buckets.get(quickOpenBucket)!.push(item);
    } else {
      items.push(item);
    }
  }

  if (buckets) {
    for (const name of QUICK_OPEN_SECTION_ORDER) {
      items.push(...buckets.get(name)!);
    }
  }

  return items;
}

/** Builds CommandItems for safe project code files (or tree retry item on fetch failure). */
export function buildCodeFileItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
  coords?: { readonly line: number; readonly column: number },
): readonly CommandItem[] {
  return materializeCodeFileItems(prepareCodeFileCandidates(source), source, actions, coords);
}

/** Builds CommandItems for validated LSP workspace symbols (`#`). */
export function buildWorkspaceSymbolItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  return source.workspaceSymbols.map((sym, i) => ({
    id: `wsym:${sym.file}:${sym.line}:${sym.column}:${i}`,
    domain: "codeSymbol",
    symbolKind: "workspace",
    title: sym.name,
    subtitle: sym.container
      ? `${sym.container} · ${sym.file}:${sym.line}`
      : `${sym.file}:${sym.line}`,
    keywords: `${sym.file} ${sym.container ?? ""} ${sym.kind}`,
    section: m.sections.workspaceSymbols,
    icon: SYMBOL_KIND_ICON[sym.kind],
    prefiltered: true,
    frecencyEligible: false,
    primaryAction: {
      label: m.actions.openCode,
      transfersFocus: true,
      run: (ctx) =>
        actions.openCodeLocation(
          { file: sym.file, line: sym.line, column: sym.column },
          ctx?.signal ? { signal: ctx.signal } : undefined,
        ),
    },
    secondaryAction: {
      label: m.actions.openExternal,
      run: (ctx) =>
        actions.openCodeLocation(
          { file: sym.file, line: sym.line, column: sym.column },
          { external: true, ...(ctx?.signal ? { signal: ctx.signal } : {}) },
        ),
    },
  }));
}

/** Builds CommandItems for validated active-file LSP document symbols (`@`). */
export function buildDocSymbolItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const activeFile = source.activeCodeFile;
  if (activeFile === null) return [];
  const m = COMMAND_DIALOG_MESSAGES;
  const flattened = flattenDocSymbols(source.documentSymbols);
  return flattened.map(({ symbol, container }, i) => {
    const symLine = symbol.selectionRange.startLine;
    const symCol = symbol.selectionRange.startColumn;
    return {
      id: `docsym:${activeFile}:${symLine}:${symCol}:${i}`,
      domain: "codeSymbol",
      symbolKind: "document",
      title: symbol.name,
      subtitle: container !== undefined ? `${container} · :${symLine}` : `:${symLine}`,
      keywords: `${symbol.name} ${container ?? ""} ${symbol.detail ?? ""}`,
      section: m.sections.docSymbols,
      icon: lspDocSymbolIcon(symbol.kind),
      frecencyEligible: false,
      primaryAction: {
        label: m.actions.jumpToLine,
        transfersFocus: true,
        run: (ctx) =>
          actions.openCodeLocation(
            { file: activeFile, line: symLine, column: symCol },
            ctx?.signal ? { signal: ctx.signal } : undefined,
          ),
      },
      secondaryAction: {
        label: m.actions.openExternal,
        run: (ctx) =>
          actions.openCodeLocation(
            { file: activeFile, line: symLine, column: symCol },
            { external: true, ...(ctx?.signal ? { signal: ctx.signal } : {}) },
          ),
      },
    };
  });
}

/** Builds CommandItems for safe project code files (`:line:col`), LSP workspace symbols (`#`), and active file doc symbols (`@`), skipping irrelevant branches. */
export function buildCodeItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
  parsedQuery?: ParsedCommandQuery,
): readonly CommandItem[] {
  if (parsedQuery?.kind === "doc-symbol") {
    return buildDocSymbolItems(source, actions);
  }
  if (parsedQuery?.kind === "workspace-symbol") {
    return buildWorkspaceSymbolItems(source, actions);
  }

  const line = parsedQuery?.kind === "standard" ? parsedQuery.line : undefined;
  const column = parsedQuery?.kind === "standard" ? (parsedQuery.column ?? 1) : 1;
  const fuzzyQuery = parsedQuery?.fuzzyQuery ?? "";

  if (line !== undefined) {
    if (fuzzyQuery === "" && source.activeCodeFile !== null) {
      return [buildActiveLineJumpItem(source.activeCodeFile, line, column, actions)];
    }
    return buildCodeFileItems(source, actions, { line, column });
  }

  return [...buildCodeFileItems(source, actions), ...buildWorkspaceSymbolItems(source, actions)];
}
