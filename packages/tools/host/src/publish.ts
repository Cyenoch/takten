import { lstatSync } from "node:fs";
import { basename, join } from "node:path";

import { Effect, Schema, Scope } from "effect";

import { LeaseError } from "./lease";
import {
  isSingleSegment,
  mustRename,
  NEXT,
  openDestination,
  pathFailure,
  present,
  PublishPathError,
  type Dir,
} from "./publishDir";
import type { RenameResult } from "./renames";

export { mustRename, PublishPathError, type Dir } from "./publishDir";

/*
 * Publication modes:
 *
 * - `publishNewFile` stages one large artifact and installs it only if the destination is absent.
 *
 * - `publishOutput` replaces one fixed directory (`dist/web`) for readers outside our control (a static host, the
 *   WeChat developer tools). POSIX exchanges it in one `renameat` call; Windows has no directory exchange, so it moves
 *   the old directory aside and the new one in (see `WindowsDir.install`).
 * - `publishRelease` adds an immutable generation to a release stream directory and switches its `release.json`
 *   in one rename. Readers resolve the manifest once and keep using that generation's paths. Published generations
 *   are never removed automatically; `pruneReleases` removes all but the current and the previous one on request.
 */

export class PublishOwnershipError extends Schema.TaggedError<PublishOwnershipError>()(
  "PublishOwnershipError",
  { path: Schema.String, problem: Schema.String },
) {
  override get message(): string {
    return `refusing to replace ${this.path}: ${this.problem}`;
  }
}

export class PublishStageError extends Schema.TaggedError<PublishStageError>()(
  "PublishStageError",
  { from: Schema.String, to: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `failed to stage ${this.from} for ${this.to}: ${String(this.cause)}`;
  }
}

export class PublishCommitError extends Schema.TaggedError<PublishCommitError>()(
  "PublishCommitError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `failed to commit ${this.path}: ${String(this.cause)}`;
  }
}

export class PublishPruneError extends Schema.TaggedError<PublishPruneError>()(
  "PublishPruneError",
  {
    removed: Schema.Array(Schema.String),
    failures: Schema.Array(Schema.Struct({ path: Schema.String, problem: Schema.String })),
  },
) {
  override get message(): string {
    const details = this.failures.map((item) => `${item.path}: ${item.problem}`).join("; ");
    return `Removed ${this.removed.length} old generation(s); failed to remove ${this.failures.length}: ${details}`;
  }
}

export type PublishError =
  LeaseError | PublishPathError | PublishOwnershipError | PublishStageError | PublishCommitError;

/** Proves that a non-empty directory was written by this publisher: `file` inside it contains `marker`. */
export interface OwnershipMark {
  readonly file: string;
  readonly marker: string;
}

export interface PublishOptions {
  /** Every destination must stay strictly inside this directory, with no links below it. */
  readonly boundaryRoot?: string;
  /** Maximum wait for the destination's lease. Defaults to 60_000 ms. */
  readonly leaseTimeoutMs?: number;
}

/**
 * Whether `leaf` is a directory this publisher may replace: missing, empty, or carrying `mark`. Returns whether it
 * exists.
 */
const checkOwnership = Effect.fnUntraced(function* (
  parent: Dir,
  leaf: string,
  path: string,
  mark: OwnershipMark,
): Effect.fn.Return<boolean, PublishPathError | PublishOwnershipError, Scope.Scope> {
  const kind = yield* Effect.try({ try: () => parent.kind(leaf), catch: pathFailure(path) });
  if (kind === "missing") return false;
  if (kind === "symlink") {
    return yield* new PublishPathError({ path, problem: "destination cannot be a symbolic link" });
  }
  if (kind !== "dir") {
    return yield* new PublishOwnershipError({ path, problem: "expected a directory destination" });
  }
  const dir = yield* present(yield* parent.open(leaf, false), path);
  const entries = yield* Effect.try({ try: () => dir.list(), catch: pathFailure(path) });
  if (entries.length === 0) return true;
  const text = yield* Effect.try({
    try: () => (dir.kind(mark.file) === "file" ? dir.read(mark.file).toString() : ""),
    catch: (cause) => new PublishOwnershipError({ path, problem: String(cause) }),
  });
  if (!text.includes(mark.marker)) {
    return yield* new PublishOwnershipError({
      path,
      problem: `it is not empty and lacks the ownership mark ${mark.marker} in ${mark.file}`,
    });
  }
  return true;
  // Scoped, because Windows cannot move a directory that is still open.
}, Effect.scoped);

