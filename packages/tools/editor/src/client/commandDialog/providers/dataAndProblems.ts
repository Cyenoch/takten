import { compareKeys, isObject } from "@takten/scene";

import { codeDiagnostics } from "../../codeIntel";
import type { EditorService, Problem } from "../../editor";
import { imports } from "../../imports";
import { issuePlace, issueReason } from "../../issues";
import { allProblems, goToProblem, type GoToProblemOptions } from "../../panels/problems";
import { t } from "../../messages";
import { COMMAND_DIALOG_MESSAGES } from "../messages";
import type {
  CommandDiagnosticSnapshot,
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandItem,
  CommandScope,
} from "../types";
import { runWithVisualMode } from "./documents";

export { goToProblem as goToEditorProblem, type GoToProblemOptions as GoToEditorProblemOptions };

const MAX_MESSAGE_PREVIEW_CHARS = 48;

/** Collects all active diagnostics (conflicts, disk errors, refused imports, TS LSP, content/scene problems) from an authoritative `problemsList`. */
export function collectEditorDiagnostics(
  editor: EditorService,
  problemsList: readonly Problem[] = allProblems(editor),
): readonly CommandDiagnosticSnapshot[] {
  const { conflicts, diskProblems } = editor.connection.state.status;
  const refused = imports.state.refused;
  const { diagnostics: tsDiagnostics, status: tsStatus, reason: tsReason } = codeDiagnostics.state;
  const result: CommandDiagnosticSnapshot[] = [];

  for (const conflict of conflicts) {
    result.push({
      kind: "conflict",
      id: `diag:conflict:${conflict.file}`,
      file: conflict.file,
      reason: t.problems.conflict[conflict.reason],
    });
  }
  for (const disk of diskProblems) {
    result.push({
      kind: "disk",
      id: `diag:disk:${disk.file}`,
      file: disk.file,
      message: disk.message,
    });
  }
  for (const item of refused) {
    result.push({
      kind: "refused",
      id: `diag:refused:${item.file ?? ""}:${item.path}:${item.message}`,
      ...(item.file !== undefined ? { file: item.file } : {}),
      message: item.message,
    });
  }
  if (tsStatus === "unavailable") {
    result.push({
      kind: "lsp-unavailable",
      id: "diag:lsp:unavailable",
      reason: tsReason,
    });
  }
  for (let i = 0; i < tsDiagnostics.length; i++) {
    const diag = tsDiagnostics[i]!;
    result.push({
      kind: "ts",
      id: `diag:ts:${diag.file}:${diag.line}:${diag.column}:${diag.code ?? ""}:${i}`,
      file: diag.file,
      line: diag.line,
      column: diag.column,
      message: diag.message,
      ...(diag.code !== undefined ? { code: diag.code } : {}),
      severity: diag.severity,
    });
  }
  for (let i = 0; i < problemsList.length; i++) {
    const problem = problemsList[i]!;
    result.push({
      kind: "problem",
      id: `diag:problem:${problem.file}:${problem.path}:${i}`,
      problem,
      reason: issueReason(problem),
      place: issuePlace(editor, problem),
    });
  }
  return result;
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function summarizeTableRow(
  row: Record<string, unknown>,
  columns: readonly { readonly name: string }[],
): string {
  const parts: string[] = [];
  for (const col of columns) {
    if (col.name === "id") continue;
    const val = row[col.name];
    if (val === undefined || val === null || val === "") continue;
    parts.push(`${col.name}: ${String(val)}`);
    if (parts.length >= 2) break;
  }
  return truncateText(parts.join(" · "), MAX_MESSAGE_PREVIEW_CHARS);
}

export interface DataAndProblemsOptions {
  readonly scope?: CommandScope;
  readonly fuzzyQuery?: string;
}

/** Builds CommandItems for active diagnostics/problems and top-level table/i18n files (stable across keystrokes). */
export function buildDataAndProblemsBaseItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = [];

  // 1. Active Diagnostics & Problems.
  for (const diag of source.diagnostics) {
    switch (diag.kind) {
      case "ts": {
        const title = diag.code !== undefined ? `${diag.message} (${diag.code})` : diag.message;
        const loc = { file: diag.file, line: diag.line, column: diag.column };
        items.push({
          id: diag.id,
          domain: "diagnostic",
          title,
          subtitle: `${diag.file}:${diag.line}:${diag.column}`,
          keywords: `${diag.file} ${diag.message} ${diag.code ?? ""} ts error diagnostic`,
          section: m.sections.problems,
          icon: "problem",
          badge: diag.severity === "error" ? m.badges.error : m.badges.warning,
          badgeTone: diag.severity === "error" ? "error" : "warning",
          frecencyEligible: false,
          primaryAction: {
            label: m.actions.openCode,
            transfersFocus: true,
            run: (ctx) =>
              actions.openCodeLocation(loc, ctx?.signal ? { signal: ctx.signal } : undefined),
          },
          secondaryAction: {
            label: m.actions.openProblemsPanel,
            transfersFocus: true,
            run: () => actions.openAndFocusPanel("problems"),
          },
        });
        break;
      }
      case "problem": {
        const { problem, reason, place } = diag;
        items.push({
          id: diag.id,
          domain: "diagnostic",
          title: reason,
          subtitle: place || problem.file,
          keywords: `${problem.file} ${place} ${reason} ${problem.message} problem diagnostic`,
          section: m.sections.problems,
          icon: "problem",
          badge: problem.severity === "error" ? m.badges.error : m.badges.warning,
          badgeTone: problem.severity === "error" ? "error" : "warning",
          frecencyEligible: false,
          primaryAction: {
            label: m.actions.open,
            transfersFocus: true,
            run: () => actions.goToProblem(problem),
          },
          secondaryAction: {
            label: m.actions.openProblemsPanel,
            transfersFocus: true,
            run: () => actions.openAndFocusPanel("problems"),
          },
        });
        break;
      }
      case "conflict": {
        items.push({
          id: diag.id,
          domain: "diagnostic",
          title: `${diag.file} · ${diag.reason}`,
          subtitle: m.badges.conflict,
          keywords: `${diag.file} ${diag.reason} conflict`,
          section: m.sections.problems,
          icon: "problem",
          badge: m.badges.error,
          badgeTone: "error",
          frecencyEligible: false,
          primaryAction: {
            label: m.actions.openProblemsPanel,
            transfersFocus: true,
            run: () => actions.openAndFocusPanel("problems"),
          },
        });
        break;
      }
      case "disk": {
        items.push({
          id: diag.id,
          domain: "diagnostic",
          title: `${diag.file}: ${diag.message}`,
          keywords: `${diag.file} ${diag.message} disk problem`,
          section: m.sections.problems,
          icon: "problem",
          badge: m.badges.error,
          badgeTone: "error",
          frecencyEligible: false,
          primaryAction: {
            label: m.actions.openProblemsPanel,
            transfersFocus: true,
            run: () => actions.openAndFocusPanel("problems"),
          },
        });
        break;
      }
      case "refused": {
        const refusedFile = diag.file;
        items.push({
          id: diag.id,
          domain: "diagnostic",
          title: diag.message,
          ...(refusedFile !== undefined ? { subtitle: refusedFile } : {}),
          keywords: `${refusedFile ?? ""} ${diag.message} import refused`,
          section: m.sections.problems,
          icon: "problem",
          badge: m.badges.error,
          badgeTone: "error",
          frecencyEligible: false,
          primaryAction:
            refusedFile !== undefined
              ? {
                  label: m.actions.open,
                  transfersFocus: true,
                  run: (ctx) =>
                    actions.openDocument(
                      refusedFile,
                      ctx?.signal ? { signal: ctx.signal } : undefined,
                    ),
                }
              : {
                  label: m.actions.openProblemsPanel,
                  transfersFocus: true,
                  run: () => actions.openAndFocusPanel("problems"),
                },
          secondaryAction: {
            label: m.actions.openProblemsPanel,
            transfersFocus: true,
            run: () => actions.openAndFocusPanel("problems"),
          },
        });
        break;
      }
      case "lsp-unavailable": {
        items.push({
          id: diag.id,
          domain: "diagnostic",
          title: m.commands.lspUnavailable,
          ...(diag.reason ? { subtitle: diag.reason } : {}),
          keywords: `typescript lsp unavailable ${diag.reason ?? ""}`,
          section: m.sections.problems,
          icon: "problem",
          badge: m.badges.warning,
          badgeTone: "warning",
          frecencyEligible: false,
          primaryAction: {
            label: m.actions.openProblemsPanel,
            transfersFocus: true,
            run: () => actions.openAndFocusPanel("problems"),
          },
        });
        break;
      }
    }
  }

  // 2. Managed Table Files.
  for (const table of source.contentMeta.tables) {
    const rawTable = source.dataMap.get(table.file);
    const rowCount = isObject(rawTable) ? Object.keys(rawTable).length : undefined;
    items.push({
      id: `table:file:${table.file}`,
      domain: "table",
      tabularKind: "file",
      title: table.name,
      subtitle: rowCount !== undefined ? `${table.file} · ${rowCount}` : table.file,
      path: table.file,
      keywords: `${table.name} ${table.file} table csv`,
      section: m.sections.tables,
      icon: "grid",
      fileIconPath: table.file,
      primaryAction: {
        label: m.actions.open,
        transfersFocus: true,
        run: (ctx) =>
          actions.openDocument(table.file, ctx?.signal ? { signal: ctx.signal } : undefined),
      },
      secondaryAction: {
        label: m.actions.viewSource,
        transfersFocus: true,
        run: (ctx) =>
          actions.openCodeLocation(
            { file: table.file },
            ctx?.signal ? { signal: ctx.signal } : undefined,
          ),
      },
    });
  }

  // 3. i18n Catalog Files.
  const { i18n } = source.contentMeta;
  if (i18n !== null) {
    const catalogFiles = new Set<string>([i18n.sourceFile]);
    for (const locale of i18n.locales) {
      const f = i18n.files[locale];
      if (f) catalogFiles.add(f);
    }
    for (const overlays of Object.values(i18n.targetOverlays)) {
      for (const f of Object.values(overlays)) {
        if (f) catalogFiles.add(f);
      }
    }

    for (const file of [...catalogFiles].sort(compareKeys)) {
      items.push({
        id: `i18n:file:${file}`,
        domain: "i18n",
        tabularKind: "file",
        title: file,
        subtitle: file === i18n.sourceFile ? i18n.source : undefined,
        path: file,
        keywords: `${file} i18n messages catalog`,
        section: m.sections.i18n,
        icon: "text",
        fileIconPath: file,
        primaryAction: {
          label: m.actions.open,
          transfersFocus: true,
          run: (ctx) =>
            actions.openDocument(file, ctx?.signal ? { signal: ctx.signal } : undefined),
        },
        secondaryAction: {
          label: m.actions.viewSource,
          transfersFocus: true,
          run: (ctx) =>
            actions.openCodeLocation({ file }, ctx?.signal ? { signal: ctx.signal } : undefined),
        },
      });
    }
  }

  return items;
}

