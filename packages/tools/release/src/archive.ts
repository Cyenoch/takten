import { constants as fsConstants, rmSync } from "node:fs";
import { copyFile, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BuildReport } from "@takten/build";
import { atExit, isPlainRecord, type MiniGameTarget } from "@takten/tools-host";
import { Effect, Exit, FileSystem, type Scope } from "effect";
import type { ChildProcessSpawner } from "effect/process";

import { dependenciesOf } from "./dependencies";
import { errorMessage, ReleaseError } from "./errors";
import { currentCommit } from "./git";
import { LICENSES_FILE } from "./licenses";
import {
  ARCHIVE_FORMAT_VERSION,
  manifestFile,
  readCurrentManifest,
  type Manifest,
} from "./manifest";

const sha256 = (content: Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(content).digest("hex");

/** Settings of one machine, which the host's developer tools keep next to the build. */
const PRIVATE_CONFIG = "project.private.config.json";
/** The developer tools write into it, e.g. when someone changes a setting. */
const HOST_CONFIG = "project.config.json";

const collectRelativeFiles = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const found: string[] = [];
    const stack: string[] = [""];
    while (stack.length > 0) {
      const rel = stack.pop()!;
      const abs = rel === "" ? root : join(root, rel);
      const entries = yield* fs
        .readDirectoryEntries(abs)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({ reason: `cannot read ${abs}: ${errorMessage(cause)}`, cause }),
          ),
        );
      for (const entry of entries) {
        const nextRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.type === "Directory") stack.push(nextRel);
        else if (entry.type === "File" && nextRel !== PRIVATE_CONFIG) found.push(nextRel);
      }
    }
    return found.sort();
  });

const hashFiles = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* collectRelativeFiles(dir);
    return yield* Effect.forEach(
      paths,
      (path) =>
        fs.readFile(join(dir, path)).pipe(
          Effect.map((content) => ({ path, bytes: content.length, sha256: sha256(content) })),
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot read ${join(dir, path)}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        ),
      { concurrency: "unbounded" },
    );
  });

function packageSizes(files: Manifest["files"]): Record<string, number> {
  const sizes: Record<string, number> = { main: 0 };
  for (const { path, bytes } of files) {
    const name = /^subpackages\/([^/]+)\//.exec(path)?.[1] ?? "main";
    sizes[name] = (sizes[name] ?? 0) + bytes;
  }
  return sizes;
}

/** Where archives go without `--archive`. Not in `dist`, which people delete at any time. */
export const defaultArchives = (root: string): string => join(root, "releases");

const isInsideOrSame = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Resolves symlinks on the deepest existing ancestor of `targetPath` and appends any missing tail segments. */
const resolveRealPath = (targetPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let current = resolve(targetPath);
    const tail: string[] = [];
    for (;;) {
      const exists = yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        const realBase = yield* fs.realPath(current).pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot inspect ${current}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        );
        return tail.length === 0 ? realBase : join(realBase, ...tail.reverse());
      }
      const parent = dirname(current);
      if (parent === current) return resolve(targetPath);
      tail.push(relative(parent, current));
      current = parent;
    }
  });

/**
 * Keeps what is needed to understand errors of a build later: source maps, and a manifest with hashes, sizes, licences
 * and the commit. The same sources give the same bytes. Returns the folder.
 */