// --- Directories this publisher makes --------------------------------------

/**
 * In every staging directory and generation, with the marker of its publisher. Nothing without it is ever removed: a
 * publisher that is killed before it wrote the mark leaves an empty directory, which stays.
 */
const OWNER_MARK = ".publish-owner";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const lockName = (leaf: string): string => `.${leaf}.publish.lock`;

const makeOwned = Effect.fnUntraced(function* (dir: Dir, name: string, marker: string) {
  const made = yield* present(yield* dir.open(name, true), join(dir.path, name));
  yield* Effect.try({
    try: () => {
      // Readers may be reading the one that is there.
      if (made.kind(OWNER_MARK) === "missing") made.write(OWNER_MARK, `${marker}\n`);
    },
    catch: pathFailure(join(made.path, OWNER_MARK)),
  });
  return made;
});

const isOwned = Effect.fnUntraced(function* (dir: Dir, name: string, marker: string) {
  const path = join(dir.path, name);
  const kind = yield* Effect.try({ try: () => dir.kind(name), catch: pathFailure(path) });
  if (kind !== "dir") return false;
  const owned = yield* present(yield* dir.open(name, false), path);
  return yield* Effect.try({
    try: () =>
      owned.kind(OWNER_MARK) === "file" && owned.read(OWNER_MARK).toString().trimEnd() === marker,
    catch: pathFailure(join(path, OWNER_MARK)),
  });
}, Effect.scoped);

/** Removes the mark last, so that what an interrupted removal leaves can still be recognized. */
const removeOwned = Effect.fnUntraced(function* (dir: Dir, name: string) {
  const path = join(dir.path, name);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const owned = yield* dir.open(name, false);
      if (!owned) return;
      yield* Effect.try({
        try: () => {
          for (const entry of owned.list()) if (entry !== OWNER_MARK) owned.remove(entry);
        },
        catch: pathFailure(path),
      });
    }),
  );
  yield* Effect.try({ try: () => dir.remove(name), catch: pathFailure(path) });
});

/** For what was staged but is not published: what stays only costs disk space, so a failure does not fail the build. */
const orWarn = <R>(cleanup: Effect.Effect<void, PublishPathError, R>) =>
  Effect.catch(cleanup, (error) => Effect.logWarning(`could not clean up: ${error.message}`));

/** Removes the staging directories of crashed publishes. The caller holds the lease, so none of them is in use. */
const sweepStaging = Effect.fnUntraced(function* (dir: Dir, staging: RegExp, marker: string) {
  for (const name of yield* Effect.try({ try: () => dir.list(), catch: pathFailure(dir.path) })) {
    if (staging.test(name) && (yield* isOwned(dir, name, marker))) yield* removeOwned(dir, name);
  }
});

