import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Effect, Schema, type Scope } from "effect";

import { ENGINE_CONTENT_MAPPER_DIR } from "./controlledConfig";
import { resolveTscExecutable } from "../lsp/resolveTsc";
import { loadTsApi, type TsApiModules, type TsSnapshot } from "../lsp/tsApi";
import type { LspExecutableError } from "../lsp/types";

export class DiskSnapshotError extends Schema.TaggedError<DiskSnapshotError>()(
  "DiskSnapshotError",
  {
    tsconfigPath: Schema.String,
    message: Schema.String,
  },
) {}

/**
 * Validates and normalizes an OS filesystem path for TS 7.1.1-rc `API.createSnapshot` / `fileNotifications`.
 *
 * Explicitly rejects `file://` URIs because TS 7.1.1-rc's Go IPC layer panics with
 * `invalid file URI: file://file%3A///...` when given a URI where a filesystem path is expected.
 */
export function assertDiskFilePath(inputPath: string): Effect.Effect<string, DiskSnapshotError> {
  if (inputPath.startsWith("file://")) {
    return Effect.fail(
      new DiskSnapshotError({
        tsconfigPath: inputPath,
        message: `Expected raw filesystem path, not file:// URI (TS 7.1.1-rc panics on URIs): ${inputPath}`,
      }),
    );
  }
  const normalized = resolve(inputPath);
  if (!existsSync(normalized)) {
    return Effect.fail(
      new DiskSnapshotError({
        tsconfigPath: normalized,
        message: `File does not exist on disk: ${normalized}`,
      }),
    );
  }
  return Effect.succeed(normalized);
}

export interface DiskSnapshotSessionOptions {
  /** Absolute project root directory. */
  readonly projectRoot: string;
  /** Optional explicit TS 7 native binary path. */
  readonly executable?: string;
  /** Optional TS 7 API module loader override. */
  readonly loadTsApi?: () => Promise<TsApiModules>;
}

export interface DiskSnapshotSession {
  readonly projectRoot: string;
  readonly tsApi: TsApiModules;
  /**
   * Acquires a fresh disk-only `TsSnapshot` for `tsconfigPath` (never reusing editor LSP overlays
   * and never calling `snapshot.update`, which does not reload modified disk files on TS 7.1.1-rc).
   */
  readonly acquireSnapshot: (
    tsconfigPath: string | readonly string[],
  ) => Effect.Effect<TsSnapshot, DiskSnapshotError, Scope.Scope>;
  /** Runs `use` against a fresh disk-only `TsSnapshot` and disposes the snapshot on exit. */
  readonly withSnapshot: <A, E, R>(
    tsconfigPath: string | readonly string[],
    use: (snapshot: TsSnapshot, tsApi: TsApiModules) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | DiskSnapshotError, R>;
}

/**
 * Acquires a standalone disk-only TS 7.1.1-rc `API` process bound to `Scope`.
 *
 * Security & isolation guarantees:
 * 1. Spawns a dedicated `API` process WITHOUT `runExternalCode` — completely isolated from editor
 *    LSP unsaved `didOpen`/`didChange` overlays and unable to execute external content mappers.
 * 2. Every scan creates a fresh `api.createSnapshot({ openProjects: [tsconfigPath] })` and disposes
 *    it when done so real disk edits are always observed accurately (~13–15 ms warm).
 */
export function acquireDiskSnapshotSession(
  options: DiskSnapshotSessionOptions,
): Effect.Effect<DiskSnapshotSession, DiskSnapshotError | LspExecutableError, Scope.Scope> {
  return Effect.gen(function* () {
    const projectRoot = resolve(options.projectRoot);
    // Always resolve the engine-bundled TS 7 binary (never a project-supplied node_modules binary).
    const executable =
      options.executable ?? (yield* resolveTscExecutable(ENGINE_CONTENT_MAPPER_DIR)).executable;
    const tsApi = yield* loadTsApi(projectRoot, options.loadTsApi);

    const api = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new tsApi.async.API({
            cwd: projectRoot,
            tsserverPath: executable,
            runExternalCode: false,
          }),
      ),
      (instance) => Effect.promise(() => instance.close()).pipe(Effect.ignore),
    );

    const acquireSnapshot = (
      tsconfigPath: string | readonly string[],
    ): Effect.Effect<TsSnapshot, DiskSnapshotError, Scope.Scope> =>
      Effect.gen(function* () {
        const rawList = typeof tsconfigPath === "string" ? [tsconfigPath] : tsconfigPath;
        if (rawList.length === 0) {
          return yield* new DiskSnapshotError({
            tsconfigPath: projectRoot,
            message: "At least one tsconfig path is required to create a disk snapshot",
          });
        }
        const fsPaths: string[] = [];
        for (const p of rawList) {
          fsPaths.push(yield* assertDiskFilePath(p));
        }
        return yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => api.createSnapshot({ openProjects: fsPaths }),
            catch: (error) =>
              new DiskSnapshotError({
                tsconfigPath: fsPaths[0]!,
                message: `Failed to create disk snapshot: ${error instanceof Error ? error.message : String(error)}`,
              }),
          }),
          (snapshot) => Effect.promise(() => snapshot.dispose()).pipe(Effect.ignore),
        );
      });

    const withSnapshot = <A, E, R>(
      tsconfigPath: string | readonly string[],
      use: (snapshot: TsSnapshot, modules: TsApiModules) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | DiskSnapshotError, R> =>
      Effect.scoped(
        Effect.gen(function* () {
          const snapshot = yield* acquireSnapshot(tsconfigPath);
          return yield* use(snapshot, tsApi);
        }),
      );

    return {
      projectRoot,
      tsApi,
      acquireSnapshot,
      withSnapshot,
    };
  });
}

/**
 * Convenience helper that creates a standalone disk-only `TsSnapshot` for `tsconfigPath`
 * (strictly isolated from any editor LSP overlays) and closes both snapshot and API on scope exit.
 */
export function createDiskSnapshot(
  tsconfigPath: string | readonly string[],
  options: DiskSnapshotSessionOptions,
): Effect.Effect<
  { readonly snapshot: TsSnapshot; readonly tsApi: TsApiModules },
  DiskSnapshotError | LspExecutableError,
  Scope.Scope
> {
  return Effect.gen(function* () {
    const session = yield* acquireDiskSnapshotSession(options);
    const snapshot = yield* session.acquireSnapshot(tsconfigPath);
    return { snapshot, tsApi: session.tsApi };
  });
}
