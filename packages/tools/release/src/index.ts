import { basename, dirname, join, resolve } from "node:path";
import { BunFileSystem, BunServices } from "@effect/platform-bun";
import {
  BuildServiceKey,
  savedBuildInputs,
  formatBytes,
  formatRemote,
  remoteFolder,
  totalBytes,
} from "@takten/build";
import { logger } from "@takten/log";
import {
  appidFlag,
  CliExitError,
  CliRegistryService,
  CliUsageError,
  configFile,
  definePlugin,
  formatProblem,
  jsonFlag,
  MINI_GAME_APPID_ENV,
  MINI_GAME_TARGETS,
  miniGameConfig,
  optionalDirArg,
  parseMiniGameAppid,
  pathArg,
  remoteUrlFlag,
  reserveStdout,
  resolveCliProjectOverrides,
  TARGETS,
  ToolHostKey,
  wholeNumberFlag,
  type AnyToolPlugin,
  type MiniGameTarget,
  type Project,
  type Target,
} from "@takten/tools-host";
import { DateTime, Effect, FileSystem, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { archiveBuild, defaultArchives, resolveUploadArchive, snapshotBuild } from "./archive";
import { errorMessage, ReleaseError } from "./errors";
import { callHost, type Receipt } from "./hosts";
import { collectLicenses, LICENSES_FILE } from "./licenses";
import { manifestFile, readManifest, writeUploadReceipt } from "./manifest";
import { missingOnServer } from "./remote";
import {
  DEFAULT_UPLOAD_CONCURRENCY,
  uploadRemoteFiles,
  type RemoteStorageProvider,
} from "./remoteUpload";
import { symbolicate } from "./symbolicate";

const log = logger("release");

const MINI_GAMES: readonly MiniGameTarget[] = MINI_GAME_TARGETS;
const REMOTE_PROVIDERS: readonly RemoteStorageProvider[] = ["s3", "cos"];

/** Runtime layer supplying Bun `FileSystem` / `ChildProcessSpawner` and `FetchHttpClient` for release commands. */
export const releaseLayer = Layer.merge(BunServices.layer, FetchHttpClient.layer);

function targetOf<T extends Target>(
  value: string | undefined,
  allowed: readonly Target[],
): Effect.Effect<T, CliUsageError> {
  const target = allowed.find((name) => name === value);
  if (!target) {
    return Effect.fail(new CliUsageError({ message: `--target must be ${allowed.join(" or ")}` }));
  }
  return Effect.succeed(target as T);
}

function requireAppid(
  project: Project,
  target: MiniGameTarget,
): Effect.Effect<string, ReleaseError> {
  const parsed = parseMiniGameAppid(miniGameConfig(project, target).appid, target);
  if (parsed.kind === "absent") {
    return Effect.fail(
      new ReleaseError({
        reason: `${configFile(project.root)} has no targets.${target}.appid (and neither ${MINI_GAME_APPID_ENV[target]} nor --appid was set), so nothing says which game this is`,
      }),
    );
  }
  if (parsed.kind === "invalid") {
    return Effect.fail(
      new ReleaseError({
        reason:
          parsed.reason === "touristappid"
            ? `targets.${target}.appid "${parsed.raw}" ("touristappid") is for Mini Programs and breaks Mini Games; set a real ${target} appid via targets.${target}.appid, ${MINI_GAME_APPID_ENV[target]}, or --appid`
            : `targets.${target}.appid cannot be empty or whitespace-only; set a valid ${target} appid via targets.${target}.appid, ${MINI_GAME_APPID_ENV[target]}, or --appid`,
      }),
    );
  }
  return Effect.succeed(parsed.appid);
}

/** Checks that `dir` has a `project.config.json` whose `appid` matches `takten.json`. Errors name `reportedDir`. */
const verifyBuildConfig = Effect.fn("Release.verifyBuildConfig")(function* (
  dir: string,
  appid: string,
  target: MiniGameTarget,
  reportedDir = dir,
) {
  const fs = yield* FileSystem.FileSystem;
  const filePath = join(dir, "project.config.json");
  const reportedPath = join(reportedDir, "project.config.json");
  const present = yield* fs.exists(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseError({
          reason: `cannot inspect ${reportedPath}: ${errorMessage(cause)}`,
          cause,
        }),
    ),
  );
  if (!present) {
    return yield* new ReleaseError({
      reason: `there is no build in ${reportedDir}; run takten release --target ${target}`,
    });
  }
  const raw = yield* fs.readFileString(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new ReleaseError({
          reason: `cannot read ${reportedPath}: ${errorMessage(cause)}`,
          cause,
        }),
    ),
  );
  const config = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) =>
      new ReleaseError({ reason: `cannot read ${reportedPath}: ${errorMessage(cause)}`, cause }),
  });
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    return yield* new ReleaseError({ reason: `${reportedPath} must be a JSON object` });
  }
  const foundAppid = (config as { appid?: unknown }).appid;
  if (foundAppid !== appid) {
    return yield* new ReleaseError({
      reason: `the build in ${reportedDir} has the appid ${String(foundAppid)}, expected ${appid} (from --appid, ${MINI_GAME_APPID_ENV[target]}, or takten.json); build it again`,
    });
  }
});