// ---------------------------------------------------------------------------
// One fixed directory
// ---------------------------------------------------------------------------

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Move one completed artifact into place. Cross-volume copies stay inside private staging. */
export const publishNewFile = Effect.fn("publishNewFile")(function* (
  from: string,
  destination: string,
  options?: Pick<PublishOptions, "boundaryRoot">,
) {
  const file = yield* Effect.try({
    try: () => lstatSync(from).isFile(),
    catch: (cause) => new PublishStageError({ from, to: destination, cause }),
  });
  if (!file) return yield* new PublishPathError({ path: from, problem: "expected a regular file" });
  const { parent, leaf, path } = yield* openDestination(destination, {
    create: true,
    boundaryRoot: options?.boundaryRoot,
  });
  const dir = yield* present(parent, path);
  const name = `.file-publish-${crypto.randomUUID()}`;
  yield* Effect.addFinalizer(() => orWarn(removeOwned(dir, name)));
  const staging = yield* makeOwned(dir, name, "takten file");
  yield* staging
    .take(from, NEXT, true)
    .pipe(Effect.mapError((cause) => new PublishStageError({ from, to: path, cause })));
  yield* Effect.try({
    try: () => dir.install(staging, leaf, false),
    catch: (cause) => new PublishCommitError({ path, cause }),
  });
  return path;
}, Effect.scoped);

export interface PublishOutput {
  /** A directory to publish. */
  readonly from: string;
  /** The directory it replaces. */
  readonly to: string;
  /** Protects an existing non-empty `to` that this publisher did not write. */
  readonly ownership: OwnershipMark;
  /** Moves `from` when it is on the same volume (default); copies it otherwise or when `false`. */
  readonly moveSource?: boolean;
}

/** The open directories of a running `publishOutput`. */
export interface PublishPlace {
  /** The directory that holds the destination. */
  readonly parent: Dir;
  /** The name of the destination in `parent`. */
  readonly leaf: string;
  /** Private to this publish and removed after it. Files written here can be renamed into `parent`. */
  readonly staging: Dir;
}

/** Work that runs under the destination's lease, before and after the new version becomes current. */
export interface PublishSteps<E, R, A> {
  /** A failure leaves the current version in place. */
  readonly beforeCommit?: (place: PublishPlace) => Effect.Effect<void, E, R>;
  /** The new version is current by then, so this cannot fail the publish. What it returns, the publish returns. */
  readonly afterCommit?: (place: PublishPlace) => Effect.Effect<A, never, R>;
}

/**
 * Checks before an expensive build that `destination` stays inside `boundaryRoot`, passes through no link, and is
 * missing, empty, or carries `ownership`.
 */
export const verifyOutputDestination = Effect.fn("verifyOutputDestination")(function* (
  destination: string,
  ownership: OwnershipMark,
  options?: { readonly boundaryRoot?: string },
) {
  const { parent, leaf, path } = yield* openDestination(destination, {
    boundaryRoot: options?.boundaryRoot,
    create: false,
  });
  if (parent) yield* checkOwnership(parent, leaf, path, ownership);
}, Effect.scoped);

/**
 * Replaces the directory `output.to` with `output.from` under an OS lease next to it. The new version is staged beside
 * the destination in `.<leaf>-publish-<id>/next`, and the old one is removed from there. What crashed publishes left is
 * removed only once a new version is in place: on Windows it can be the only copy of the previous one.
 */
