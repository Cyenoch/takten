import { Effect } from "effect";

import type { TsChecker, TsProject } from "../tsApi";
import type {
  CodeLocation,
  CodeRefConfidence,
  CodeRefSite,
  CodeRefTarget,
  CoverageStatus,
  MissingMessageTemplateRef,
  TableCoverage,
  TsCodeRefSnapshot,
  UnknownCodeReason,
} from "../types";
import {
  BLOCKING_SEMANTIC_CODES,
  CONTEXTUAL_CONCURRENCY,
  DECL_FILE_EXT,
  JS_FILE_EXT,
  MAPPED_TABLES_FILE,
  TS_FILE_EXT,
  createCheckerState,
  ensureTableMeta,
  isTestSourceFile,
  makeUnavailableSnapshot,
  seedDiskMetadata,
  targetKeyOf,
  type CheckerState,
  type CodeReferenceScanOptions,
  type LoadedFile,
  type SnapshotMetadata,
} from "./constants";
import { scanSingleFile, type FileScanEnv } from "./fileScanner";
import { collectProjectDiskManifest } from "./manifest";
import { createProvenanceProver } from "./provenance";
import { hashSourceText, isResolutionConfigFile } from "./tsconfig";
import { createTypeClassifiers } from "./typeClassifiers";

function compileKeyGlob(pattern: string): Bun.Glob {
  return new Bun.Glob(pattern);
}

interface SemanticDiagnosticShape {
  readonly category: number;
  readonly code: number;
  readonly fileName?: string;
}

interface PreparedSnapshotScan {
  readonly earlyExit?: TsCodeRefSnapshot;
  readonly allLoadedUserFiles: readonly LoadedFile[];
  readonly semanticTargets: readonly {
    readonly project: TsProject;
    readonly userFileNames: readonly string[];
  }[];
  readonly fileEnv: FileScanEnv;
  readonly finalize: (
    semanticResults: readonly (
      | { readonly ok: true; readonly diags: readonly SemanticDiagnosticShape[] }
      | { readonly ok: false; readonly error: unknown }
    )[],
  ) => TsCodeRefSnapshot;
}