function formatReceipt({ packages, url }: Receipt): string[] {
  const sizes = Object.entries(packages).map(([name, bytes]) => `  ${formatBytes(bytes)}  ${name}`);
  return [
    ...(url === undefined ? [] : [url]),
    ...(sizes.length > 0 ? ["sizes as the host counts them:", ...sizes] : []),
  ];
}

const onOutput = (line: string) => log.info("{line}", { line });

/** Ships the texts with every build. What has none is a warning in `takten build` and an error in `takten release`. */
export const licenses = definePlugin({
  name: "licenses",
  requires: [BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        const ambientFs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
        const provideFs = <A, E>(
          effect: Effect.Effect<A, E, FileSystem.FileSystem>,
        ): Effect.Effect<A, E> =>
          ambientFs !== undefined
            ? effect.pipe(Effect.provideService(FileSystem.FileSystem, ambientFs))
            : effect.pipe(Effect.provide(BunFileSystem.layer));

        yield* build.file(
          LICENSES_FILE,
          {
            content: ({ project, modules }) =>
              provideFs(collectLicenses(project, modules).pipe(Effect.map((found) => found.text))),
          },
          "licenses",
        );

        yield* build.check(
          "licenses",
          ({ project, modules, workerModules, release }) =>
            provideFs(
              collectLicenses(
                project,
                workerModules !== undefined && workerModules.length > 0
                  ? [...new Set([...modules, ...workerModules])]
                  : modules,
              ).pipe(
                Effect.map(({ missing }) =>
                  missing.map((message) => ({
                    severity: release ? ("error" as const) : ("warning" as const),
                    message,
                  })),
                ),
              ),
            ),
          "licenses",
        );
      }),
    ),
});