export const archiveBuild: (
  report: BuildReport,
  archives?: string,
) => Effect.Effect<
  { readonly dir: string; readonly manifest: Manifest },
  ReleaseError,
  FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fn("Release.archiveBuild")(function* (
  report: BuildReport,
  archives = defaultArchives(report.project.root),
) {
  const fs = yield* FileSystem.FileSystem;
  const { project, target, outDir, buildId, sourceMaps, modules, generatedFiles } = report;
  const resolvedOut = resolve(outDir);
  const resolvedArchives = resolve(archives);
  if (isInsideOrSame(resolvedOut, resolvedArchives)) {
    return yield* new ReleaseError({
      reason: `the archive cannot be in ${outDir}, which is uploaded`,
    });
  }
  const realOut = yield* resolveRealPath(resolvedOut);
  const realArchives = yield* resolveRealPath(resolvedArchives);
  if (isInsideOrSame(realOut, realArchives)) {
    return yield* new ReleaseError({
      reason: `the archive cannot be in ${outDir}, which is uploaded`,
    });
  }
  const archivesStat = yield* Effect.tryPromise({
    try: () => lstat(resolvedArchives),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      (cause as NodeJS.ErrnoException).code === "ENOENT"
        ? Effect.succeed(undefined)
        : Effect.fail(
            new ReleaseError({
              reason: `cannot inspect ${archives}: ${errorMessage(cause)}`,
              cause,
            }),
          ),
    ),
  );
  if (archivesStat?.isSymbolicLink()) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link for archive folder: ${archives}`,
    });
  }
  const licensesText = generatedFiles[LICENSES_FILE];
  if (licensesText === undefined) {
    return yield* new ReleaseError({
      reason: `staged build for ${outDir} has no ${LICENSES_FILE}; load releaseCommands before building`,
    });
  }
  const allModules =
    report.workerModules !== undefined && report.workerModules.length > 0
      ? [...new Set([...modules, ...report.workerModules])]
      : modules;
  const dependencies = yield* dependenciesOf(allModules);
  const files = report.files.map(({ path, bytes, sha256: digest }) => ({
    path,
    bytes,
    sha256: digest,
  }));
  const maps = Object.entries(sourceMaps).sort(([a], [b]) => (a < b ? -1 : 1));
  const remote = report.remote
    .map(({ name, asset, content }) => ({ name, asset, bytes: content.length }))
    .sort((a, b) => (a.asset < b.asset ? -1 : 1));
  const manifest: Manifest = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    project: project.config.name,
    target,
    buildId,
    commit: yield* currentCommit(project.root),
    files,
    ...(remote.length > 0 && {
      remote: { url: project.config.remoteUrl as string, files: remote },
    }),
    packages: packageSizes(files),
    maps: Object.fromEntries(maps.map(([script]) => [script, `maps/${script}.map`])),
    dependencies: dependencies.map(({ name, version, license }) => ({ name, version, license })),
  };
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  // Builds with one id have the same code, but their images can differ.
  const hash = sha256(new TextEncoder().encode(json)).slice(0, 8);
  const dir = join(archives, `${target}-${buildId}-${hash}`);
  const dirStat = yield* Effect.tryPromise({
    try: () => lstat(dir),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      (cause as NodeJS.ErrnoException).code === "ENOENT"
        ? Effect.succeed(undefined)
        : Effect.fail(
            new ReleaseError({
              reason: `cannot inspect ${dir}: ${errorMessage(cause)}`,
              cause,
            }),
          ),
    ),
  );
  if (dirStat?.isSymbolicLink()) {
    return yield* new ReleaseError({
      reason: `refusing symbolic link for archive folder: ${dir}`,
    });
  }
  // It was made from the same build, and may hold receipts of uploads.
  const alreadyArchived = yield* fs.exists(manifestFile(dir)).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseError({
          reason: `cannot inspect ${manifestFile(dir)}: ${errorMessage(cause)}`,
          cause,
        }),
    ),
  );
  if (alreadyArchived) return { dir, manifest };
  yield* fs
    .makeDirectory(archives, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({ reason: `cannot create ${archives}: ${errorMessage(cause)}`, cause }),
      ),
    );
  yield* Effect.scoped(
    Effect.gen(function* () {
      const staging = yield* fs
        .makeTempDirectoryScoped({ directory: archives, prefix: ".new-" })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot create staging folder in ${archives}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        );
      for (const [script, map] of maps) {
        const targetMap = join(staging, `maps/${script}.map`);
        yield* fs.makeDirectory(dirname(targetMap), { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot write ${targetMap}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        );
        yield* fs.writeFileString(targetMap, map).pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot write ${targetMap}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        );
      }
      yield* fs.writeFileString(join(staging, LICENSES_FILE), licensesText).pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({
              reason: `cannot write ${join(staging, LICENSES_FILE)}: ${errorMessage(cause)}`,
              cause,
            }),
        ),
      );
      if (report.target !== "web" && report.target !== "native" && report.target !== "cloudflare") {
        yield* fs.writeFile(join(staging, HOST_CONFIG), report.hostConfig).pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot write ${join(staging, HOST_CONFIG)}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        );
      }
      yield* fs.writeFileString(manifestFile(staging), json).pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({
              reason: `cannot write ${manifestFile(staging)}: ${errorMessage(cause)}`,
              cause,
            }),
        ),
      );
      yield* Effect.uninterruptible(
        fs.rename(staging, dir).pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot move staging folder to ${dir}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        ),
      );
    }),
  );
  return { dir, manifest };
});

/**
 * Copies the regular files of `sourceDir` (excluding `project.private.config.json`, refusing symbolic links) into a
 * scoped private temporary directory so validation and the host upload tool operate on the exact same immutable bytes.
 */
export const snapshotBuild: (
  sourceDir: string,
  target: MiniGameTarget,
) => Effect.Effect<string, ReleaseError, FileSystem.FileSystem | Scope.Scope> = Effect.fn(
  "Release.snapshotBuild",
)(function* (sourceDir: string, target: MiniGameTarget) {
  const fs = yield* FileSystem.FileSystem;
  const rootStat = yield* Effect.tryPromise({
    try: () => lstat(sourceDir),
    catch: (cause) => {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
        return new ReleaseError({
          reason: `there is no build in ${sourceDir}; run takten release --target ${target}`,
          cause,
        });
      }
      return new ReleaseError({
        reason: `cannot inspect ${sourceDir}: ${errorMessage(cause)}`,
        cause,
      });
    },
  });
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return yield* new ReleaseError({
      reason: `${sourceDir} must be a directory, not a symbolic link or file`,
    });
  }

  const copyDir = (snapshotDir: string, rel: string): Effect.Effect<void, ReleaseError> =>
    Effect.gen(function* () {
      const fromDir = rel === "" ? sourceDir : join(sourceDir, rel);
      const entries = yield* fs
        .readDirectory(fromDir)
        .pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({ reason: `cannot read ${fromDir}: ${errorMessage(cause)}`, cause }),
          ),
        );
      for (const name of entries) {
        const relPath = rel === "" ? name : `${rel}/${name}`;
        if (relPath === PRIVATE_CONFIG) continue;
        const srcPath = join(sourceDir, relPath);
        const dstPath = join(snapshotDir, relPath);
        const info = yield* Effect.tryPromise({
          try: () => lstat(srcPath),
          catch: (cause) =>
            new ReleaseError({
              reason: `cannot inspect ${srcPath}: ${errorMessage(cause)}`,
              cause,
            }),
        });
        if (info.isSymbolicLink()) {
          return yield* new ReleaseError({
            reason: `refusing symbolic link in build output: ${srcPath}`,
          });
        }
        if (info.isDirectory()) {
          yield* fs.makeDirectory(dstPath, { mode: 0o700 }).pipe(
            Effect.mapError(
              (cause) =>
                new ReleaseError({
                  reason: `cannot create ${dstPath}: ${errorMessage(cause)}`,
                  cause,
                }),
            ),
          );
          yield* copyDir(snapshotDir, relPath);
        } else if (info.isFile()) {
          yield* Effect.tryPromise({
            try: () => copyFile(srcPath, dstPath, fsConstants.COPYFILE_EXCL),
            catch: (cause) =>
              new ReleaseError({
                reason: `cannot copy ${srcPath}: ${errorMessage(cause)}`,
                cause,
              }),
          });
        } else {
          return yield* new ReleaseError({
            reason: `unsupported entry in build output: ${srcPath}`,
          });
        }
      }
    });

  // Keep only temp directory creation + `atExit` registration inside `acquireRelease` (uninterruptible)
  // so the recursive build copy runs interruptibly while still cleaning up on failure, interrupt, or SIGTERM.
  const { dir: snapshotDir, forget } = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const dir = yield* fs.makeTempDirectory({ prefix: "engine-upload-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({
              reason: `cannot create temporary upload folder: ${errorMessage(cause)}`,
              cause,
            }),
        ),
      );
      const forgetExit = atExit(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      return { dir, forget: forgetExit };
    }),
    ({ dir, forget: forgetExit }) =>
      fs
        .remove(dir, { recursive: true, force: true })
        .pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => forgetExit()))),
  );
  yield* copyDir(snapshotDir, "").pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit)
        ? fs
            .remove(snapshotDir, { recursive: true, force: true })
            .pipe(Effect.ignore, Effect.ensuring(Effect.sync(() => forget())))
        : Effect.void,
    ),
  );
  return snapshotDir;
});

type FieldValidator = (value: unknown) => boolean;

const isString: FieldValidator = (value) => typeof value === "string";
const isOptionalString: FieldValidator = (value) =>
  value === undefined || typeof value === "string";
const isOptionalBoolean: FieldValidator = (value) =>
  value === undefined || typeof value === "boolean";
const isOptionalPlainObject: FieldValidator = (value) =>
  value === undefined || isPlainRecord(value);
const isStringArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const WECHAT_LIB_VERSIONS = new Set(["", "development", "latest", "trial", "widelyUsed"]);
const isWeChatLibVersion: FieldValidator = (value) =>
  value === undefined ||
  (typeof value === "string" && (WECHAT_LIB_VERSIONS.has(value) || /^\d+\.\d+\.\d+$/.test(value)));

const WECHAT_TAB_INDENTS = new Set(["auto", "insertSpaces", "tab"]);
const isWeChatEditorSetting: FieldValidator = (value) => {
  if (value === undefined) return true;
  if (!isPlainRecord(value)) return false;
  const { tabIndent, tabSize } = value;
  if (
    tabIndent !== undefined &&
    (typeof tabIndent !== "string" || !WECHAT_TAB_INDENTS.has(tabIndent))
  ) {
    return false;
  }
  return (
    tabSize === undefined ||
    tabSize === "\t" ||
    (typeof tabSize === "number" && Number.isFinite(tabSize))
  );
};

const isWeChatConditionGroup = (group: unknown): boolean =>
  group === undefined ||
  (isPlainRecord(group) &&
    (group.current === undefined ||
      (typeof group.current === "number" && Number.isFinite(group.current))) &&
    (group.list === undefined || (Array.isArray(group.list) && group.list.every(isPlainRecord))));

const isWeChatCondition: FieldValidator = (value) =>
  value === undefined ||
  (isPlainRecord(value) &&
    ["game", "gamePlugin", "plugin", "miniprogram"].every((key) =>
      isWeChatConditionGroup(value[key]),
    ));

const isWeChatWatchOptions: FieldValidator = (value) =>
  value === undefined ||
  (isPlainRecord(value) && (value.ignore === undefined || isStringArray(value.ignore)));

const isWeChatStaticServerOptions: FieldValidator = (value) =>
  value === undefined ||
  (isPlainRecord(value) && (value.servePath === undefined || typeof value.servePath === "string"));

const isWeChatDebugOptions: FieldValidator = (value) =>
  value === undefined ||
  (isPlainRecord(value) &&
    (value.hideInDevtools === undefined || isStringArray(value.hideInDevtools)));

/**
 * Top-level `project.config.json` fields proven in `miniprogram-ci@2.1.31` and `tt-minigame-ide-cli@2.1.2`
 * to leave the uploaded package unchanged (`appid` is verified separately against `takten.json` by `verifyBuildConfig`).
 */
const ALLOWED_TOP_FIELDS: Readonly<Record<MiniGameTarget, ReadonlyMap<string, FieldValidator>>> = {
  wechat: new Map<string, FieldValidator>([
    ["appid", isString],
    ["projectname", isString],
    ["description", isString],
    ["libVersion", isWeChatLibVersion],
    ["editorSetting", isWeChatEditorSetting],
    ["simulatorType", isOptionalString],
    ["simulatorPluginLibVersion", isOptionalPlainObject],
    ["condition", isWeChatCondition],
    ["watchOptions", isWeChatWatchOptions],
    ["staticServerOptions", isWeChatStaticServerOptions],
    ["debugOptions", isWeChatDebugOptions],
  ]),
  douyin: new Map<string, FieldValidator>([
    ["appid", isString],
    ["projectname", isString],
    ["description", isString],
    ["condition", isOptionalPlainObject],
  ]),
};

/**
 * `project.config.json` `setting.*` fields proven in `miniprogram-ci@2.1.31` and `tt-minigame-ide-cli@2.1.2`
 * to be DevTools-only UI/simulator/preview flags never consumed by upload compilation or file filtering.
 */
const ALLOWED_SETTING_FIELDS: Readonly<
  Record<MiniGameTarget, ReadonlyMap<string, FieldValidator>>
> = {
  wechat: new Map(
    [
      "urlCheck",
      "compileHotReLoad",
      "autoAudits",
      "checkInvalidKey",
      "showES6CompileOption",
      "showShadowRootInWxmlPanel",
      "useIsolateContext",
      "useMultiFrameRuntime",
      "useApiHook",
      "useApiHostProcess",
      "useLanDebug",
      "useStaticServer",
      "preloadBackgroundData",
      "lazyloadPlaceholderEnable",
      "coverView",
    ].map((key) => [key, isOptionalBoolean]),
  ),
  douyin: new Map(
    [
      "urlCheck",
      "autoCompile",
      "compileHotReLoad",
      "mockLogin",
      "autoPush",
      "IDEPreviewHotRestartCache",
      "IDEPreviewXScreen",
      "IDEPreviewOpenVConsole",
      "webDetect",
      "previewPreload",
    ].map((key) => [key, isOptionalBoolean]),
  ),
};

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
    );
  }
  return false;
}

const readJsonObject = (filePath: string, reportedPath = filePath) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            reason: `cannot read ${reportedPath}: ${errorMessage(cause)}`,
            cause,
          }),
      ),
    );
    const parsed = yield* Effect.try({
      try: () => JSON.parse(raw) as unknown,
      catch: (cause) =>
        new ReleaseError({ reason: `cannot read ${reportedPath}: ${errorMessage(cause)}`, cause }),
    });
    if (!isPlainRecord(parsed)) {
      return yield* new ReleaseError({ reason: `${reportedPath} must be a JSON object` });
    }
    return parsed;
  });

const readArchivedHostConfig = (archive: string, manifest: Manifest) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const expected = manifest.files.find((file) => file.path === HOST_CONFIG);
    if (!expected) {
      return yield* new ReleaseError({
        reason: `${manifestFile(archive)} has no ${HOST_CONFIG} entry`,
      });
    }
    const archivedPath = join(archive, HOST_CONFIG);
    const bytes = yield* fs.readFile(archivedPath).pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({
            reason: `cannot read ${archivedPath}; run takten release --target ${manifest.target}`,
            cause,
          }),
      ),
    );
    if (sha256(bytes) !== expected.sha256) {
      return yield* new ReleaseError({
        reason: `${archivedPath} does not match ${manifestFile(archive)}`,
      });
    }
    const parsed = yield* Effect.try({
      try: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
      catch: (cause) =>
        new ReleaseError({ reason: `cannot parse ${archivedPath}: ${errorMessage(cause)}`, cause }),
    });
    if (!isPlainRecord(parsed)) {
      return yield* new ReleaseError({ reason: `${archivedPath} must be a JSON object` });
    }
    return parsed;
  });

function diffHostConfig(
  archived: Record<string, unknown>,
  current: Record<string, unknown>,
  target: MiniGameTarget,
): { readonly allowed: string[]; readonly disallowed: string[] } {
  const allowed: string[] = [];
  const disallowed: string[] = [];
  const topFields = ALLOWED_TOP_FIELDS[target];
  const settingFields = ALLOWED_SETTING_FIELDS[target];
  const keys = [...new Set([...Object.keys(archived), ...Object.keys(current)])];
  for (const key of keys) {
    if (key === "setting") {
      if (jsonEqual(archived.setting, current.setting)) continue;
      if (!isPlainRecord(archived.setting) || !isPlainRecord(current.setting)) {
        disallowed.push("setting");
        continue;
      }
      const subKeys = [
        ...new Set([...Object.keys(archived.setting), ...Object.keys(current.setting)]),
      ];
      for (const sub of subKeys) {
        if (jsonEqual(archived.setting[sub], current.setting[sub])) continue;
        const validator = settingFields.get(sub);
        (validator?.(current.setting[sub]) ? allowed : disallowed).push(`setting.${sub}`);
      }
      continue;
    }
    if (jsonEqual(archived[key], current[key])) continue;
    const validator = topFields.get(key);
    (validator?.(current[key]) ? allowed : disallowed).push(key);
  }
  return { allowed, disallowed };
}

/** What differs between a build and its archive, one line per file. */
export const changedFiles: (
  manifest: Manifest,
  dir: string,
) => Effect.Effect<string[], ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.changedFiles",
)(function* (manifest: Manifest, dir: string) {
  const now = new Map((yield* hashFiles(dir)).map((file) => [file.path, file.sha256]));
  const changes: string[] = [];
  for (const { path, sha256: expected } of manifest.files) {
    const found = now.get(path);
    now.delete(path);
    if (found === expected) continue;
    changes.push(`${path} ${found === undefined ? "is missing" : "has changed"}`);
  }
  return [...changes, ...[...now.keys()].map((path) => `${path} is new`)];
});

/**
 * Matches a mini-game build snapshot to an archive whose non-`project.config.json` files match by SHA-256 and whose
 * `project.config.json` differs from the archived copy only in allowed fields for `target`.
 */
export const resolveUploadArchive: (
  target: MiniGameTarget,
  build: string,
  archives: string,
  reportedBuild?: string,
) => Effect.Effect<
  { readonly dir: string; readonly manifest: Manifest },
  ReleaseError,
  FileSystem.FileSystem
> = Effect.fn("Release.resolveUploadArchive")(function* (
  target: MiniGameTarget,
  build: string,
  archives: string,
  reportedBuild = build,
) {
  const resolvedArchives = resolve(archives);
  const own = (yield* listArchives(resolvedArchives)).filter((a) => a.manifest.target === target);
  const currentHashes = new Map((yield* hashFiles(build)).map((file) => [file.path, file.sha256]));
  let bestMatch:
    | {
        readonly entry: { readonly dir: string; readonly manifest: Manifest };
        readonly allowedCount: number;
      }
    | undefined;
  let rejectedFields: readonly string[] | undefined;

  for (const entry of own) {
    const remaining = new Set(currentHashes.keys());
    let nonConfigMatches = true;
    let expectedConfigSha: string | undefined;
    for (const { path, sha256: expected } of entry.manifest.files) {
      const found = currentHashes.get(path);
      remaining.delete(path);
      if (path === HOST_CONFIG) {
        if (found === undefined) {
          nonConfigMatches = false;
          break;
        }
        expectedConfigSha = expected;
        continue;
      }
      if (found !== expected) {
        nonConfigMatches = false;
        break;
      }
    }
    if (!nonConfigMatches || remaining.size > 0 || expectedConfigSha === undefined) continue;

    const archivedConfig = yield* readArchivedHostConfig(entry.dir, entry.manifest);
    if (currentHashes.get(HOST_CONFIG) === expectedConfigSha) return entry;

    const currentConfig = yield* readJsonObject(
      join(build, HOST_CONFIG),
      join(reportedBuild, HOST_CONFIG),
    );
    const { allowed, disallowed } = diffHostConfig(archivedConfig, currentConfig, target);
    if (disallowed.length === 0) {
      if (!bestMatch || allowed.length < bestMatch.allowedCount) {
        bestMatch = { entry, allowedCount: allowed.length };
      }
    } else if (!rejectedFields) {
      rejectedFields = disallowed;
    }
  }

  if (bestMatch) return bestMatch.entry;
  if (rejectedFields) {
    return yield* new ReleaseError({
      reason: `${join(reportedBuild, HOST_CONFIG)} differs from the archived build in ${rejectedFields.join(", ")}, so the host would not upload the archived package; restore them there, or run takten release --target ${target}`,
    });
  }
  return yield* new ReleaseError({
    reason: `the build in ${reportedBuild} is in none of the ${own.length} ${target} archives in ${resolvedArchives}; run takten release --target ${target}`,
  });
});

/** Every current-format archive in the folder `archives`. */
export const listArchives: (
  archives: string,
) => Effect.Effect<
  { readonly dir: string; readonly manifest: Manifest }[],
  ReleaseError,
  FileSystem.FileSystem
> = Effect.fn("Release.listArchives")(function* (archives: string) {
  const fs = yield* FileSystem.FileSystem;
  const present = yield* fs
    .exists(archives)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({ reason: `cannot inspect ${archives}: ${errorMessage(cause)}`, cause }),
      ),
    );
  if (!present) return [];
  const dirEntries = yield* fs
    .readDirectoryEntries(archives)
    .pipe(
      Effect.mapError(
        (cause) =>
          new ReleaseError({ reason: `cannot read ${archives}: ${errorMessage(cause)}`, cause }),
      ),
    );
  const subdirs = dirEntries
    .filter((entry) => entry.type === "Directory")
    .map((entry) => entry.name)
    .sort();
  const entries = yield* Effect.forEach(
    subdirs,
    (name) =>
      Effect.gen(function* () {
        const dir = join(archives, name);
        const hasManifest = yield* fs.exists(manifestFile(dir)).pipe(
          Effect.mapError(
            (cause) =>
              new ReleaseError({
                reason: `cannot inspect ${manifestFile(dir)}: ${errorMessage(cause)}`,
                cause,
              }),
          ),
        );
        if (!hasManifest) return null;
        const manifest = yield* readCurrentManifest(dir);
        return manifest === null ? null : { dir, manifest };
      }),
    { concurrency: "unbounded" },
  );
  return entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
});
