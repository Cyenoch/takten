import { pathToFileURL } from "node:url";
import { Effect, Ref, Result, SubscriptionRef } from "effect";

import { checkProjectPath } from "../../pathPolicy";
import { findComponentInLsp, type ResolvedComponent } from "../components";
import type { LspDocumentTable } from "../documents";
import type { TsApiModules } from "../tsApi";
import type {
  CodeComponentInfo,
  CodeHover,
  CodeLocation,
  CodeSymbol,
  LspCompletionContext,
  LspCompletionResult,
  LspDocumentSymbol,
  LspError,
  LspExecutableError,
  LspHoverResult,
  LspLocationResult,
  LspPrepareRenameResult,
  LspResolvedCompletion,
  LspSignatureHelp,
  LspSignatureHelpContext,
  LspVersionedOutcome,
  LspWorkspaceEdit,
} from "../types";
import type { DocumentCore } from "./docSessions";
import {
  isRawLspRange,
  mapDocumentSymbols,
  parseCompletionResolve,
  parseCompletionResult,
  parseHover,
  parseHoverInteractive,
  parsePrepareRename,
  parseRenameWorkspaceEdit,
  parseSignatureHelp,
  parseWorkspaceSymbols,
  rawSpanToCodeSpan,
  type ActiveServer,
  type LspPathHelpers,
  type RawLspLocation,
  type RawLspLocationLink,
} from "./helpers";
import type { LspSupervisor } from "./supervisor";

export interface CreateLspProvidersOptions {
  readonly projectRoot: string;
  readonly tsApiResult: Result.Result<TsApiModules, LspExecutableError>;
  readonly ecsDirs: readonly string[];
  readonly docTable: LspDocumentTable;
  readonly docCore: DocumentCore;
  readonly paths: LspPathHelpers;
  readonly supervisor: LspSupervisor;
}

export interface LspProviders {
  readonly workspaceSymbols: (query: string) => Effect.Effect<readonly CodeSymbol[], LspError>;
  readonly definition: (
    file: string,
    line: number,
    column: number,
  ) => Effect.Effect<readonly CodeLocation[], LspError>;
  readonly references: (
    file: string,
    line: number,
    column: number,
  ) => Effect.Effect<readonly CodeLocation[], LspError>;
  readonly hover: (
    file: string,
    line: number,
    column: number,
  ) => Effect.Effect<CodeHover | null, LspError>;
  readonly findComponent: (componentName: string) => Effect.Effect<CodeComponentInfo, LspError>;
  readonly componentReferences: (
    componentName: string,
  ) => Effect.Effect<readonly CodeLocation[], LspError>;
  readonly completion: (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
    context?: LspCompletionContext,
  ) => Effect.Effect<LspVersionedOutcome<LspCompletionResult>, LspError>;
  readonly completionResolve: (
    rawItem: unknown,
    docVersion: number,
    lspGeneration: number,
    file?: string,
  ) => Effect.Effect<LspVersionedOutcome<LspResolvedCompletion>, LspError>;
  readonly signatureHelp: (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
    context?: LspSignatureHelpContext,
  ) => Effect.Effect<LspVersionedOutcome<LspSignatureHelp | null>, LspError>;
  readonly hoverInteractive: (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ) => Effect.Effect<LspVersionedOutcome<LspHoverResult | null>, LspError>;
  readonly definitionInteractive: (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ) => Effect.Effect<LspVersionedOutcome<readonly LspLocationResult[]>, LspError>;
  readonly typeDefinition: (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ) => Effect.Effect<LspVersionedOutcome<readonly LspLocationResult[]>, LspError>;
  readonly referencesInteractive: (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ) => Effect.Effect<LspVersionedOutcome<readonly LspLocationResult[]>, LspError>;
  readonly documentSymbols: (
    file: string,
    docVersion: number,
    lspGeneration: number,
  ) => Effect.Effect<LspVersionedOutcome<readonly LspDocumentSymbol[]>, LspError>;
  readonly prepareRename: (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ) => Effect.Effect<LspVersionedOutcome<LspPrepareRenameResult | null>, LspError>;
  readonly rename: (
    file: string,
    line: number,
    column: number,
    newName: string,
    docVersion: number,
    lspGeneration: number,
  ) => Effect.Effect<LspVersionedOutcome<LspWorkspaceEdit | null>, LspError>;
}

