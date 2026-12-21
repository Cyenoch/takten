import type {
  CodeDiagnostic,
  CodeTextEdit,
  LspCompletionItem,
  LspCompletionResult,
  LspDocumentSymbol,
  LspHoverResult,
  LspLocationResult,
  LspPrepareRenameResult,
  LspResolvedCompletion,
  LspSignatureHelp,
  LspVersionedOutcome,
  LspWorkspaceEdit,
} from "@takten/tools-host/lsp";
import type * as MonacoApi from "monaco-editor";

import { codeDiagnostics } from "../codeIntel";
import type { EditorService } from "../editor";
import { registerEngineLinks } from "./engineLinks";
import type { ReverseJumpOutcome } from "./engineLinksModel";
import {
  fileFromModelUri,
  mapLspCompletionKind,
  mapLspSymbolKind,
  modelUriForFile,
  spanToRange,
  type CodeNavigationHooks,
} from "./lspHelpers";
import type { LoadedMonaco } from "./monacoLoader";
import type { CodeWorkspaceStore } from "./store";

export interface LspMonacoProviderHost {
  readonly editor: EditorService;
  readonly store: CodeWorkspaceStore;
  readonly sendVersionedLspRequest: <T>(
    payload: Record<string, unknown>,
    token?: MonacoApi.CancellationToken,
  ) => Promise<LspVersionedOutcome<T> | null>;
  readonly handoffCleanManagedTabs: () => Promise<void>;
  readonly setAltKeyHeld: (held: boolean) => void;
  readonly getNavHooks: () => CodeNavigationHooks | null;
  readonly jumpToDefinitionTarget: (target: {
    readonly file: string;
    readonly line?: number;
    readonly column?: number;
    readonly mode?: "visual" | "source";
  }) => Promise<ReverseJumpOutcome>;
}

const PROVIDER_LANGS = ["typescript", "javascript", "json", "csv", "plaintext"] as const;

type TaggedCompletion = MonacoApi.languages.CompletionItem & {
  _taktenRaw?: unknown;
  _taktenFile?: string;
  _taktenVersion?: number;
  _taktenGen?: number;
};