const releaseCliPlugin = definePlugin({
  name: "release-commands",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;

        const releaseCommand = Command.make(
          "release",
          {
            dir: optionalDirArg(),
            source: Flag.Literals("source", ["disk"]).pipe(
              Flag.withDefault("disk"),
              Flag.withDescription("Build a release from saved project files"),
            ),
            expectedRevision: Flag.String("expected-revision").pipe(
              Flag.withDescription("Require this exact saved project revision"),
              Flag.optional,
            ),
            json: jsonFlag,
            target: Flag.String("target").pipe(Flag.optional),
            archive: Flag.String("archive").pipe(Flag.optional),
            appid: appidFlag,
            remoteUrl: remoteUrlFlag,
          },
          ({
            dir,
            target: rawTarget,
            archive: rawArchive,
            appid,
            remoteUrl,
            json,
            expectedRevision,
          }) =>
            Effect.gen(function* () {
              const target = yield* targetOf(Option.getOrUndefined(rawTarget), TARGETS);
              const overrides = yield* resolveCliProjectOverrides({ target, appid, remoteUrl });
              const print = reserveStdout();
              const project = yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const inputs = yield* Effect.try({
                try: () => savedBuildInputs(project, Option.getOrUndefined(expectedRevision)),
                catch: (cause) => cause,
              });
              const build = yield* host.service(BuildServiceKey);
              const report = yield* build.run(target, undefined, {
                release: true,
                verifyInputs: inputs.verify,
                recordImport: inputs.recordImport,
              });
              // The log writes line breaks inside a value as "\n".
              for (const line of report.warnings.flatMap((warning) =>
                formatProblem(warning).split("\n"),
              )) {
                log.warn("{line}", { line });
              }
              const { dir: archive, manifest } = yield* archiveBuild(
                report,
                Option.getOrUndefined(rawArchive),
              );
              if (!manifest.commit) {
                log.warn(
                  "The project is not in a Git commit, so nothing says which sources this is",
                );
              } else if (manifest.commit.dirty) {
                log.warn(
                  "There are uncommitted changes, so the commit is not exactly this release",
                );
              }
              if (json) {
                print(
                  JSON.stringify({
                    ok: true,
                    result: {
                      ...inputs.receipt,
                      target,
                      buildId: manifest.buildId,
                      dir: report.outDir,
                      archive,
                    },
                    problems: report.warnings,
                  }),
                );
                return;
              }
              const notice = manifest.files.find(({ path }) => path === LICENSES_FILE);
              print(
                `build ${manifest.buildId}, ${formatBytes(totalBytes(report.files))}, of which ${formatBytes(notice?.bytes ?? 0)} are ${LICENSES_FILE}`,
              );
              print(`${target} build: ${report.outDir}\narchive: ${archive}`);
              const remote = formatRemote(report);
              if (remote !== undefined) print(remote);
            }).pipe(Effect.scoped),
        ).pipe(
          Command.withDescription(
            "build, and keep source maps, hashes and licences in <dir>/releases",
          ),
        );

        const symbolicateCommand = Command.make(
          "symbolicate",
          {
            archive: pathArg("archive"),
            file: pathArg("file", { pathType: "file" }).pipe(Argument.optional),
          },
          ({ archive: rawArchive, file }) =>
            Effect.gen(function* () {
              const archive = resolve(rawArchive);
              const manifest = yield* readManifest(archive);
              const fs = yield* FileSystem.FileSystem;
              const raw = Option.isNone(file)
                ? yield* Effect.promise(() => Bun.stdin.text())
                : yield* fs.readFileString(file.value).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ReleaseError({
                          reason: `cannot read ${file.value}: ${errorMessage(cause)}`,
                          cause,
                        }),
                    ),
                  );
              const { text, resolved } = yield* symbolicate(archive, manifest, raw);
              process.stdout.write(text);
              if (resolved > 0) return;
              const scripts = Object.keys(manifest.maps).join(", ");
              console.error(
                `engine symbolicate: no position in a script of this release: ${scripts}`,
              );
              return yield* new CliExitError({ code: 1, message: "" });
            }),
        ).pipe(
          Command.withDescription(
            "replace positions in minified code by source lines; reads standard input without a file",
          ),
        );

        const previewCommand = Command.make(
          "preview",
          {
            dir: optionalDirArg(),
            target: Flag.String("target").pipe(Flag.optional),
            qrcode: Flag.String("qrcode").pipe(Flag.optional),
            appid: appidFlag,
            remoteUrl: remoteUrlFlag,
          },
          ({ dir, target: rawTarget, qrcode: rawQrcode, appid, remoteUrl }) =>
            Effect.gen(function* () {
              const target = yield* targetOf<MiniGameTarget>(
                Option.getOrUndefined(rawTarget),
                MINI_GAMES,
              );
              const overrides = yield* resolveCliProjectOverrides({ target, appid, remoteUrl });
              const project = yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const image = target === "wechat" ? "preview-wechat.jpg" : "preview-douyin.png";
              const qrcode = resolve(
                Option.getOrElse(rawQrcode, () => join(project.root, "dist", image)),
              );
              const receipt = yield* Effect.scoped(
                Effect.gen(function* () {
                  const fs = yield* FileSystem.FileSystem;
                  const appid = yield* requireAppid(project, target);
                  const buildDir = join(project.root, "dist", target);
                  yield* verifyBuildConfig(buildDir, appid, target);
                  yield* fs.makeDirectory(dirname(qrcode), { recursive: true }).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ReleaseError({
                          reason: `cannot create ${dirname(qrcode)}: ${errorMessage(cause)}`,
                          cause,
                        }),
                    ),
                  );
                  // One of an earlier preview would look like the result, and stays if this one fails.
                  const part = yield* Effect.acquireRelease(
                    Effect.sync(() =>
                      join(dirname(qrcode), `.${crypto.randomUUID()}-${basename(qrcode)}`),
                    ),
                    (tmp) => fs.remove(tmp, { force: true }).pipe(Effect.ignore),
                  );
                  const got = yield* callHost(
                    project,
                    target,
                    {
                      action: "preview",
                      dir: buildDir,
                      appid,
                      version: "0.0.0",
                      description: "preview",
                      qrcode: part,
                      robot: 1,
                    },
                    onOutput,
                  );
                  const wroteQr = yield* fs.exists(part).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ReleaseError({
                          reason: `cannot inspect ${part}: ${errorMessage(cause)}`,
                          cause,
                        }),
                    ),
                  );
                  if (!wroteQr) {
                    return yield* new ReleaseError({
                      reason: `${target} reported success but wrote no QR code`,
                    });
                  }
                  yield* fs.rename(part, qrcode).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ReleaseError({
                          reason: `cannot move ${part} to ${qrcode}: ${errorMessage(cause)}`,
                          cause,
                        }),
                    ),
                  );
                  return got;
                }),
              );
              console.log([`QR code: ${qrcode}`, ...formatReceipt(receipt)].join("\n"));
            }),
        ).pipe(
          Command.withDescription("send the last build to the host and save a QR code for phones"),
        );

        const uploadCommand = Command.make(
          "upload",
          {
            dir: optionalDirArg(),
            target: Flag.String("target").pipe(Flag.optional),
            version: Flag.String("version").pipe(Flag.optional),
            description: Flag.String("description").pipe(Flag.withDefault("")),
            archive: Flag.String("archive").pipe(Flag.optional),
            robot: wholeNumberFlag("robot", { min: 1, max: 30, default: 1 }),
            appid: appidFlag,
            remoteUrl: remoteUrlFlag,
            uploadRemote: Flag.Boolean("upload-remote").pipe(
              Flag.withDescription("Upload remote subpackage files to S3 or COS before CDN check"),
              Flag.withDefault(false),
            ),
            provider: Flag.Literals("provider", REMOTE_PROVIDERS).pipe(
              Flag.withDescription("Remote storage backend for --upload-remote (s3 or cos)"),
              Flag.optional,
            ),
            prefix: Flag.String("prefix").pipe(
              Flag.withDescription("Override object key prefix for --upload-remote"),
              Flag.optional,
            ),
          },
          ({
            dir,
            target: rawTarget,
            version: rawVersion,
            description,
            archive,
            robot,
            appid: rawAppid,
            remoteUrl,
            uploadRemote,
            provider,
            prefix,
          }) =>
            Effect.gen(function* () {
              const target = yield* targetOf<MiniGameTarget>(
                Option.getOrUndefined(rawTarget),
                MINI_GAMES,
              );
              const version = Option.getOrElse(rawVersion, () => "");
              if (!/^\d+\.\d+\.\d+$/.test(version)) {
                return yield* new CliUsageError({ message: "--version must be like 1.2.3" });
              }
              if (!uploadRemote && (Option.isSome(provider) || Option.isSome(prefix))) {
                return yield* new CliUsageError({
                  message: "--provider and --prefix require --upload-remote",
                });
              }
              const overrides = yield* resolveCliProjectOverrides({
                target,
                appid: rawAppid,
                remoteUrl,
              });
              const project = yield* host.project.open(
                Option.getOrElse(dir, () => "."),
                overrides !== undefined ? { overrides } : undefined,
              );
              const { receipt, file, remoteLine } = yield* Effect.scoped(
                Effect.gen(function* () {
                  const appid = yield* requireAppid(project, target);
                  const sourceDir = join(project.root, "dist", target);
                  const stagedDir = yield* snapshotBuild(sourceDir, target);
                  yield* verifyBuildConfig(stagedDir, appid, target, sourceDir);
                  const { dir: archiveDir, manifest } = yield* resolveUploadArchive(
                    target,
                    stagedDir,
                    Option.getOrElse(archive, () => defaultArchives(project.root)),
                    sourceDir,
                  );
                  let uploadedRemoteLine: string | undefined;
                  if (uploadRemote && manifest.remote && manifest.remote.files.length > 0) {
                    const summary = yield* uploadRemoteFiles(manifest, remoteFolder(sourceDir), {
                      ...(Option.isSome(provider) ? { provider: provider.value } : {}),
                      ...(Option.isSome(prefix) ? { prefix: prefix.value } : {}),
                    }).pipe(Effect.provide(FetchHttpClient.layer));
                    uploadedRemoteLine = `remote (${summary.provider}): ${summary.uploaded} uploaded, ${summary.skipped} skipped (${formatBytes(summary.uploadedBytes)} / ${formatBytes(summary.totalBytes)})`;
                  }
                  const missing = yield* missingOnServer(manifest).pipe(
                    Effect.provide(FetchHttpClient.layer),
                  );
                  if (missing.length > 0) {
                    return yield* new ReleaseError({
                      reason: `${missing.length} files of this build are not on its server; run takten upload-remote --target ${target} or copy ${remoteFolder(sourceDir)} there first:\n${missing.join("\n")}`,
                    });
                  }
                  const got = yield* callHost(
                    project,
                    target,
                    {
                      action: "upload",
                      dir: stagedDir,
                      appid,
                      version,
                      description,
                      qrcode: join(project.root, "dist", `upload-${target}.png`),
                      robot,
                    },
                    onOutput,
                  );
                  const at = yield* DateTime.now;
                  const receiptFile = yield* writeUploadReceipt(archiveDir, {
                    at,
                    version,
                    description,
                    appid,
                    robot,
                    ...got,
                  });
                  return { receipt: got, file: receiptFile, remoteLine: uploadedRemoteLine };
                }),
              );
              console.log(
                [
                  ...(remoteLine !== undefined ? [remoteLine] : []),
                  `uploaded ${version} to ${target}`,
                  ...formatReceipt(receipt),
                  `receipt: ${file}`,
                ].join("\n"),
              );
            }),
        ).pipe(Command.withDescription("upload the last takten release as a development version"));

        const uploadRemoteCommand = Command.make(
          "upload-remote",
          {
            dir: optionalDirArg(),
            target: Flag.String("target").pipe(Flag.optional),
            archive: Flag.String("archive").pipe(Flag.optional),
            remoteDir: Flag.String("remote-dir").pipe(
              Flag.withDescription(
                "Folder containing remote files (defaults to dist/<target>-remote)",
              ),
              Flag.optional,
            ),
            provider: Flag.Literals("provider", REMOTE_PROVIDERS).pipe(
              Flag.withDescription("Remote storage backend (s3 or cos)"),
              Flag.optional,
            ),
            prefix: Flag.String("prefix").pipe(
              Flag.withDescription("Override object key prefix derived from manifest.remote.url"),
              Flag.optional,
            ),
            concurrency: wholeNumberFlag("concurrency", {
              min: 1,
              max: 32,
              default: DEFAULT_UPLOAD_CONCURRENCY,
              description: "Maximum concurrent object uploads",
            }),
            appid: appidFlag,
            remoteUrl: remoteUrlFlag,
          },
          ({
            dir,
            target: rawTarget,
            archive: rawArchive,
            remoteDir: rawRemoteDir,
            provider,
            prefix,
            concurrency,
            appid: rawAppid,
            remoteUrl,
          }) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const print = reserveStdout();
              const dirValue = Option.getOrElse(dir, () => ".");
              const directArchive = Option.isSome(rawArchive)
                ? yield* fs
                    .exists(manifestFile(resolve(rawArchive.value)))
                    .pipe(Effect.orElseSucceed(() => false))
                : false;

              const { manifest, localRemoteDir } = yield* Effect.scoped(
                Effect.gen(function* () {
                  if (directArchive) {
                    const resolvedArchive = resolve(rawArchive.pipe(Option.getOrThrow));
                    const loaded = yield* readManifest(resolvedArchive);
                    const wantedTarget = Option.getOrUndefined(rawTarget);
                    if (wantedTarget !== undefined && loaded.target !== wantedTarget) {
                      return yield* new ReleaseError({
                        reason: `archive ${resolvedArchive} is for ${loaded.target}, not ${wantedTarget}`,
                      });
                    }
                    const localDir = Option.isSome(rawRemoteDir)
                      ? resolve(rawRemoteDir.value)
                      : remoteFolder(join(resolve(dirValue), "dist", loaded.target));
                    return { manifest: loaded, localRemoteDir: localDir };
                  }

                  const target = yield* targetOf<MiniGameTarget>(
                    Option.getOrUndefined(rawTarget),
                    MINI_GAMES,
                  );
                  const overrides = yield* resolveCliProjectOverrides({
                    target,
                    appid: rawAppid,
                    remoteUrl,
                  });
                  const project = yield* host.project.open(
                    dirValue,
                    overrides !== undefined ? { overrides } : undefined,
                  );
                  const sourceDir = join(project.root, "dist", target);
                  const stagedDir = yield* snapshotBuild(sourceDir, target);
                  const { manifest: loaded } = yield* resolveUploadArchive(
                    target,
                    stagedDir,
                    Option.getOrElse(rawArchive, () => defaultArchives(project.root)),
                    sourceDir,
                  );
                  const localDir = Option.isSome(rawRemoteDir)
                    ? resolve(rawRemoteDir.value)
                    : remoteFolder(sourceDir);
                  return { manifest: loaded, localRemoteDir: localDir };
                }),
              );

              if (!manifest.remote || manifest.remote.files.length === 0) {
                print(`no remote files in ${manifest.target} release ${manifest.buildId}`);
                return;
              }
              const summary = yield* uploadRemoteFiles(manifest, localRemoteDir, {
                ...(Option.isSome(provider) ? { provider: provider.value } : {}),
                ...(Option.isSome(prefix) ? { prefix: prefix.value } : {}),
                concurrency,
              }).pipe(Effect.provide(FetchHttpClient.layer));
              print(
                `remote (${summary.provider}): ${summary.uploaded} uploaded, ${summary.skipped} skipped (${formatBytes(summary.uploadedBytes)} / ${formatBytes(summary.totalBytes)}) -> ${summary.target}`,
              );
            }),
        ).pipe(
          Command.withDescription(
            "upload remote subpackage assets of a release to S3-compatible storage or Tencent Cloud COS",
          ),
        );

        yield* cli.register(releaseCommand, "release-commands");
        yield* cli.register(symbolicateCommand, "release-commands");
        yield* cli.register(previewCommand, "release-commands");
        yield* cli.register(uploadCommand, "release-commands");
        yield* cli.register(uploadRemoteCommand, "release-commands");
      }),
    ),
});