export const publishOutput = Effect.fn("publishOutput")(function* <E = never, R = never, A = void>(
  output: PublishOutput,
  options?: PublishOptions & PublishSteps<E, R, A>,
): Effect.fn.Return<A | undefined, PublishError | E, R | Scope.Scope> {
  const isDirectory = yield* Effect.try({
    try: () => lstatSync(output.from).isDirectory(),
    catch: (cause) => new PublishStageError({ from: output.from, to: output.to, cause }),
  });
  if (!isDirectory) {
    return yield* new PublishStageError({
      from: output.from,
      to: output.to,
      cause: new Error("the source is not a directory"),
    });
  }
  const { parent, leaf, path } = yield* openDestination(output.to, {
    boundaryRoot: options?.boundaryRoot,
    create: true,
  });
  const dir = yield* present(parent, path);
  yield* dir.lock(lockName(leaf), options?.leaseTimeoutMs);
  const exists = yield* checkOwnership(dir, leaf, path, output.ownership);

  const { marker } = output.ownership;
  const name = `.${leaf}-publish-${crypto.randomUUID()}`;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const isGone =
        exists &&
        (yield* Effect.try({ try: () => dir.kind(leaf), catch: pathFailure(path) })) === "missing";
      // Then the previous version could not move back and is only here.
      if (!isGone) yield* removeOwned(dir, name);
    }).pipe(orWarn),
  );
  const staging = yield* makeOwned(dir, name, marker);
  yield* staging
    .take(output.from, NEXT, output.moveSource ?? true)
    .pipe(
      Effect.mapError((cause) => new PublishStageError({ from: output.from, to: path, cause })),
    );
  if (options?.beforeCommit) yield* options.beforeCommit({ parent: dir, leaf, staging });
  yield* Effect.try({
    try: () => dir.install(staging, leaf, exists),
    catch: (cause) => new PublishCommitError({ path, cause }),
  });
  const crashed = new RegExp(`^\\.${escapeRegExp(leaf)}-publish-(?!${name.slice(-36)})${UUID}$`);
  yield* orWarn(sweepStaging(dir, crashed, marker));
  return options?.afterCommit
    ? yield* options.afterCommit({ parent: dir, leaf, staging })
    : undefined;
}, Effect.scoped);

// ---------------------------------------------------------------------------
// Release streams
// ---------------------------------------------------------------------------

/**
 * A directory that owns one release: its `release.json`, its lease and every generation.
 *
 * ```text
 * .<name>.publish.lock             lease for publishing and pruning
 * <name>/.publish-owner            ownership mark
 * <name>/release.json              the current generation; replaced in one rename
 * <name>/<id>/                     a generation, immutable once published, with its own `.publish-owner`
 * <name>/<id>/bundle               the program
 * <name>/<id>/artifacts/<file>     what is handed out with it, e.g. installers
 * <name>/.stage-<id>/              a generation being written; never published
 * ```
 */
export interface ReleaseStream {
  readonly directory: string;
  /** Written into the ownership mark, `release.json` and every generation. */
  readonly marker: string;
}

/** What a generation is made of. Everything is moved in, or copied when it is on another volume. */
export interface ReleaseContent {
  /** A staged file or directory. */
  readonly bundle: string;
  /** Staged files. They keep their names, so no two of them have the same one. */
  readonly artifacts: readonly string[];
}

const GenerationId = Schema.String.check(Schema.isPattern(new RegExp(`^${UUID}$`)));
const FileName = Schema.String.check(
  Schema.makeFilter((name) => (isSingleSegment(name) ? undefined : "expected a file name")),
);

export const Release = Schema.Struct({
  version: Schema.Literal(1),
  marker: Schema.String,
  generation: GenerationId,
  /** The generation this one replaced; `pruneReleases` keeps it. */
  previous: Schema.optionalKey(GenerationId),
  /** The files in the generation's `artifacts`. */
  artifacts: Schema.Array(FileName),
});
export type Release = typeof Release.Type;

const decodeRelease = Schema.decodeUnknownEffect(Schema.fromJsonString(Release), {
  onExcessProperty: "error",
});

export interface ResolvedRelease {
  readonly generation: string;
  /** The generation directory. */
  readonly directory: string;
  /** Absolute path of the generation's `bundle`. */
  readonly bundle: string;
  /** Absolute paths of the files in the generation's `artifacts`. */
  readonly artifacts: readonly string[];
}

const BUNDLE = "bundle";
const ARTIFACTS = "artifacts";

const resolveRelease = (dir: Dir, { generation, artifacts }: Release): ResolvedRelease => {
  const directory = join(dir.path, generation);
  return {
    generation,
    directory,
    bundle: join(directory, BUNDLE),
    artifacts: artifacts.map((name) => join(directory, ARTIFACTS, name)),
  };
};

const MANIFEST = "release.json";
const NEXT_MANIFEST = ".release.json";
const STAGED_GENERATION = new RegExp(`^\\.stage-${UUID}$`);
const GENERATION = new RegExp(`^(?:\\.stage-)?${UUID}$`);