/** Registers all Monaco language providers, Alt-click tracking, and editor opener interception. */
export function registerLspMonacoProviders(
  monaco: LoadedMonaco,
  host: LspMonacoProviderHost,
): MonacoApi.IDisposable[] {
  const disposables: MonacoApi.IDisposable[] = [
    registerEngineLinks(monaco, host.editor, host.store, () => host.handoffCleanManagedTabs()),
  ];

  const currentContextFor = (model: MonacoApi.editor.ITextModel) => {
    const file = fileFromModelUri(model.uri);
    const tab = host.store.tabOf(file);
    return {
      file,
      docVersion: tab?.version ?? 1,
      lspGeneration: host.store.state.lspGeneration,
    };
  };

  const mapEdits = (edits: readonly CodeTextEdit[]): MonacoApi.editor.ISingleEditOperation[] =>
    edits.map((e) => ({ range: spanToRange(e.range), text: e.newText }));

  const mapLocations = (locs: readonly LspLocationResult[]): MonacoApi.languages.LocationLink[] =>
    locs.map((loc) => ({
      uri: modelUriForFile(monaco, loc.file),
      range: spanToRange(loc.range),
      targetSelectionRange: spanToRange(loc.selectionRange ?? loc.range),
      ...(loc.originSelectionRange
        ? { originSelectionRange: spanToRange(loc.originSelectionRange) }
        : {}),
    }));

  const mapSymbols = (
    symbols: readonly LspDocumentSymbol[],
  ): MonacoApi.languages.DocumentSymbol[] =>
    symbols.map((s) => ({
      name: s.name,
      detail: s.detail ?? "",
      kind: mapLspSymbolKind(monaco, s.kind),
      tags: [],
      range: spanToRange(s.range),
      selectionRange: spanToRange(s.selectionRange),
      ...(s.children ? { children: mapSymbols(s.children) } : {}),
    }));

  for (const lang of PROVIDER_LANGS) {
    disposables.push(
      monaco.languages.registerCompletionItemProvider(lang, {
        triggerCharacters: [".", '"', "'", "/", "@", "<"],
        provideCompletionItems: async (model, position, context, token) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<LspCompletionResult>(
            {
              method: "completion",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
              context: {
                triggerKind: context.triggerKind === 1 ? 2 : context.triggerKind === 2 ? 3 : 1,
                ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {}),
              },
            },
            token,
          );
          if (!outcome || outcome.status !== "ok") return { suggestions: [] };
          const word = model.getWordUntilPosition(position);
          const defaultRange: MonacoApi.IRange = {
            startLineNumber: position.lineNumber,
            endLineNumber: position.lineNumber,
            startColumn: word.startColumn,
            endColumn: word.endColumn,
          };
          const suggestions: TaggedCompletion[] = outcome.result.items.map(
            (item: LspCompletionItem) => ({
              label:
                item.labelDetail || item.labelDescription
                  ? {
                      label: item.label,
                      ...(item.labelDetail ? { detail: item.labelDetail } : {}),
                      ...(item.labelDescription ? { description: item.labelDescription } : {}),
                    }
                  : item.label,
              kind: mapLspCompletionKind(monaco, item.kind),
              insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
              ...(item.insertTextFormat === 2
                ? {
                    insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                  }
                : {}),
              range: item.textEdit
                ? {
                    insert: spanToRange(item.textEdit.insert),
                    replace: spanToRange(item.textEdit.replace),
                  }
                : defaultRange,
              ...(item.detail ? { detail: item.detail } : {}),
              ...(item.documentation ? { documentation: { value: item.documentation } } : {}),
              ...(item.sortText ? { sortText: item.sortText } : {}),
              ...(item.filterText ? { filterText: item.filterText } : {}),
              ...(item.preselect ? { preselect: true } : {}),
              ...(item.deprecated ? { tags: [monaco.languages.CompletionItemTag.Deprecated] } : {}),
              ...(item.commitCharacters ? { commitCharacters: [...item.commitCharacters] } : {}),
              ...(item.additionalTextEdits
                ? { additionalTextEdits: mapEdits(item.additionalTextEdits) }
                : {}),
              _taktenRaw: item.raw,
              _taktenFile: ctx.file,
              _taktenVersion: ctx.docVersion,
              _taktenGen: ctx.lspGeneration,
            }),
          );
          return {
            incomplete: outcome.result.isIncomplete,
            suggestions,
          };
        },
        resolveCompletionItem: async (item, token) => {
          const tagged = item as TaggedCompletion;
          if (!tagged._taktenRaw) return item;
          const outcome = await host.sendVersionedLspRequest<LspResolvedCompletion>(
            {
              method: "completionResolve",
              file: tagged._taktenFile,
              docVersion: tagged._taktenVersion ?? 1,
              lspGeneration: tagged._taktenGen ?? host.store.state.lspGeneration,
              rawItem: tagged._taktenRaw,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok") return item;
          return {
            ...item,
            ...(outcome.result.detail ? { detail: outcome.result.detail } : {}),
            ...(outcome.result.documentation
              ? { documentation: { value: outcome.result.documentation } }
              : {}),
            ...(outcome.result.additionalTextEdits
              ? { additionalTextEdits: mapEdits(outcome.result.additionalTextEdits) }
              : {}),
          };
        },
      }),
    );

    disposables.push(
      monaco.languages.registerSignatureHelpProvider(lang, {
        signatureHelpTriggerCharacters: ["(", ",", "<"],
        signatureHelpRetriggerCharacters: [","],
        provideSignatureHelp: async (model, position, token, context) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<LspSignatureHelp | null>(
            {
              method: "signatureHelp",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
              context: {
                triggerKind: context.triggerKind,
                ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {}),
                isRetrigger: context.isRetrigger,
              },
            },
            token,
          );
          if (!outcome || outcome.status !== "ok" || !outcome.result) return null;
          return {
            value: {
              signatures: outcome.result.signatures.map((sig) => ({
                label: sig.label,
                ...(sig.documentation ? { documentation: { value: sig.documentation } } : {}),
                parameters: sig.parameters.map((p) => ({
                  label: Array.isArray(p.label)
                    ? ([p.label[0], p.label[1]] as [number, number])
                    : (p.label as string),
                  ...(p.documentation ? { documentation: { value: p.documentation } } : {}),
                })),
                ...(sig.activeParameter !== undefined
                  ? { activeParameter: sig.activeParameter }
                  : {}),
              })),
              activeSignature: outcome.result.activeSignature,
              activeParameter: outcome.result.activeParameter,
            },
            dispose: () => {},
          };
        },
      }),
    );

    disposables.push(
      monaco.languages.registerHoverProvider(lang, {
        provideHover: async (model, position, token) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<LspHoverResult | null>(
            {
              method: "hover",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok" || !outcome.result) return null;
          return {
            contents: [{ value: outcome.result.contents }],
            ...(outcome.result.range ? { range: spanToRange(outcome.result.range) } : {}),
          };
        },
      }),
    );

    disposables.push(
      monaco.languages.registerDefinitionProvider(lang, {
        provideDefinition: async (model, position, token) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<readonly LspLocationResult[]>(
            {
              method: "definition",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok") return [];
          return mapLocations(outcome.result);
        },
      }),
    );

    disposables.push(
      monaco.languages.registerTypeDefinitionProvider(lang, {
        provideTypeDefinition: async (model, position, token) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<readonly LspLocationResult[]>(
            {
              method: "typeDefinition",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok") return [];
          return mapLocations(outcome.result);
        },
      }),
    );

    disposables.push(
      monaco.languages.registerReferenceProvider(lang, {
        provideReferences: async (model, position, _context, token) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<readonly LspLocationResult[]>(
            {
              method: "references",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok") return [];
          return outcome.result.map((loc) => ({
            uri: modelUriForFile(monaco, loc.file),
            range: spanToRange(loc.range),
          }));
        },
      }),
    );

    disposables.push(
      monaco.languages.registerDocumentSymbolProvider(lang, {
        provideDocumentSymbols: async (model, token) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<readonly LspDocumentSymbol[]>(
            {
              method: "documentSymbol",
              file: ctx.file,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok") return [];
          return mapSymbols(outcome.result);
        },
      }),
    );

    disposables.push(
      monaco.languages.registerRenameProvider(lang, {
        resolveRenameLocation: async (model, position, token) => {
          const ctx = currentContextFor(model);
          const tab = host.store.tabOf(ctx.file);
          if (!tab || tab.readOnly || tab.managed) {
            return {
              range: new monaco.Range(
                position.lineNumber,
                position.column,
                position.lineNumber,
                position.column,
              ),
              text: "",
              rejectReason: "Rename is not supported in this file",
            };
          }
          const outcome = await host.sendVersionedLspRequest<LspPrepareRenameResult | null>(
            {
              method: "prepareRename",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok" || !outcome.result) {
            return {
              range: new monaco.Range(
                position.lineNumber,
                position.column,
                position.lineNumber,
                position.column,
              ),
              text: "",
              rejectReason: "This symbol cannot be renamed",
            };
          }
          return {
            range: spanToRange(outcome.result.range),
            text:
              outcome.result.placeholder ||
              model.getValueInRange(spanToRange(outcome.result.range)),
          };
        },
        provideRenameEdits: async (model, position, newName, token) => {
          const ctx = currentContextFor(model);
          const outcome = await host.sendVersionedLspRequest<LspWorkspaceEdit | null>(
            {
              method: "rename",
              file: ctx.file,
              line: position.lineNumber,
              column: position.column,
              newName,
              docVersion: ctx.docVersion,
              lspGeneration: ctx.lspGeneration,
            },
            token,
          );
          if (!outcome || outcome.status !== "ok" || !outcome.result) {
            return { edits: [], rejectReason: "Could not compute rename edits" };
          }
          // First edition scope guard (§4.3): only apply edits targeting currently open,
          // writable normal code buffers; refuse cross-unopened / read-only / managed edits!
          for (const fileEdit of outcome.result.files) {
            const openTab = host.store.tabOf(fileEdit.file);
            if (fileEdit.externalOrProtected || !openTab || openTab.readOnly || openTab.managed) {
              const reason =
                "Rename is currently supported only within open regular code files; unopened, read-only, or managed files are excluded";
              host.editor.notices.add({ title: "Unsupported rename scope", description: reason });
              return { edits: [], rejectReason: reason };
            }
          }
          const edits: MonacoApi.languages.IWorkspaceTextEdit[] = [];
          for (const fileEdit of outcome.result.files) {
            const resource = modelUriForFile(monaco, fileEdit.file);
            for (const edit of fileEdit.edits) {
              edits.push({
                resource,
                versionId: undefined,
                textEdit: {
                  range: spanToRange(edit.range),
                  text: edit.newText,
                },
              });
            }
          }
          return { edits };
        },
      }),
    );
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const syncAlt = (e: { readonly altKey?: boolean }) => {
      host.setAltKeyHeld(Boolean(e.altKey));
    };
    const resetAlt = () => {
      host.setAltKeyHeld(false);
    };
    window.addEventListener("keydown", syncAlt, true);
    window.addEventListener("keyup", syncAlt, true);
    window.addEventListener("pointerdown", syncAlt, true);
    window.addEventListener("mousedown", syncAlt, true);
    window.addEventListener("blur", resetAlt);
    disposables.push({
      dispose: () => {
        window.removeEventListener("keydown", syncAlt, true);
        window.removeEventListener("keyup", syncAlt, true);
        window.removeEventListener("pointerdown", syncAlt, true);
        window.removeEventListener("mousedown", syncAlt, true);
        window.removeEventListener("blur", resetAlt);
        host.setAltKeyHeld(false);
      },
    });
  }

  // Intercept cross-file Go to Definition clicks inside Monaco!
  // Content extensions (.csv/.messages/.scene/.prefab) default to Visual view (Alt -> source line).
  disposables.push(
    monaco.editor.registerEditorOpener({
      openCodeEditor: async (_source, resource, selectionOrPosition) => {
        const sourceModel = _source.getModel();
        const sourcePos = _source.getPosition();
        if (sourceModel && sourcePos) {
          const sourceFile = fileFromModelUri(sourceModel.uri);
          if (sourceFile) {
            host
              .getNavHooks()
              ?.captureCodeOrigin(sourceFile, sourcePos.lineNumber, sourcePos.column);
          }
        }
        const file = fileFromModelUri(resource);
        let line: number | undefined;
        let column: number | undefined;
        if (selectionOrPosition) {
          if ("startLineNumber" in selectionOrPosition) {
            line = selectionOrPosition.startLineNumber;
            column = selectionOrPosition.startColumn;
          } else if ("lineNumber" in selectionOrPosition) {
            line = selectionOrPosition.lineNumber;
            column = selectionOrPosition.column;
          }
        }
        await host.jumpToDefinitionTarget({
          file,
          ...(line !== undefined ? { line } : {}),
          ...(column !== undefined ? { column } : {}),
        });
        return true;
      },
    }),
  );

  return disposables;
}

/** Synchronizes `codeDiagnostics` into Monaco model markers for all loaded models. */
export function syncMonacoMarkers(monaco: LoadedMonaco | null): void {
  if (!monaco) return;
  const all = codeDiagnostics.state.diagnostics;
  const byFile = new Map<string, CodeDiagnostic[]>();
  for (const d of all) {
    const list = byFile.get(d.file);
    if (list) list.push(d);
    else byFile.set(d.file, [d]);
  }
  for (const model of monaco.editor.getModels()) {
    const file = fileFromModelUri(model.uri);
    const list = byFile.get(file) ?? [];
    const markers: MonacoApi.editor.IMarkerData[] = list.map((d) => ({
      startLineNumber: d.line,
      startColumn: d.column,
      endLineNumber: d.endLine,
      endColumn: d.endColumn,
      severity:
        d.severity === "warning" ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
      message: d.message,
      ...(d.code ? { code: d.code } : {}),
      source: d.source ?? "ts",
    }));
    monaco.editor.setModelMarkers(model, "takten-ts", markers);
  }
}
