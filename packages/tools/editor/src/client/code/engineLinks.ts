import type * as MonacoApi from "monaco-editor";

import type { EditorService } from "../editor";
import { t } from "../messages";
import { showComponentUsages } from "../usagesModel";
import {
  encodeEngineLinkUri,
  ENGINE_LINK_SCHEME,
  extractComponentCodeLenses,
  extractEngineLinks,
  formatEngineHoverMarkdown,
  openVisualEngineTarget,
  parseEngineLinkUri,
  type EngineLinkTarget,
} from "./engineLinksModel";
import { fileFromModelUri } from "./lspBridge";
import type { LoadedMonaco } from "./monacoLoader";
import type { CodeWorkspaceStore } from "./store";

const OPEN_COMPONENT_USAGES_CMD = "takten.openComponentUsages";

function rangeToMonaco(range: EngineLinkTarget["range"]): MonacoApi.IRange {
  return {
    startLineNumber: range.startLine,
    startColumn: range.startColumn,
    endLineNumber: range.endLine,
    endColumn: range.endColumn,
  };
}

function containsPosition(range: EngineLinkTarget["range"], line: number, column: number): boolean {
  if (line < range.startLine || line > range.endLine) return false;
  if (line === range.startLine && column < range.startColumn) return false;
  if (line === range.endLine && column > range.endColumn) return false;
  return true;
}

/**
 * Registers Code -> Visual Monaco providers (`DocumentLink`, `Hover`, `CodeLens`, and link opener)
 * connecting table rows/columns, i18n keys, scene/prefab paths, assets, and component definitions
 * directly back to Takten's visual workspace views.
 */
export function registerEngineLinks(
  monaco: LoadedMonaco,
  editor: EditorService,
  codeStore: CodeWorkspaceStore,
  handoffCleanManagedTabs: () => Promise<void>,
): MonacoApi.IDisposable {
  const disposables: MonacoApi.IDisposable[] = [];
  const langs = ["typescript", "javascript"];

  const collectForModel = (model: MonacoApi.editor.ITextModel): readonly EngineLinkTarget[] => {
    const file = fileFromModelUri(model.uri);
    if (!file || file.startsWith("engine/")) return [];
    const meta = editor.contentMeta.state;
    return extractEngineLinks(file, model.getValue(), {
      snapshot: editor.codeRefSnapshot.state.current,
      documents: new Set(editor.connection.state.documents.keys()),
      assets: new Set(editor.connection.state.assets),
      assetsFolder: editor.project.assetsFolder,
      tables: meta.tables,
      i18n: meta.i18n,
    });
  };

  const countComponentInDocuments = (componentName: string): number => {
    let count = 0;
    for (const doc of editor.connection.state.documents.values()) {
      if (!doc.entities) continue;
      for (const ent of Object.values(doc.entities)) {
        if (
          typeof ent === "object" &&
          ent !== null &&
          !Array.isArray(ent) &&
          "components" in ent &&
          typeof ent.components === "object" &&
          ent.components !== null &&
          !Array.isArray(ent.components) &&
          Object.hasOwn(ent.components, componentName)
        ) {
          count += 1;
        }
      }
    }
    return count;
  };

  const openVisualTarget = (link: EngineLinkTarget): void => {
    void handoffCleanManagedTabs().catch(() => {});
    const outcome = openVisualEngineTarget(link, editor, () => codeStore.setMode("visual"));
    if (!outcome.ok) {
      editor.notices.add({
        title: t.code.reverseJumpFailedTitle,
        description: outcome.reason,
      });
    }
  };

  if (typeof monaco.editor.registerLinkOpener === "function") {
    disposables.push(
      monaco.editor.registerLinkOpener({
        open: (resource) => {
          if (resource.scheme !== ENGINE_LINK_SCHEME) return false;
          const parsed = parseEngineLinkUri(resource.toString(true));
          if (!parsed) return false;
          openVisualTarget(parsed);
          return true;
        },
      }),
    );
  }

  if (typeof monaco.editor.registerCommand === "function") {
    disposables.push(
      monaco.editor.registerCommand(OPEN_COMPONENT_USAGES_CMD, (_accessor, component: unknown) => {
        if (typeof component === "string" && component.length > 0) {
          showComponentUsages(editor, component);
        }
      }),
    );
  }

  for (const lang of langs) {
    if (typeof monaco.languages.registerLinkProvider === "function") {
      disposables.push(
        monaco.languages.registerLinkProvider(lang, {
          provideLinks: (model) => {
            const links = collectForModel(model);
            return {
              links: links.map((link) => ({
                range: rangeToMonaco(link.range),
                url: encodeEngineLinkUri(link),
                tooltip:
                  link.kind === "table-row"
                    ? `Go to table ${link.table}.${link.rowId}`
                    : link.kind === "table-column"
                      ? `Go to table column ${link.table}.${link.column}`
                      : link.kind === "message"
                        ? `Go to message key ${link.key}`
                        : link.kind === "document"
                          ? `Open ${link.file} in visual editor`
                          : `Reveal ${link.asset} in Assets`,
              })),
            };
          },
        }),
      );
    }

    disposables.push(
      monaco.languages.registerHoverProvider(lang, {
        provideHover: (model, position) => {
          const links = collectForModel(model);
          const hit = links.find((l) =>
            containsPosition(l.range, position.lineNumber, position.column),
          );
          if (!hit) return null;
          const snap = editor.contentSnapshot.state;
          const markdown = formatEngineHoverMarkdown(hit, {
            mainTables: snap.mainTables,
            runtimeMessages: snap.runtimeMessages,
            sourceLocale: snap.sourceLocale,
            documentEntityCount: (docFile) => {
              const doc = editor.connection.state.documents.get(docFile);
              return doc?.entities ? Object.keys(doc.entities).length : 0;
            },
          });
          return {
            range: rangeToMonaco(hit.range),
            contents: [{ value: markdown }],
          };
        },
      }),
    );

    if (typeof monaco.languages.registerCodeLensProvider === "function") {
      disposables.push(
        monaco.languages.registerCodeLensProvider(lang, {
          provideCodeLenses: (model) => {
            const file = fileFromModelUri(model.uri);
            if (!file || file.startsWith("engine/")) return { lenses: [], dispose: () => {} };
            const registered = new Set(editor.registry.list().map((c) => c.name));
            const lenses = extractComponentCodeLenses(
              model.getValue(),
              registered,
              countComponentInDocuments,
            );
            return {
              lenses: lenses.map((item) => ({
                range: {
                  startLineNumber: item.line,
                  startColumn: item.column,
                  endLineNumber: item.line,
                  endColumn: item.column,
                },
                command: {
                  id: OPEN_COMPONENT_USAGES_CMD,
                  title: `${item.usageCount} scene ${item.usageCount === 1 ? "usage" : "usages"} · View usages`,
                  arguments: [item.component],
                },
              })),
              dispose: () => {},
            };
          },
        }),
      );
    }
  }

  return {
    dispose: () => {
      for (const d of disposables) d.dispose();
    },
  };
}