async function prepareSnapshotScan(
  options: CodeReferenceScanOptions,
): Promise<PreparedSnapshotScan> {
  const {
    projectRoot,
    tsApi,
    snapshot,
    revision,
    epoch,
    engineDirs,
    toDisplayPath,
    context,
    syncedConfigHashes,
    signal,
  } = options;
  const { async: asyncApi } = tsApi;

  const checkAborted = (): void => {
    if (signal?.aborted) throw signal.reason ?? new Error("reference scan aborted");
  };
  checkAborted();

  const projects = snapshot.getProjects();
  const checkerStates = new Map<TsChecker, CheckerState>();
  const getCheckerState = (checker: TsChecker): CheckerState => {
    let state = checkerStates.get(checker);
    if (!state) {
      state = createCheckerState(checker);
      checkerStates.set(checker, state);
    }
    return state;
  };

  const programSourceFiles = new Set<string>();
  const projectFileLists: Array<{
    readonly project: TsProject;
    readonly fileNames: readonly string[];
  }> = [];
  const index: SnapshotMetadata = {
    knownMessageKeys: new Set(),
    knownTables: new Map(),
  };

  const emptyPrepared = (earlyExit: TsCodeRefSnapshot): PreparedSnapshotScan => ({
    earlyExit,
    allLoadedUserFiles: [],
    semanticTargets: [],
    fileEnv: undefined as unknown as FileScanEnv,
    finalize: () => earlyExit,
  });

  for (const project of projects) {
    checkAborted();
    const configDiags = await project.program.getConfigFileParsingDiagnostics();
    const blockingConfig = configDiags.find(
      (d) => d.category === asyncApi.DiagnosticCategory.Error,
    );
    if (blockingConfig) {
      return emptyPrepared(
        makeUnavailableSnapshot(
          revision,
          epoch,
          `tsconfig error (TS${blockingConfig.code}) blocks symbol resolution`,
          index.knownTables,
        ),
      );
    }
    const fileNames = await project.program.getSourceFileNames();
    projectFileLists.push({ project, fileNames });
    for (const fileName of fileNames) {
      const display = toDisplayPath(fileName);
      if (display && !display.startsWith("engine/") && !display.includes("/node_modules/")) {
        programSourceFiles.add(display);
      }
    }
  }

  const manifest = collectProjectDiskManifest(projectRoot, context?.managedFiles, {
    programSourceFiles,
  });
  const manifestConfigSet = new Set<string>(manifest.configFiles);
  const fileHashes: Record<string, string> = {};
  for (const [file, hash] of Object.entries(manifest.fileHashes)) {
    if (TS_FILE_EXT.test(file)) {
      // A tracked declaration shadowed by an implementation has no compiler snapshot.
      if (DECL_FILE_EXT.test(file) && !programSourceFiles.has(file)) fileHashes[file] = hash;
      continue;
    }
    if (syncedConfigHashes && (manifestConfigSet.has(file) || isResolutionConfigFile(file))) {
      if (file in syncedConfigHashes) fileHashes[file] = syncedConfigHashes[file]!;
      continue;
    }
    fileHashes[file] = hash;
  }
  if (syncedConfigHashes) {
    for (const [file, hash] of Object.entries(syncedConfigHashes)) {
      fileHashes[file] = hash;
    }
  }

  const unknownReasons: UnknownCodeReason[] = [];
  const unknownReasonSeen = new Set<string>();
  const pushUnknownReason = (entry: UnknownCodeReason): void => {
    if (isTestSourceFile(entry.file)) return;
    const key = `${entry.scope}\0${entry.table ?? ""}\0${entry.kind}\0${entry.file}\0${entry.location?.line ?? 0}\0${entry.location?.column ?? 0}\0${entry.message}`;
    if (unknownReasonSeen.has(key)) return;
    unknownReasonSeen.add(key);
    unknownReasons.push(entry);
  };
  const missingMessageKeys: MissingMessageTemplateRef[] = [];
  const missingSeen = new Set<string>();

  for (const jsFile of manifest.jsFiles) {
    pushUnknownReason({
      scope: "all",
      kind: "js-file",
      file: jsFile,
      message: `JavaScript source file "${jsFile}" cannot be statically proven closed`,
    });
  }
  for (const unreadable of manifest.unreadablePaths) {
    pushUnknownReason({
      scope: "all",
      kind: "unreadable-file",
      file: unreadable,
      message: `Unreadable source or managed path "${unreadable}"`,
    });
  }

  seedDiskMetadata(projectRoot, manifest, context, index.knownMessageKeys, index.knownTables);

  const runtimeTsOnDisk = manifest.tsFiles.filter((f) => !DECL_FILE_EXT.test(f));
  if (projects.length === 0 && runtimeTsOnDisk.length > 0) {
    return emptyPrepared(
      makeUnavailableSnapshot(
        revision,
        epoch,
        "No TypeScript project loaded in LSP snapshot",
        index.knownTables,
      ),
    );
  }

  const manifestJsSet = new Set(manifest.jsFiles);
  const allLoadedUserFiles: LoadedFile[] = [];
  const seenUserDisplays = new Set<string>();
  const semanticTargets: Array<{
    readonly project: TsProject;
    readonly userFileNames: readonly string[];
  }> = [];

  for (const { project, fileNames } of projectFileLists) {
    checkAborted();
    const state = getCheckerState(project.checker);
    const genBatch: Array<{ readonly fileName: string; readonly display: string }> = [];
    const declBatch: Array<{ readonly fileName: string; readonly display: string }> = [];
    const jsBatch: Array<{ readonly fileName: string; readonly display: string }> = [];
    const userBatch: Array<{ readonly fileName: string; readonly display: string }> = [];

    for (const fileName of fileNames) {
      checkAborted();
      const display = toDisplayPath(fileName);
      if (!display || display.startsWith("engine/") || display.includes("/node_modules/")) {
        continue;
      }
      if (JS_FILE_EXT.test(display)) {
        if (!manifestJsSet.has(display)) {
          manifestJsSet.add(display);
          jsBatch.push({ fileName, display });
        }
        continue;
      }
      if (!TS_FILE_EXT.test(display)) continue;

      if (
        display === ".takten/tables.ts" ||
        display === MAPPED_TABLES_FILE ||
        display === ".takten/messages.ts"
      ) {
        if (!state.programGeneratedFiles.has(display)) genBatch.push({ fileName, display });
        continue;
      }
      if (display.startsWith(".takten/") || DECL_FILE_EXT.test(display)) {
        if (!(display in fileHashes)) declBatch.push({ fileName, display });
        continue;
      }
      if (!state.programUserFiles.has(display)) {
        userBatch.push({ fileName, display });
      }
    }

    const userFileNames = userBatch.map((u) => u.fileName);
    const [genSfs, declSfs, jsSfs, userSfs, syntacticDiags, bindDiags] = await Promise.all([
      Promise.all(genBatch.map((b) => project.program.getSourceFile(b.fileName))),
      Promise.all(declBatch.map((b) => project.program.getSourceFile(b.fileName))),
      Promise.all(jsBatch.map((b) => project.program.getSourceFile(b.fileName))),
      Promise.all(userFileNames.map((fn) => project.program.getSourceFile(fn))),
      userFileNames.length > 0
        ? project.program.getSyntacticDiagnostics(userFileNames)
        : Promise.resolve([]),
      userFileNames.length > 0
        ? project.program.getBindDiagnostics(userFileNames)
        : Promise.resolve([]),
    ]);

    for (let i = 0; i < genBatch.length; i++) {
      const sf = genSfs[i];
      const item = genBatch[i]!;
      if (sf && !state.programGeneratedFiles.has(item.display)) {
        state.programGeneratedFiles.set(item.display, { project, ...item, sf });
        if (!(item.display in fileHashes)) {
          fileHashes[item.display] = hashSourceText(sf.text);
        }
      }
    }
    for (let i = 0; i < declBatch.length; i++) {
      const sf = declSfs[i];
      const item = declBatch[i]!;
      if (sf && !(item.display in fileHashes)) {
        fileHashes[item.display] = hashSourceText(sf.text);
      }
    }
    for (let i = 0; i < jsBatch.length; i++) {
      const sf = jsSfs[i];
      const item = jsBatch[i]!;
      if (sf && !(item.display in fileHashes)) {
        fileHashes[item.display] = hashSourceText(sf.text);
      }
      pushUnknownReason({
        scope: "all",
        kind: "js-file",
        file: item.display,
        message: `JavaScript source file "${item.display}" cannot be statically proven closed`,
      });
    }

    if (syntacticDiags.length > 0) {
      const first = syntacticDiags[0]!;
      const errDisplay =
        (first.fileName ? toDisplayPath(first.fileName) : null) ??
        userBatch[0]?.display ??
        "project";
      return emptyPrepared(
        makeUnavailableSnapshot(
          revision,
          epoch,
          `Syntax error in ${errDisplay} blocks symbol resolution`,
          index.knownTables,
        ),
      );
    }
    const blockingBind = bindDiags.find((d) => d.category === asyncApi.DiagnosticCategory.Error);
    if (blockingBind) {
      const errDisplay =
        (blockingBind.fileName ? toDisplayPath(blockingBind.fileName) : null) ??
        userBatch[0]?.display ??
        "project";
      return emptyPrepared(
        makeUnavailableSnapshot(
          revision,
          epoch,
          `Bind error in ${errDisplay} (TS${blockingBind.code}) blocks symbol resolution`,
          index.knownTables,
        ),
      );
    }

    for (let i = 0; i < userBatch.length; i++) {
      const sf = userSfs[i];
      const item = userBatch[i]!;
      if (!sf || state.programUserFiles.has(item.display)) continue;
      if (!(item.display in fileHashes)) {
        fileHashes[item.display] = hashSourceText(sf.text);
      }
      const loaded: LoadedFile = { project, ...item, sf };
      state.programUserFiles.set(item.display, loaded);
      allLoadedUserFiles.push(loaded);
      seenUserDisplays.add(item.display);
    }

    if (userFileNames.length > 0) {
      semanticTargets.push({ project, userFileNames });
    }
  }

  for (const diskTs of runtimeTsOnDisk) {
    if (!seenUserDisplays.has(diskTs)) {
      pushUnknownReason({
        scope: "all",
        kind: "untracked-source",
        file: diskTs,
        message: `TypeScript file "${diskTs}" is not part of any loaded tsconfig project`,
      });
    }
  }

  const classifiers = createTypeClassifiers({
    tsApi,
    engineDirs,
    toDisplayPath,
    index,
    getCheckerState,
    checkAborted,
  });
  await classifiers.indexProgramsMetadata(checkerStates.values());
  await classifiers.indexClassServiceHolders(checkerStates.values());

  const provenance = createProvenanceProver({
    tsApi,
    toDisplayPath,
    getCheckerState,
    classifiers,
  });

  const siteMap = new Map<string, CodeRefSite>();
  const recordSite = (
    target: CodeRefTarget,
    confidence: CodeRefConfidence,
    file: string,
    startOffset: number,
    endOffset: number,
    location: CodeLocation,
  ): void => {
    const dedupeKey = `${targetKeyOf(target)}@${file}:${startOffset}:${endOffset}`;
    const existing = siteMap.get(dedupeKey);
    if (existing) {
      if (existing.confidence === "possible" && confidence === "confirmed") {
        siteMap.set(dedupeKey, { ...existing, confidence: "confirmed" });
      }
      return;
    }
    siteMap.set(dedupeKey, {
      target,
      confidence,
      location: { ...location, file },
      startOffset,
      endOffset,
    });
  };

  const recordMissingMessageKey = (key: string, file: string, loc: CodeLocation): void => {
    const dedupe = `${key}@${file}:${loc.line}:${loc.column}`;
    if (missingSeen.has(dedupe)) return;
    missingSeen.add(dedupe);
    missingMessageKeys.push({ key, location: { ...loc, file } });
  };

  const fileEnv: FileScanEnv = {
    tsApi,
    index,
    toDisplayPath,
    getCheckerState,
    classifiers,
    provenance,
    checkAborted,
    pushUnknownReason,
    recordSite,
    recordMissingMessageKey,
  };

  const finalize = (
    semanticResults: readonly (
      | { readonly ok: true; readonly diags: readonly SemanticDiagnosticShape[] }
      | { readonly ok: false; readonly error: unknown }
    )[],
  ): TsCodeRefSnapshot => {
    checkAborted();
    for (const res of semanticResults) {
      if (!res.ok) throw res.error;
      const blockingSemantic = res.diags.find(
        (d) =>
          d.category === asyncApi.DiagnosticCategory.Error && BLOCKING_SEMANTIC_CODES.has(d.code),
      );
      if (blockingSemantic) {
        const errDisplay =
          (blockingSemantic.fileName ? toDisplayPath(blockingSemantic.fileName) : null) ??
          "project";
        return makeUnavailableSnapshot(
          revision,
          epoch,
          `Unresolved symbol/module in ${errDisplay} (TS${blockingSemantic.code}) blocks reference resolution`,
          index.knownTables,
        );
      }
    }

    // Apply configured `used` globs conservatively as `possible` sites using `Bun.Glob`.
    const configLoc: CodeLocation = { file: "takten.json", line: 1, column: 1 };
    if (context?.usedMessageGlobs && context.usedMessageGlobs.length > 0) {
      if (index.knownMessageKeys.size === 0) {
        pushUnknownReason({
          scope: "messages",
          kind: "compiler-error",
          file: "takten.json",
          message: "usedMessageGlobs configured but no decoded message keys are available",
          location: configLoc,
        });
      } else {
        const matchers = context.usedMessageGlobs.map(compileKeyGlob);
        for (const key of index.knownMessageKeys) {
          if (matchers.some((glob) => glob.match(key))) {
            recordSite({ kind: "message", key }, "possible", "takten.json", 0, 0, configLoc);
          }
        }
      }
    }
    if (context?.usedTableRowGlobs) {
      for (const [table, patterns] of Object.entries(context.usedTableRowGlobs)) {
        if (patterns.length === 0) continue;
        const meta = ensureTableMeta(index.knownTables, table);
        if (meta.rowIds.size === 0) {
          pushUnknownReason({
            scope: "table-rows",
            table,
            kind: "compiler-error",
            file: "takten.json",
            message: `usedTableRowGlobs configured for "${table}" but no decoded row IDs are available`,
            location: configLoc,
          });
          continue;
        }
        const matchers = patterns.map(compileKeyGlob);
        for (const id of meta.rowIds) {
          if (matchers.some((glob) => glob.match(id))) {
            recordSite(
              { kind: "table-row", table, key: id },
              "possible",
              "takten.json",
              0,
              0,
              configLoc,
            );
          }
        }
      }
    }

    const hasGlobalUnknown = unknownReasons.some((r) => r.scope === "all");
    const messagesCoverage: CoverageStatus =
      hasGlobalUnknown || unknownReasons.some((r) => r.scope === "messages")
        ? "unknown-code"
        : "complete";

    const hasAllTableRowsUnknown = unknownReasons.some(
      (r) => r.scope === "table-rows" && r.table === undefined,
    );
    const hasAllTableColsUnknown = unknownReasons.some(
      (r) => r.scope === "table-columns" && r.table === undefined,
    );

    for (const site of siteMap.values()) {
      if (site.target.kind === "table-row" || site.target.kind === "table-column") {
        ensureTableMeta(index.knownTables, site.target.table);
      }
    }
    for (const reason of unknownReasons) {
      if (reason.table) ensureTableMeta(index.knownTables, reason.table);
    }

    const tablesCoverage: Record<string, TableCoverage> = {};
    for (const table of [...index.knownTables.keys()].sort()) {
      const rowsUnknown =
        hasGlobalUnknown ||
        hasAllTableRowsUnknown ||
        unknownReasons.some((r) => r.scope === "table-rows" && r.table === table);
      const colsUnknown =
        hasGlobalUnknown ||
        hasAllTableColsUnknown ||
        unknownReasons.some((r) => r.scope === "table-columns" && r.table === table);
      tablesCoverage[table] = {
        rows: rowsUnknown ? "unknown-code" : "complete",
        columns: colsUnknown ? "unknown-code" : "complete",
      };
    }

    const overallStatus: CoverageStatus =
      hasGlobalUnknown ||
      messagesCoverage === "unknown-code" ||
      unknownReasons.length > 0 ||
      Object.values(tablesCoverage).some((c) => c.rows !== "complete" || c.columns !== "complete")
        ? "unknown-code"
        : "complete";

    const sites = [...siteMap.values()].sort(
      (a, b) =>
        a.location.file.localeCompare(b.location.file) ||
        a.startOffset - b.startOffset ||
        targetKeyOf(a.target).localeCompare(targetKeyOf(b.target)),
    );
    unknownReasons.sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        (a.location?.line ?? 0) - (b.location?.line ?? 0) ||
        (a.location?.column ?? 0) - (b.location?.column ?? 0) ||
        a.kind.localeCompare(b.kind) ||
        a.message.localeCompare(b.message),
    );
    missingMessageKeys.sort(
      (a, b) =>
        a.location.file.localeCompare(b.location.file) ||
        a.location.line - b.location.line ||
        a.location.column - b.location.column ||
        a.key.localeCompare(b.key),
    );

    return {
      status: overallStatus,
      activity: "idle",
      revision,
      epoch,
      fileHashes,
      messagesCoverage,
      tablesCoverage,
      sites,
      unknownReasons,
      missingMessageKeys,
    };
  };

  return {
    allLoadedUserFiles,
    semanticTargets,
    fileEnv,
    finalize,
  };
}