export function createLspProviders(options: CreateLspProvidersOptions): LspProviders {
  const { projectRoot, tsApiResult, ecsDirs, docTable, docCore, paths, supervisor } = options;

  const mapLocations = (raw: unknown): readonly CodeLocation[] => {
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const locations: CodeLocation[] = [];
    const seen = new Set<string>();
    for (const item of list as readonly (RawLspLocation | RawLspLocationLink)[]) {
      const uri = "uri" in item ? item.uri : item.targetUri;
      const range = "range" in item ? item.range : (item.targetSelectionRange ?? item.targetRange);
      const file = paths.toDisplayPath(uri);
      if (file === null || file.startsWith(".takten/")) continue;
      const line = range.start.line + 1;
      const column = range.start.character + 1;
      const key = `${file}:${line}:${column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const preview = docCore.previewLineFor(file, line);
      locations.push({
        file,
        line,
        column,
        ...(preview !== undefined && { preview }),
      });
    }
    return locations;
  };

  const mapInteractiveLocations = (raw: unknown): readonly LspLocationResult[] => {
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const locations: LspLocationResult[] = [];
    const seen = new Set<string>();
    for (const item of list as readonly (RawLspLocation | RawLspLocationLink)[]) {
      const isLink = "targetUri" in item;
      const uri = isLink ? item.targetUri : item.uri;
      const range = rawSpanToCodeSpan(isLink ? item.targetRange : item.range);
      const selectionRange =
        isLink && item.targetSelectionRange
          ? rawSpanToCodeSpan(item.targetSelectionRange)
          : undefined;
      const originSelectionRange =
        isLink && "originSelectionRange" in item && isRawLspRange(item.originSelectionRange)
          ? rawSpanToCodeSpan(item.originSelectionRange)
          : undefined;
      const file = paths.toDisplayPath(uri);
      if (file === null) continue;
      let readOnly = false;
      if (file.startsWith("engine/")) {
        readOnly = true;
      } else {
        const checked = checkProjectPath(projectRoot, file, "read");
        if (Result.isFailure(checked)) continue;
        readOnly = checked.success.readOnly;
      }
      const key = `${file}:${range.startLine}:${range.startColumn}:${range.endLine}:${range.endColumn}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const preview = docCore.previewLineFor(file, range.startLine);
      locations.push({
        file,
        range,
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        ...(originSelectionRange !== undefined ? { originSelectionRange } : {}),
        ...(preview !== undefined ? { preview } : {}),
        readOnly,
      });
    }
    return locations;
  };

  const workspaceSymbols = Effect.fn("ProjectLsp.workspaceSymbols")(function* (
    query: string,
  ): Effect.fn.Return<readonly CodeSymbol[], LspError> {
    return yield* supervisor.withServer((server) =>
      supervisor
        .request(server.transport, "workspace/symbol", { query })
        .pipe(
          Effect.map((raw) =>
            parseWorkspaceSymbols(raw, paths.toDisplayPath, paths.toAbsolutePath),
          ),
        ),
    );
  });

  const definition = Effect.fn("ProjectLsp.definition")(function* (
    file: string,
    line: number,
    column: number,
  ): Effect.fn.Return<readonly CodeLocation[], LspError> {
    const absPath = yield* paths.resolveContainedPath("textDocument/definition", file);
    return yield* supervisor.withServer((server) =>
      supervisor
        .request(server.transport, "textDocument/definition", {
          textDocument: { uri: pathToFileURL(absPath).href },
          position: { line: line - 1, character: column - 1 },
        })
        .pipe(Effect.map(mapLocations)),
    );
  });

  const references = Effect.fn("ProjectLsp.references")(function* (
    file: string,
    line: number,
    column: number,
  ): Effect.fn.Return<readonly CodeLocation[], LspError> {
    const absPath = yield* paths.resolveContainedPath("textDocument/references", file);
    return yield* supervisor.withServer((server) =>
      supervisor
        .request(server.transport, "textDocument/references", {
          textDocument: { uri: pathToFileURL(absPath).href },
          position: { line: line - 1, character: column - 1 },
          context: { includeDeclaration: true },
        })
        .pipe(Effect.map(mapLocations)),
    );
  });

  const hover = Effect.fn("ProjectLsp.hover")(function* (
    file: string,
    line: number,
    column: number,
  ): Effect.fn.Return<CodeHover | null, LspError> {
    const absPath = yield* paths.resolveContainedPath("textDocument/hover", file);
    return yield* supervisor.withServer((server) =>
      supervisor
        .request(server.transport, "textDocument/hover", {
          textDocument: { uri: pathToFileURL(absPath).href },
          position: { line: line - 1, character: column - 1 },
        })
        .pipe(Effect.map(parseHover)),
    );
  });

  const lookupComponent = Effect.fn("ProjectLsp.lookupComponent")(function* (
    componentName: string,
  ): Effect.fn.Return<ResolvedComponent | null, LspError> {
    if (!Result.isSuccess(tsApiResult)) return yield* tsApiResult.failure;
    const tsApi = tsApiResult.success;
    return yield* supervisor.withServer((server) =>
      Effect.gen(function* () {
        const [key, session] = yield* supervisor.getApiSession(server);
        const found = yield* session.withSnapshot((snapshot, signal) =>
          findComponentInLsp(
            {
              tsApi,
              snapshot,
              ecsDirs,
              toDisplayPath: paths.toDisplayFsPath,
              signal,
            },
            componentName,
          ),
        );
        if (server.lookups.session === key) server.lookups.suspect = false;
        return found;
      }),
    );
  });

  const findComponent = Effect.fn("ProjectLsp.findComponent")(function* (
    componentName: string,
  ): Effect.fn.Return<CodeComponentInfo, LspError> {
    const found = yield* lookupComponent(componentName);
    if (!found) return { component: componentName, definition: null, fieldTypes: {} };
    return {
      component: componentName,
      definition: found.location,
      fieldTypes: found.fieldTypes,
    };
  });

  const componentReferences = Effect.fn("ProjectLsp.componentReferences")(function* (
    componentName: string,
  ): Effect.fn.Return<readonly CodeLocation[], LspError> {
    const found = yield* lookupComponent(componentName);
    if (!found) return [];
    return yield* references(found.location.file, found.location.line, found.location.column);
  });

  const withVersionedRequest = <T>(
    file: string,
    docVersion: number,
    reqGen: number,
    run: (server: ActiveServer, uri: string) => Effect.Effect<T, LspError>,
  ): Effect.Effect<LspVersionedOutcome<T>, LspError> =>
    Effect.gen(function* () {
      const preCheck = yield* docCore.withDocumentLock(
        file,
        Effect.gen(function* () {
          const activeGen = yield* SubscriptionRef.get(supervisor.lspGeneration);
          if (activeGen !== reqGen) {
            return { stale: true as const, lspGeneration: activeGen };
          }
          const docKey = docCore.canonicalizeDocumentKey(file).docKey;
          const st = docTable.get(docKey);
          if (st.kind !== "editor-open" || st.version !== docVersion) {
            return {
              stale: true as const,
              lspGeneration: activeGen,
              ...(st.kind === "editor-open" ? { currentVersion: st.version } : {}),
            };
          }
          const server = yield* Ref.get(supervisor.activeRef);
          if (server === null) {
            return {
              stale: true as const,
              lspGeneration: activeGen,
              currentVersion: st.version,
            };
          }
          return { stale: false as const, docKey, server, uri: st.uri };
        }),
      );
      if (preCheck.stale) {
        return {
          status: "stale" as const,
          ...(preCheck.currentVersion !== undefined
            ? { currentVersion: preCheck.currentVersion }
            : {}),
          lspGeneration: preCheck.lspGeneration,
        };
      }
      const result = yield* run(preCheck.server, preCheck.uri);
      return yield* docCore.withDocumentLock(
        file,
        Effect.gen(function* () {
          const postGen = yield* SubscriptionRef.get(supervisor.lspGeneration);
          const after = docTable.get(preCheck.docKey);
          if (postGen !== reqGen || after.kind !== "editor-open" || after.version !== docVersion) {
            return {
              status: "stale" as const,
              ...(after.kind === "editor-open" ? { currentVersion: after.version } : {}),
              lspGeneration: postGen,
            };
          }
          return {
            status: "ok" as const,
            docVersion,
            lspGeneration: reqGen,
            result,
          };
        }),
      );
    });

  const completion = Effect.fn("ProjectLsp.completion")(function* (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    reqGen: number,
    context?: LspCompletionContext,
  ): Effect.fn.Return<LspVersionedOutcome<LspCompletionResult>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/completion", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
          ...(context !== undefined
            ? {
                context: {
                  triggerKind: context.triggerKind ?? 1,
                  ...(context.triggerCharacter !== undefined
                    ? { triggerCharacter: context.triggerCharacter }
                    : {}),
                },
              }
            : {}),
        })
        .pipe(Effect.map(parseCompletionResult)),
    );
  });

  const completionResolve = Effect.fn("ProjectLsp.completionResolve")(function* (
    rawItem: unknown,
    docVersion: number,
    reqGen: number,
    file?: string,
  ): Effect.fn.Return<LspVersionedOutcome<LspResolvedCompletion>, LspError> {
    const checkStale = Effect.gen(function* () {
      const activeGen = yield* SubscriptionRef.get(supervisor.lspGeneration);
      if (activeGen !== reqGen) return { stale: true as const, lspGeneration: activeGen };
      if (file !== undefined) {
        const st = docTable.get(file);
        if (st.kind !== "editor-open" || st.version !== docVersion) {
          return {
            stale: true as const,
            lspGeneration: activeGen,
            ...(st.kind === "editor-open" ? { currentVersion: st.version } : {}),
          };
        }
      }
      return { stale: false as const, lspGeneration: activeGen };
    });
    const pre = yield* checkStale;
    if (pre.stale) {
      return {
        status: "stale" as const,
        ...(pre.currentVersion !== undefined ? { currentVersion: pre.currentVersion } : {}),
        lspGeneration: pre.lspGeneration,
      };
    }
    const server = yield* Ref.get(supervisor.activeRef);
    if (server === null) {
      return { status: "stale" as const, lspGeneration: pre.lspGeneration };
    }
    const resolvedItem = yield* supervisor.request(
      server.transport,
      "completionItem/resolve",
      rawItem,
    );
    const post = yield* checkStale;
    if (post.stale) {
      return {
        status: "stale" as const,
        ...(post.currentVersion !== undefined ? { currentVersion: post.currentVersion } : {}),
        lspGeneration: post.lspGeneration,
      };
    }
    return {
      status: "ok" as const,
      docVersion,
      lspGeneration: reqGen,
      result: parseCompletionResolve(resolvedItem),
    };
  });

  const signatureHelp = Effect.fn("ProjectLsp.signatureHelp")(function* (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    reqGen: number,
    context?: LspSignatureHelpContext,
  ): Effect.fn.Return<LspVersionedOutcome<LspSignatureHelp | null>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/signatureHelp", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
          ...(context !== undefined
            ? {
                context: {
                  triggerKind: context.triggerKind ?? 1,
                  ...(context.triggerCharacter !== undefined
                    ? { triggerCharacter: context.triggerCharacter }
                    : {}),
                  isRetrigger: Boolean(context.isRetrigger),
                },
              }
            : {}),
        })
        .pipe(Effect.map(parseSignatureHelp)),
    );
  });

  const hoverInteractive = Effect.fn("ProjectLsp.hoverInteractive")(function* (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    reqGen: number,
  ): Effect.fn.Return<LspVersionedOutcome<LspHoverResult | null>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/hover", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
        })
        .pipe(Effect.map(parseHoverInteractive)),
    );
  });

  const definitionInteractive = Effect.fn("ProjectLsp.definitionInteractive")(function* (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    reqGen: number,
  ): Effect.fn.Return<LspVersionedOutcome<readonly LspLocationResult[]>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/definition", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
        })
        .pipe(Effect.map(mapInteractiveLocations)),
    );
  });

  const typeDefinition = Effect.fn("ProjectLsp.typeDefinition")(function* (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    reqGen: number,
  ): Effect.fn.Return<LspVersionedOutcome<readonly LspLocationResult[]>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/typeDefinition", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
        })
        .pipe(Effect.map(mapInteractiveLocations)),
    );
  });

  const referencesInteractive = Effect.fn("ProjectLsp.referencesInteractive")(function* (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    reqGen: number,
  ): Effect.fn.Return<LspVersionedOutcome<readonly LspLocationResult[]>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/references", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
          context: { includeDeclaration: true },
        })
        .pipe(Effect.map(mapInteractiveLocations)),
    );
  });

  const documentSymbols = Effect.fn("ProjectLsp.documentSymbols")(function* (
    file: string,
    docVersion: number,
    reqGen: number,
  ): Effect.fn.Return<LspVersionedOutcome<readonly LspDocumentSymbol[]>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/documentSymbol", {
          textDocument: { uri },
        })
        .pipe(Effect.map(mapDocumentSymbols)),
    );
  });

  const prepareRename = Effect.fn("ProjectLsp.prepareRename")(function* (
    file: string,
    line: number,
    column: number,
    docVersion: number,
    reqGen: number,
  ): Effect.fn.Return<LspVersionedOutcome<LspPrepareRenameResult | null>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/prepareRename", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
        })
        .pipe(
          Effect.catchTag("LspProtocolError", () => Effect.succeed(null)),
          Effect.map(parsePrepareRename),
        ),
    );
  });

  const rename = Effect.fn("ProjectLsp.rename")(function* (
    file: string,
    line: number,
    column: number,
    newName: string,
    docVersion: number,
    reqGen: number,
  ): Effect.fn.Return<LspVersionedOutcome<LspWorkspaceEdit | null>, LspError> {
    return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
      supervisor
        .request(server.transport, "textDocument/rename", {
          textDocument: { uri },
          position: { line: line - 1, character: column - 1 },
          newName,
        })
        .pipe(Effect.map((raw) => parseRenameWorkspaceEdit(raw, projectRoot, paths.toDisplayPath))),
    );
  });

  return {
    workspaceSymbols,
    definition,
    references,
    hover,
    findComponent,
    componentReferences,
    completion,
    completionResolve,
    signatureHelp,
    hoverInteractive,
    definitionInteractive,
    typeDefinition,
    referencesInteractive,
    documentSymbols,
    prepareRename,
    rename,
  };
}