/** Checks before an expensive build that `stream` stays inside `boundaryRoot`, passes no link, and is ours or empty. */
export const verifyReleaseStream = (
  stream: ReleaseStream,
  options?: Pick<PublishOptions, "boundaryRoot">,
) =>
  verifyOutputDestination(stream.directory, { file: OWNER_MARK, marker: stream.marker }, options);

/** Opens the directory of a stream. `lock` runs before anything in it is looked at; readers need none. */
const openStream = Effect.fnUntraced(function* <E>(
  stream: ReleaseStream,
  boundaryRoot: string | undefined,
  create: boolean,
  lock: (parent: Dir, leaf: string) => Effect.Effect<void, E, Scope.Scope>,
) {
  const { parent, leaf, path } = yield* openDestination(stream.directory, { boundaryRoot, create });
  if (!parent) return undefined;
  const kind = yield* Effect.try({ try: () => parent.kind(leaf), catch: pathFailure(path) });
  if (kind === "missing" && !create) return undefined;
  yield* lock(parent, leaf);
  yield* checkOwnership(parent, leaf, path, { file: OWNER_MARK, marker: stream.marker });
  return create ? yield* makeOwned(parent, leaf, stream.marker) : yield* parent.open(leaf, false);
});

const openStreamLocked = (
  stream: ReleaseStream,
  options: PublishOptions | undefined,
  create: boolean,
) =>
  openStream(stream, options?.boundaryRoot, create, (parent, leaf) =>
    parent.lock(lockName(leaf), options?.leaseTimeoutMs),
  );

const readManifest = Effect.fnUntraced(function* (dir: Dir, marker: string) {
  const path = join(dir.path, MANIFEST);
  const text = yield* Effect.try({
    try: () => (dir.kind(MANIFEST) === "missing" ? undefined : dir.read(MANIFEST).toString()),
    catch: (cause) => new PublishOwnershipError({ path, problem: String(cause) }),
  });
  if (text === undefined) return undefined;
  const release = yield* decodeRelease(text).pipe(
    Effect.mapError(
      (cause) => new PublishOwnershipError({ path, problem: `invalid manifest: ${cause.message}` }),
    ),
  );
  if (release.marker !== marker) {
    return yield* new PublishOwnershipError({
      path,
      problem: `marker ${JSON.stringify(release.marker)} is not ${JSON.stringify(marker)}`,
    });
  }
  return release;
});

/** Writes a generation into `.stage-<id>`: its mark, its content, and the manifest that will publish it. */
const stageGeneration = Effect.fnUntraced(function* (
  dir: Dir,
  staged: string,
  content: ReleaseContent,
  release: Release,
) {
  const generation = yield* makeOwned(dir, staged, release.marker);
  const path = join(generation.path, ARTIFACTS);
  const artifacts = yield* present(yield* generation.open(ARTIFACTS, true), path);
  const take = (into: Dir, from: string, name: string) =>
    Effect.mapError(
      into.take(from, name, true),
      (cause) => new PublishStageError({ from, to: join(into.path, name), cause }),
    );
  yield* take(generation, content.bundle, BUNDLE);
  for (const from of content.artifacts) yield* take(artifacts, from, basename(from));
  yield* Effect.try({
    try: () => generation.write(NEXT_MANIFEST, `${JSON.stringify(release, null, 2)}\n`),
    catch: pathFailure(generation.path),
  });
}, Effect.scoped);

/**
 * Writes `content` into a new generation of `stream` and makes it current by replacing `release.json` in one rename.
 * Earlier generations stay until `pruneReleases`; staged generations left by a crash are removed first.
 */