/**
 * Effect-native snapshot scanner using `Effect.forEach(..., { concurrency: CONTEXTUAL_CONCURRENCY })`
 * for bounded parallel file scanning.
 */
export const scanCodeReferencesInSnapshotEffect = (
  options: CodeReferenceScanOptions,
): Effect.Effect<TsCodeRefSnapshot, unknown> =>
  Effect.gen(function* () {
    const prepared = yield* Effect.tryPromise({
      try: () => prepareSnapshotScan(options),
      catch: (e) => e,
    });
    if (prepared.earlyExit) return prepared.earlyExit;

    const semanticCheckJobs = prepared.semanticTargets.map(({ project, userFileNames }) =>
      project.program.getSemanticDiagnostics(userFileNames).then(
        (diags) => ({ ok: true as const, diags }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    );

    yield* Effect.forEach(
      prepared.allLoadedUserFiles,
      (loaded) =>
        Effect.tryPromise({
          try: () => scanSingleFile(loaded, prepared.fileEnv),
          catch: (e) => e,
        }),
      { concurrency: CONTEXTUAL_CONCURRENCY, discard: true },
    ).pipe(
      Effect.onError(() =>
        options.signal?.aborted
          ? Effect.void
          : Effect.promise(() => Promise.all(semanticCheckJobs)).pipe(Effect.asVoid),
      ),
    );

    const semanticResults = yield* Effect.tryPromise({
      try: () => Promise.all(semanticCheckJobs),
      catch: (e) => e,
    });
    return prepared.finalize(semanticResults);
  });

/**
 * Scans every non-ignored TypeScript source file in a single TS 7 LSP `Snapshot` for table
 * row/column and i18n message references using positive provenance (`proveClosedValues`).
 *
 * All `Symbol.id` and `Type.id` values are strictly scoped to this single call and discarded
 * before returning.
 */
export async function scanCodeReferencesInSnapshot(
  options: CodeReferenceScanOptions,
): Promise<TsCodeRefSnapshot> {
  const prepared = await prepareSnapshotScan(options);
  if (prepared.earlyExit) return prepared.earlyExit;

  const semanticCheckJobs = prepared.semanticTargets.map(({ project, userFileNames }) =>
    project.program.getSemanticDiagnostics(userFileNames).then(
      (diags) => ({ ok: true as const, diags }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  );

  try {
    for (let i = 0; i < prepared.allLoadedUserFiles.length; i += CONTEXTUAL_CONCURRENCY) {
      prepared.fileEnv.checkAborted();
      // Every file in a batch borrows the same snapshot, including during cancellation.
      const batch = await Promise.allSettled(
        prepared.allLoadedUserFiles
          .slice(i, i + CONTEXTUAL_CONCURRENCY)
          .map((loaded) => scanSingleFile(loaded, prepared.fileEnv)),
      );
      const failed = batch.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  } catch (error) {
    await Promise.all(semanticCheckJobs);
    throw error;
  }

  const semanticResults = await Promise.all(semanticCheckJobs);
  return prepared.finalize(semanticResults);
}