/** Nothing here runs as part of a build. Loads `licenses` plus the release CLI commands. */
export const releaseCommands: readonly AnyToolPlugin[] = [licenses, releaseCliPlugin];

export {
  archiveBuild,
  changedFiles,
  defaultArchives,
  listArchives,
  snapshotBuild,
} from "./archive";
export {
  AWS_ACCESS_KEY_ID_ENV,
  AWS_SECRET_ACCESS_KEY_ENV,
  AWS_SESSION_TOKEN_ENV,
  COS_SECRET_ID_ENV,
  COS_SECRET_KEY_ENV,
  COS_SESSION_TOKEN_ENV,
  RELEASE_SECRET_ENV_KEYS,
  S3_ACCESS_KEY_ID_ENV,
  S3_SECRET_ACCESS_KEY_ENV,
  S3_SESSION_TOKEN_ENV,
  sanitizedEnv,
  WECHAT_KEY_ENV,
  WECHAT_KEY_FILE_ENV,
} from "./env";
export { HostCallError, LicensesError, ReleaseError } from "./errors";
export { currentCommit, type Commit } from "./git";
export { callHost, type HostRequest, type Receipt } from "./hosts";
export { collectLicenses, LICENSES_FILE, type Licenses } from "./licenses";
export {
  ARCHIVE_FORMAT_VERSION,
  formatUploadReceiptFilename,
  ManifestSchema,
  readManifest,
  readUploadReceipt,
  ReceiptSchema,
  UploadReceiptSchema,
  writeUploadReceipt,
  type Manifest,
  type UploadReceipt,
} from "./manifest";
export { missingOnServer, type RemoteCheckOptions } from "./remote";
export {
  contentTypeForRemoteFile,
  COS_DEFAULT_MULTIPART_THRESHOLD_BYTES,
  COS_MIN_MULTIPART_PART_SIZE_BYTES,
  DEFAULT_UPLOAD_CONCURRENCY,
  deriveRemotePrefix,
  encodeRfc3986,
  IMMUTABLE_CACHE_CONTROL,
  REMOTE_NAME_PATTERN,
  resolveRemoteStorageConfig,
  S3_DEFAULT_MULTIPART_THRESHOLD_BYTES,
  S3_MIN_MULTIPART_PART_SIZE_BYTES,
  signCosRequest,
  signS3UploadRequest,
  uploadRemoteFiles,
  validateRemoteStorageConfig,
  type CosSignRequestInput,
  type CosUploadConfig,
  type RemoteStorageConfig,
  type RemoteStorageProvider,
  type RemoteUploadOptions,
  type RemoteUploadSummary,
  type S3UploadConfig,
  type S3UploadSignInput,
  type SignedHttpRequest,
} from "./remoteUpload";
export { symbolicate, type Symbolicated } from "./symbolicate";