export const publishRelease = Effect.fn("publishRelease")(function* (
  stream: ReleaseStream,
  content: ReleaseContent,
  options?: PublishOptions,
): Effect.fn.Return<ResolvedRelease, PublishError, Scope.Scope> {
  const dir = yield* present(yield* openStreamLocked(stream, options, true), stream.directory);
  const current = yield* readManifest(dir, stream.marker);
  yield* orWarn(sweepStaging(dir, STAGED_GENERATION, stream.marker));

  const id = crypto.randomUUID();
  const staged = `.stage-${id}`;
  const release: Release = {
    version: 1,
    marker: stream.marker,
    generation: id,
    ...(current && { previous: current.generation }),
    artifacts: content.artifacts.map((from) => basename(from)),
  };
  // After the commit nothing has this name any more.
  yield* Effect.addFinalizer(() => orWarn(removeOwned(dir, staged)));
  yield* stageGeneration(dir, staged, content, release);

  // Renaming `.stage-<id>` to `<id>` ends "never published"; replacing `release.json` publishes it.
  const manifest = join(dir.path, MANIFEST);
  const commit = (what: string, rename: () => RenameResult) =>
    Effect.try({
      try: () => mustRename(rename(), what),
      catch: (cause) => new PublishCommitError({ path: manifest, cause }),
    });
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      yield* commit(`naming generation ${id}`, () => dir.rename(staged, dir, id, "new"));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const generation = yield* present(yield* dir.open(id, false), join(dir.path, id));
          yield* commit(`replacing ${manifest}`, () =>
            generation.rename(NEXT_MANIFEST, dir, MANIFEST, "replace"),
          );
        }),
      );
    }),
  );
  return resolveRelease(dir, release);
}, Effect.scoped);

/** Resolves the current generation of `stream`. Its paths stay valid until `pruneReleases` removes it. */
export const readRelease = Effect.fn("readRelease")(function* (
  stream: ReleaseStream,
  options?: Pick<PublishOptions, "boundaryRoot">,
): Effect.fn.Return<ResolvedRelease, PublishPathError | PublishOwnershipError, Scope.Scope> {
  const dir = yield* openStream(stream, options?.boundaryRoot, false, () => Effect.void);
  const release = dir ? yield* readManifest(dir, stream.marker) : undefined;
  if (!dir || !release) {
    return yield* new PublishOwnershipError({
      path: stream.directory,
      problem: "nothing has been published",
    });
  }
  if (!(yield* dir.open(release.generation, false))) {
    return yield* new PublishOwnershipError({
      path: join(dir.path, release.generation),
      problem: "the current generation is missing",
    });
  }
  return resolveRelease(dir, release);
}, Effect.scoped);

/**
 * Removes every generation of `stream` except the current and the previous one, and staged generations left by
 * crashes. Only directories that carry the stream's marker are touched. A reader that resolved an older generation
 * loses it here, so run this only when no such reader runs. Returns the removed paths.
 */
export const pruneReleases = Effect.fn("pruneReleases")(function* (
  stream: ReleaseStream,
  options?: PublishOptions,
): Effect.fn.Return<readonly string[], PublishError | PublishPruneError, Scope.Scope> {
  const dir = yield* openStreamLocked(stream, options, false);
  if (!dir) return [];
  const release = yield* readManifest(dir, stream.marker);
  const keep = new Set([release?.generation, release?.previous]);
  const removed: string[] = [];
  const failures: { path: string; problem: string }[] = [];
  for (const name of yield* Effect.try({ try: () => dir.list(), catch: pathFailure(dir.path) })) {
    if (!GENERATION.test(name) || keep.has(name)) continue;
    const path = join(dir.path, name);
    const outcome = yield* isOwned(dir, name, stream.marker).pipe(
      Effect.tap((owned) => (owned ? removeOwned(dir, name) : Effect.void)),
      Effect.result,
    );
    if (outcome._tag === "Failure") failures.push({ path, problem: outcome.failure.problem });
    else if (outcome.success) removed.push(path);
  }
  if (failures.length > 0) return yield* new PublishPruneError({ removed, failures });
  return removed;
}, Effect.scoped);
