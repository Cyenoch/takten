import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const ManifestLibrarySchema = Schema.Struct({
  path: Schema.NonEmptyString,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});

/** Subset of `native.json` validated before spawning a standalone native playtest process. */
export const NativePlaytestManifestSchema = Schema.Struct({
  target: Schema.Literal("native"),
  aot: Schema.Literal(true),
  platform: Schema.NonEmptyString,
  buildId: Schema.NonEmptyString,
  executable: Schema.NonEmptyString,
  bundle: Schema.optionalKey(Schema.NonEmptyString),
  libraries: Schema.Array(ManifestLibrarySchema),
});
export type NativePlaytestManifest = typeof NativePlaytestManifestSchema.Type;

export class NativePlaytestError extends Schema.TaggedError<NativePlaytestError>()(
  "NativePlaytestError",
  {
    path: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[desktop/native-playtest] ${this.path}: ${this.reason}`;
  }
}

export interface NativePlaytestHandle {
  readonly executable: string;
  readonly buildDir: string;
  readonly manifest: NativePlaytestManifest;
  readonly exitCode: Effect.Effect<number, NativePlaytestError>;
}

export interface NativePlaytestOptions {
  /** Directory containing `native.json` and the built native game executable (e.g. `<project>/dist/native`). */
  readonly buildDir: string;
  /** Optional extra arguments passed to the native executable. */
  readonly args?: readonly string[];
  /** Optional extra environment variables merged with the minimal launch environment. */
  readonly env?: Readonly<Record<string, string>>;
}

const decodeManifest = Schema.decodeUnknownEffect(NativePlaytestManifestSchema);

async function resolveContainedFile(root: string, relPath: string): Promise<string> {
  if (isAbsolute(relPath) || relPath.includes("\0") || relPath.includes("\\")) {
    throw new Error(`unsafe relative path "${relPath}"`);
  }
  const canonicalRoot = await realpath(root);
  const parts = relPath.split("/");
  let cur = canonicalRoot;
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") {
      throw new Error(`invalid path segment "${part}" in "${relPath}"`);
    }
    cur = join(cur, part);
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing symbolic link at "${cur}"`);
    }
  }
  const finalStat = await lstat(cur);
  if (!finalStat.isFile()) {
    throw new Error(`expected a regular file at "${cur}"`);
  }
  const canonicalFile = await realpath(cur);
  const rel = relative(canonicalRoot, canonicalFile);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`path "${relPath}" escapes build directory`);
  }
  return canonicalFile;
}

/**
 * Reads and validates `<buildDir>/native.json` and verifies that the executable and every
 * declared shared library exist as regular non-symlink files inside `buildDir`.
 */
export const resolveNativePlaytest = Effect.fn("resolveNativePlaytest")(function* (
  buildDir: string,
) {
  const absDir = resolve(buildDir);
  const manifestPath = join(absDir, "native.json");
  const raw = yield* Effect.tryPromise({
    try: () => Bun.file(manifestPath).text(),
    catch: (cause) =>
      new NativePlaytestError({
        path: manifestPath,
        reason: `cannot read manifest: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  const parsed = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) =>
      new NativePlaytestError({
        path: manifestPath,
        reason: `invalid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  const manifest = yield* decodeManifest(parsed).pipe(
    Effect.mapError((err) => new NativePlaytestError({ path: manifestPath, reason: String(err) })),
  );
  const executable = yield* Effect.tryPromise({
    try: () => resolveContainedFile(absDir, manifest.executable),
    catch: (cause) =>
      new NativePlaytestError({
        path: join(absDir, manifest.executable),
        reason: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  for (const lib of manifest.libraries) {
    const libFile = yield* Effect.tryPromise({
      try: () => resolveContainedFile(absDir, lib.path),
      catch: (cause) =>
        new NativePlaytestError({
          path: join(absDir, lib.path),
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    const actualSha256 = yield* Effect.tryPromise({
      try: async () =>
        new Bun.CryptoHasher("sha256").update(await Bun.file(libFile).bytes()).digest("hex"),
      catch: (cause) =>
        new NativePlaytestError({
          path: libFile,
          reason: `cannot hash library: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    if (actualSha256 !== lib.sha256) {
      return yield* new NativePlaytestError({
        path: libFile,
        reason: `library SHA-256 mismatch: expected ${lib.sha256}, got ${actualSha256}`,
      });
    }
  }
  return { buildDir: absDir, manifest, executable };
});

/**
 * Optional native playtest launcher for the Electrobun editor shell: validates `native.json`
 * and spawns the standalone native game executable inside the caller's Effect `Scope`,
 * terminating the child cleanly when the scope closes.
 */
export const launchNativePlaytest = Effect.fn("launchNativePlaytest")(function* (
  options: NativePlaytestOptions,
) {
  const resolved = yield* resolveNativePlaytest(options.buildDir);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const handle = yield* spawner
    .spawn(
      ChildProcess.make(resolved.executable, [...(options.args ?? [])], {
        cwd: dirname(resolved.executable),
        ...(options.env !== undefined && { env: { ...process.env, ...options.env } }),
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        forceKillAfter: "2 seconds",
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new NativePlaytestError({
            path: resolved.executable,
            reason: `failed to spawn native playtest: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      ),
    );
  const exitCode = handle.exitCode.pipe(
    Effect.mapError(
      (cause) =>
        new NativePlaytestError({
          path: resolved.executable,
          reason: `failed to await native playtest exit: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    ),
  );
  return {
    executable: resolved.executable,
    buildDir: resolved.buildDir,
    manifest: resolved.manifest,
    exitCode,
  } satisfies NativePlaytestHandle;
});