/** Builds gated table row ID and i18n message key CommandItems (only emitted for `data` scope or `query.length >= 2`). */
export function buildDataAndProblemsGatedEntries(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  const items: CommandItem[] = [];

  for (const table of source.contentMeta.tables) {
    const rawTable = source.dataMap.get(table.file);
    if (!isObject(rawTable)) continue;
    const rowIds = Object.keys(rawTable).sort(compareKeys);
    for (const rowId of rowIds) {
      const rowVal = rawTable[rowId];
      const preview = isObject(rowVal) ? summarizeTableRow(rowVal, table.columns) : "";
      const label = `${table.name}#${rowId}`;
      items.push({
        id: `table:row:${table.name}:${rowId}`,
        domain: "table",
        tabularKind: "entry",
        title: label,
        subtitle: preview !== "" ? `${table.file} · ${preview}` : table.file,
        keywords: `${table.name} ${rowId} ${preview} ${table.file}`,
        section: m.sections.tableRows,
        icon: "grid",
        frecencyEligible: false,
        primaryAction: {
          label: m.actions.jumpToCell,
          transfersFocus: true,
          run: () => runWithVisualMode(actions, () => actions.focusCell(table.file, rowId)),
        },
        secondaryAction: {
          label: m.actions.findUsages,
          transfersFocus: true,
          run: () =>
            actions.openTargetUsages({ kind: "table", table: table.name, key: rowId }, label),
        },
      });
    }
  }

  const { i18n } = source.contentMeta;
  if (i18n !== null) {
    const sourceData = source.dataMap.get(i18n.sourceFile);
    if (isObject(sourceData)) {
      for (const key of Object.keys(sourceData).sort(compareKeys)) {
        const val = sourceData[key];
        const text = typeof val === "string" ? val : "";
        items.push({
          id: `i18n:key:${key}`,
          domain: "i18n",
          tabularKind: "entry",
          title: key,
          subtitle: text !== "" ? truncateText(text, MAX_MESSAGE_PREVIEW_CHARS) : i18n.sourceFile,
          keywords: `${key} ${text} ${i18n.sourceFile}`,
          section: m.sections.i18n,
          icon: "text",
          frecencyEligible: false,
          primaryAction: {
            label: m.actions.jumpToCell,
            transfersFocus: true,
            run: () => runWithVisualMode(actions, () => actions.focusCell(i18n.sourceFile, key)),
          },
          secondaryAction: {
            label: m.actions.findUsages,
            transfersFocus: true,
            run: () => actions.openTargetUsages({ kind: "message", key }, key),
          },
        });
      }
    }
  }

  return items;
}

/** Builds CommandItems for managed tables/rows, i18n catalogs/keys, and active diagnostics/problems with consistent gating. */
export function buildDataAndProblemsItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
  options: DataAndProblemsOptions = {},
): readonly CommandItem[] {
  const includeGatedEntries =
    options.scope === "data" ||
    (options.fuzzyQuery !== undefined && options.fuzzyQuery.trim().length >= 2);
  const base = buildDataAndProblemsBaseItems(source, actions);
  if (!includeGatedEntries) return base;
  return [...base, ...buildDataAndProblemsGatedEntries(source, actions)];
}
