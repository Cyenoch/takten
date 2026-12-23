import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { tryAcquireLease } from "@takten/tools-host/lease";
import {
  pruneReleases,
  publishRelease,
  readRelease,
  verifyReleaseStream,
  type ReleaseStream,
} from "@takten/tools-host/publish";
import { Effect, FileSystem, Option, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { digestArchive, fetchArchive, readArchive, unpackArchive } from "./archives";
import {
  configFiles,
  decodeDesktopApp,
  decodeDesktopAppJson,
  DEFAULT_BUILD_FOLDER,
  DESKTOP_MANIFEST,
  EDITOR_SERVICE_STAGE_PATH,
  HUTCH_ARTIFACTS,
  type DesktopApp,
} from "./config";
import { toolchain, VERSIONS, type Toolchain } from "./digests";
import {
  DigestError,
  digestFolder,
  expectFiles,
  sha256,
  type FileDigests,
} from "@takten/tools-host/fileDigests";

export class HutchError extends Schema.TaggedError<HutchError>()("HutchError", {
  command: Schema.String,
  exitCode: Schema.Int,
}) {
  override get message(): string {
    return `${this.command} ended with exit code ${this.exitCode}`;
  }
}

export class NoHutchHomeError extends Schema.TaggedError<NoHutchHomeError>()("NoHutchHomeError", {
  home: Schema.String,
}) {
  override get message(): string {
    return `There is no Hutch toolchain in ${this.home}. Run once, with a network: bun run --cwd packages/tools/desktop hutch setup`;
  }
}

export class PrivateHomeError extends Schema.TaggedError<PrivateHomeError>()("PrivateHomeError", {
  home: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `${this.home} is not a private directory: ${this.problem}`;
  }
}

export class NetworkDenialError extends Schema.TaggedError<NetworkDenialError>()(
  "NetworkDenialError",
  { platform: Schema.String },
) {
  override get message(): string {
    return `Denying the network is not implemented on ${this.platform}, and Hutch does not run offline builds without it`;
  }
}

export class BubblewrapError extends Schema.TaggedError<BubblewrapError>()("BubblewrapError", {
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return "/usr/bin/bwrap cannot deny the network here. Install the package bubblewrap; Ubuntu 24.04 also needs its AppArmor profile (packages/tools/desktop/README.md, Linux)";
  }
}

export class PersonalFilesError extends Schema.TaggedError<PersonalFilesError>()(
  "PersonalFilesError",
  { files: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `These changed while Hutch ran, and it must not touch them: ${this.files.join(", ")}`;
  }
}

export class DesktopConfigError extends Schema.TaggedError<DesktopConfigError>()(
  "DesktopConfigError",
  {
    file: Schema.String,
    problem: Schema.String,
  },
) {
  override get message(): string {
    return `${this.file} is not a valid desktop app config: ${this.problem}`;
  }
}

export class BuildOutputError extends Schema.TaggedError<BuildOutputError>()("BuildOutputError", {
  path: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `Desktop build output error at ${this.path}: ${this.problem}`;
  }
}

export const SandboxSweepFailure = Schema.Struct({
  path: Schema.String,
  problem: Schema.String,
});
export type SandboxSweepFailure = typeof SandboxSweepFailure.Type;

export class SandboxSweepError extends Schema.TaggedError<SandboxSweepError>()(
  "SandboxSweepError",
  {
    removed: Schema.Array(Schema.String),
    failures: Schema.Array(SandboxSweepFailure),
  },
) {
  override get message(): string {
    const details = this.failures.map((item) => `${item.path}: ${item.problem}`).join("; ");
    return `Removed ${this.removed.length} stale desktop build sandbox(es); failed to remove ${this.failures.length}: ${details}`;
  }
}

export const SANDBOX_PREFIX = "takten-desktop-build-";
export const SANDBOX_LEASE_FILE = ".lease";

/** Ownership marker of every published desktop channel. */
export const desktopBuildMark = (channel: string): string =>
  `Built with @takten/desktop for ${channel}`;

/** `<root>/<buildFolder>/<env>-<os>-<arch>`: a channel of `app`, in its project and in the sandbox Hutch builds it in. */
const channelDirectory = (
  root: string,
  app: Pick<DesktopApp, "buildFolder">,
  env: "dev" | "stable",
): string => join(root, app.buildFolder ?? DEFAULT_BUILD_FOLDER, channelFolder(env));

/**
 * Where a channel's builds are published, holding `release.json` and one directory per build. Builds, readers and
 * `hutch clean` all get the place from here. `bundle` is the app; a `stable` build adds its installers in `artifacts`.
 */
export const desktopRelease = (
  realProjectDir: string,
  app: Pick<DesktopApp, "buildFolder">,
  env: "dev" | "stable",
): ReleaseStream => ({
  directory: channelDirectory(realProjectDir, app, env),
  marker: desktopBuildMark(channelFolder(env)),
});

export const hutchHome = (cache: string, { platform }: Toolchain): string =>
  `${cache}/home-${platform}`;

/** Where Hutch keeps the core and Bun inside its home. */
export const installed = ({ platform }: Toolchain) => ({
  core: `releases/electrobun/${VERSIONS.electrobun}/${platform}`,
  bun: `toolchains/bun/${VERSIONS.bun}/${platform}`,
  bunFile: platform.startsWith("windows") ? "bun.exe" : "bun",
});

/** Electrobun's `<os>-<arch>` folder tag (`win`, not `windows`). */
export const buildPlatformTag = (): string => {
  const os =
    process.platform === "darwin"
      ? "macos"
      : process.platform === "win32"
        ? "win"
        : process.platform;
  return `${os}-${process.arch}`;
};

/** Electrobun's per-channel directory name inside `buildFolder`, e.g. `dev-macos-arm64`. */
export const channelFolder = (env: "dev" | "stable"): string => `${env}-${buildPlatformTag()}`;

/** All the files a home may have, except Hutch's own notes in `state/`. */
const homeFiles = (tools: Toolchain, core: FileDigests): FileDigests => {
  const place = installed(tools);
  const text = (content: string) => sha256(new TextEncoder().encode(content));
  return new Map([
    ...[...core].map(([path, digest]) => [`${place.core}/${path}`, digest] as const),
    [`${place.core}/.core-complete`, text(`${tools.core.sha256}\n`)],
    [`${place.core}/.core-complete.lock`, text("")],
    [`${place.core}.lock`, text("")],
    [`${place.bun}/${place.bunFile}`, tools.bun.binary],
    [`${place.bun}/.hutch-toolchain`, text(VERSIONS.bun)],
    [`${place.bun}.lock`, text("")],
  ]);
};

const checkPrivateDir = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.lstat(dir);
  if (info.type !== "Directory") {
    return yield* new PrivateHomeError({
      home: dir,
      problem: `expected a directory, got a ${info.type}`,
    });
  }
  if (process.platform !== "win32") {
    const uid = process.getuid?.();
    const owner = Option.getOrUndefined(info.uid);
    if (uid !== undefined && owner !== uid) {
      return yield* new PrivateHomeError({
        home: dir,
        problem: `owned by uid ${owner ?? "unknown"}, expected ${uid}`,
      });
    }
    const mode = info.mode & 0o777;
    if (mode !== 0o700) {
      return yield* new PrivateHomeError({
        home: dir,
        problem: `mode is 0${mode.toString(8).padStart(3, "0")}, expected 0700`,
      });
    }
  }
});

/**
 * Verifies every ancestor directory of `dir` up to the filesystem root is owned by the current user or root and is not
 * group/other-writable (except root-owned sticky directories such as `/tmp`). Returns the canonical path of `dir`.
 */
const checkTrustedParents = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const canonical = yield* fs.realPath(dir);
  if (process.platform === "win32") return canonical;
  const uid = process.getuid?.();
  let current = dirname(canonical);
  while (true) {
    const info = yield* fs.lstat(current);
    if (info.type !== "Directory") {
      return yield* new PrivateHomeError({
        home: dir,
        problem: `parent ${current} is a ${info.type}, expected a directory`,
      });
    }
    const owner = Option.getOrUndefined(info.uid);
    if (uid !== undefined && owner !== uid && owner !== 0) {
      return yield* new PrivateHomeError({
        home: dir,
        problem: `parent ${current} is owned by uid ${owner ?? "unknown"}, expected ${uid} or root`,
      });
    }
    const writableByOthers = (info.mode & 0o022) !== 0;
    const rootSticky = owner === 0 && (info.mode & 0o1000) !== 0;
    if (writableByOthers && !rootSticky) {
      const mode = (info.mode & 0o7777).toString(8).padStart(4, "0");
      return yield* new PrivateHomeError({
        home: dir,
        problem: `parent ${current} is writable by group or others (mode 0${mode})`,
      });
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return canonical;
});

/**
 * Verifies that `home` is a private non-symlink directory and compares everything Hutch installed with the recorded
 * digests. A private home whose contents differ is deleted.
 */
export const verifyHome = Effect.fn("verifyHome")(function* (home: string, cache: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* checkPrivateDir(home);
  const tools = yield* toolchain;
  const core = yield* digestArchive(yield* readArchive(tools.core, cache));
  const actual = new Map(
    [...(yield* digestFolder(home))].filter(([path]) => !path.startsWith("state/")),
  );
  yield* expectFiles(home, actual, homeFiles(tools, core)).pipe(
    Effect.tapError(() => fs.remove(home, { recursive: true })),
  );
});

/** All the variables Hutch gets. Nothing else is inherited. */
const environment = (home: string, network: Network): Record<string, string> => {
  const { HOME = homedir(), USER = "", TMPDIR = "/tmp", LANG = "en_US.UTF-8" } = process.env;
  // On Linux offline builds, bubblewrap mounts a fresh writable `--tmpfs /tmp` instead of exposing host TMPDIR.
  const effectiveTmp = process.platform === "linux" && network === "denied" ? "/tmp" : TMPDIR;
  return {
    HOME,
    USER,
    TMPDIR: effectiveTmp,
    LANG,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HUTCH_HOME: home,
    HUTCH_NO_UPDATE_CHECK: "1",
    ...(network === "denied" && { DASH_RELEASE_OFFLINE: "1" }),
    // "-" is an ad-hoc signature: no certificate.
    ...(process.platform === "darwin" && { ELECTROBUN_DEVELOPER_ID: "-" }),
  };
};

type Network = "allowed" | "denied";

const launcher = fileURLToPath(new URL("./offline.ts", import.meta.url));

/** What a build must not see, or gets a new one of. */
const NOT_SHARED = ["dev", "proc", "run", "sys", "tmp"];

/**
 * The command that runs another one without a network, with `writable` as the only folders it can change and `readonly`
 * additionally exposed read-only (only for paths under `/tmp` that are genuinely needed).
 * Not `unshare`: Hutch refuses a `/tmp` unless it and `/` belong to root or to the user, and without root's rights the
 * real ones belong to nobody in there. Bubblewrap makes new ones. WebKitGTK needs it too.
 */
const bubblewrap = Effect.fnUntraced(function* (
  writable: readonly string[],
  readonly: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const args = ["--unshare-user", "--unshare-net", "--unshare-pid", "--die-with-parent"];
  for (const name of yield* fs.readDirectory("/")) {
    if (NOT_SHARED.includes(name)) continue;
    const target = yield* Effect.option(fs.readLink(`/${name}`));
    if (Option.isSome(target)) args.push("--symlink", target.value, `/${name}`);
    else args.push("--ro-bind", `/${name}`, `/${name}`);
  }
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  for (const folder of new Set(readonly)) args.push("--ro-bind", folder, folder);
  for (const folder of new Set(writable)) args.push("--bind", folder, folder);
  // A system may have it and not allow it. Better said now than by Hutch's error.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make("/usr/bin/bwrap", [...args, "--", "/usr/bin/true"], {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError((cause) => new BubblewrapError({ cause })));
  if (exitCode !== 0) return yield* new BubblewrapError({});
  return ["/usr/bin/bwrap", ...args, "--"] as const;
});

const denial = (writable: readonly string[], readonly: readonly string[] = []) => {
  switch (process.platform) {
    case "darwin":
      // Rules that leave the local machine reachable were measured to leave the internet reachable too.
      return Effect.succeed([
        "/usr/bin/sandbox-exec",
        "-p",
        "(version 1)(allow default)(deny network*)",
      ] as const);
    case "linux":
      return bubblewrap(writable, readonly);
    default:
      return Effect.fail(new NetworkDenialError({ platform: process.platform }));
  }
};

/** Runs a command as Hutch is run: with its variables only and, unless `network` is allowed, without a network. */
export const runSealed = Effect.fn("runSealed")(function* (
  command: readonly [string, ...string[]],
  {
    cwd,
    home,
    network,
    readonly = [],
  }: {
    cwd: string;
    home: string;
    network: Network;
    readonly?: readonly string[];
  },
) {
  const targetCwd = resolve(cwd);
  const targetHome = resolve(home);
  const [program, ...args]: readonly [string, ...string[]] =
    network === "allowed"
      ? command
      : [
          ...(yield* denial([targetCwd, targetHome], readonly)),
          process.execPath,
          launcher,
          "--watch-stdin",
          ...command,
        ];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(program, args, {
          cwd: targetCwd,
          env: environment(targetHome, network),
          extendEnv: false,
          detached: process.platform !== "win32",
          forceKillAfter: "2 seconds",
          stdin: network === "denied" ? Stream.never : "ignore",
          stdout: "inherit",
          stderr: "inherit",
        }),
      );
      return yield* handle.exitCode;
    }),
  );
  if (exitCode !== 0) {
    return yield* new HutchError({ command: command.join(" "), exitCode });
  }
});

const unpackHutch = Effect.fnUntraced(function* (cache: string, folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* toolchain;
  yield* fs.makeDirectory(folder, { mode: 0o700, recursive: true });
  yield* unpackArchive(yield* readArchive(tools.hutch, cache), folder);
  return `${folder}/hutch-v${VERSIONS.hutch}-${tools.platform}/bin/hutch`;
});

const PROFILES = [
  ".profile",
  ".bash_profile",
  ".bash_login",
  ".bashrc",
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".zlogin",
  ".config/fish/config.fish",
];

/** The state of the user's own Hutch and shell profiles. */
export const personalFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const states = new Map<string, string>();
  for (const name of PROFILES) {
    const file = `${homedir()}/${name}`;
    const there = yield* fs.exists(file);
    states.set(file, there ? sha256(yield* fs.readFile(file)) : "none");
  }
  for (const folder of [`${homedir()}/.hutch`, `${homedir()}/.config/fish/conf.d`]) {
    const info = yield* fs.lstat(folder).pipe(
      Effect.map(Option.some),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none())),
    );
    if (Option.isNone(info)) {
      states.set(folder, "none");
      continue;
    }
    if (info.value.type !== "Directory") {
      states.set(folder, `a ${info.value.type}`);
      continue;
    }
    states.set(folder, "a folder");
    for (const [path, digest] of yield* digestFolder(folder)) {
      states.set(`${folder}/${path}`, digest);
    }
  }
  return states as ReadonlyMap<string, string>;
});

/** Compares them before and after, also when `effect` fails. */
const keepingPersonalFiles = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const before = yield* personalFiles;
    const result = yield* Effect.exit(effect);
    const after = yield* personalFiles;
    const files = [...new Set([...before.keys(), ...after.keys()])].filter(
      (file) => before.get(file) !== after.get(file),
    );
    if (files.length > 0) return yield* new PersonalFilesError({ files });
    return yield* result;
  });

const writeConfig = Effect.fnUntraced(function* (
  project: string,
  app: Parameters<typeof configFiles>[0],
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(project, { recursive: true });
  for (const [name, text] of Object.entries(configFiles(app))) {
    yield* fs.writeFileString(`${project}/${name}`, text);
  }
});

/** Reads and validates `<project>/desktop.json` for CLI builds, rejecting unknown fields. */
export const readDesktopApp = Effect.fn("readDesktopApp")(function* (project: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = join(resolve(project), DESKTOP_MANIFEST);
  const bytes = yield* fs.readFile(file).pipe(
    Effect.catchReason(
      "PlatformError",
      "NotFound",
      () =>
        new DesktopConfigError({
          file,
          problem: `missing ${DESKTOP_MANIFEST} manifest`,
        }),
    ),
  );
  const raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  return yield* decodeDesktopAppJson(raw).pipe(
    Effect.mapError((error) => new DesktopConfigError({ file, problem: String(error) })),
  );
});

/** Writes `<project>/desktop.json` after validating it with `DesktopApp` (rejecting unknown fields). */
export const writeDesktopApp = Effect.fn("writeDesktopApp")(function* (
  project: string,
  app: DesktopApp,
) {
  const fs = yield* FileSystem.FileSystem;
  const validated = yield* decodeDesktopApp(app).pipe(
    Effect.mapError(
      (error) =>
        new DesktopConfigError({
          file: join(resolve(project), DESKTOP_MANIFEST),
          problem: String(error),
        }),
    ),
  );
  yield* fs.makeDirectory(project, { recursive: true });
  yield* fs.writeFileString(
    join(project, DESKTOP_MANIFEST),
    `${JSON.stringify(validated, null, 2)}\n`,
  );
});

/**
 * Lets Hutch download the core and Bun, the only time it goes online. It works in a new private folder on a project
 * made here, and what it installed takes its place only after all of it matched the recorded digests.
 */
export const setup = Effect.fn("setup")(function* (cache: string) {
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* toolchain;
  const final = hutchHome(cache, tools);
  yield* fetchArchive(tools.hutch, cache);
  yield* fetchArchive(tools.core, cache);
  const existing = yield* fs.lstat(final).pipe(
    Effect.as(true),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
  );
  if (existing) {
    yield* verifyHome(final, cache);
    return;
  }
  const folder = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: "setup-" });
  const [home, project, hutchDir] = [`${folder}/home`, `${folder}/project`, `${folder}/hutch`];
  yield* fs.makeDirectory(home, { mode: 0o700 });
  yield* writeConfig(project, {
    kind: "game",
    name: "setup",
    identifier: "dev.takten.setup",
    version: "0.0.0",
    entry: "main.ts",
  });
  yield* fs.writeFileString(`${project}/main.ts`, "");
  const program = yield* unpackHutch(cache, hutchDir);
  yield* runSealed([program, "electrobun", "prepare", "--env=dev"], {
    cwd: project,
    home,
    network: "allowed",
  }).pipe(keepingPersonalFiles);
  yield* verifyHome(home, cache);
  yield* fs.rename(home, final);
}, Effect.scoped);

/** Startup files Bun auto-loads from `cwd`, never laid out into the packaging directory root. */
const isStartupFile = (name: string): boolean => {
  const lower = name.toLowerCase();
  return (
    lower === "bunfig.toml" ||
    lower === ".bunfig.toml" ||
    lower === ".env" ||
    lower.startsWith(".env.")
  );
};

/** Copies a Hutch home tree (excluding `state/`) into a private 0700 directory without following symlinks. */
const copyHomeTree = Effect.fnUntraced(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(to, { mode: 0o700, recursive: true });
  const folders = [""];
  for (const folder of folders) {
    for (const entry of yield* fs.readDirectoryEntries(`${from}/${folder}`)) {
      if (folder === "" && entry.name === "state") continue;
      const rel = folder + entry.name;
      const src = `${from}/${rel}`;
      const dst = `${to}/${rel}`;
      if (entry.type === "Directory") {
        yield* fs.makeDirectory(dst, { mode: 0o700 });
        folders.push(`${rel}/`);
      } else if (entry.type === "File") {
        const info = yield* fs.lstat(src);
        if (info.type !== "File") {
          return yield* new DigestError({
            file: src,
            expected: "a file",
            actual: `a ${info.type}`,
          });
        }
        yield* fs.copyFile(src, dst);
        if (process.platform !== "win32") yield* fs.chmod(dst, info.mode & 0o777);
      } else {
        return yield* new DigestError({
          file: src,
          expected: "a file or directory",
          actual: `a ${entry.type}`,
        });
      }
    }
  }
});

/** Verifies every segment of `relPath` beneath `root` is real (no symlinks) and returns the final `lstat`. */
const assertRealPathInside = Effect.fnUntraced(function* (root: string, relPath: string) {
  const fs = yield* FileSystem.FileSystem;
  let current = root;
  const parts = relPath.split("/");
  for (let index = 0; index < parts.length; index++) {
    current = `${current}/${parts[index]!}`;
    const info = yield* fs.lstat(current);
    if (info.type === "SymbolicLink") {
      return yield* new DesktopConfigError({
        file: current,
        problem: "declared build inputs cannot be or traverse symlinks",
      });
    }
    if (index < parts.length - 1 && info.type !== "Directory") {
      return yield* new DesktopConfigError({
        file: current,
        problem: `expected a directory, got a ${info.type}`,
      });
    }
    if (index === parts.length - 1) return info;
  }
  return yield* new DesktopConfigError({ file: root, problem: "empty relative path" });
});

/** Copies a real file or directory tree from `realProjectDir` into `stagedProject` without symlinks or startup files. */
const copyDeclaredInput = Effect.fnUntraced(function* (
  realProjectDir: string,
  stagedProject: string,
  relPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (isStartupFile(relPath.split("/")[0]!)) {
    return yield* new DesktopConfigError({
      file: `${realProjectDir}/${relPath}`,
      problem: "declared build inputs cannot stage Bun startup files (.env*, bunfig.toml)",
    });
  }
  const info = yield* assertRealPathInside(realProjectDir, relPath);
  const srcRoot = `${realProjectDir}/${relPath}`;
  const dstRoot = `${stagedProject}/${relPath}`;
  if (info.type === "File") {
    yield* fs.makeDirectory(dirname(dstRoot), { recursive: true });
    yield* fs.copyFile(srcRoot, dstRoot);
    if (process.platform !== "win32") yield* fs.chmod(dstRoot, info.mode & 0o777);
    return;
  }
  if (info.type !== "Directory") {
    return yield* new DesktopConfigError({
      file: srcRoot,
      problem: `expected a file or directory, got a ${info.type}`,
    });
  }
  yield* fs.makeDirectory(dstRoot, { recursive: true });
  const folders = [""];
  for (const folder of folders) {
    for (const entry of yield* fs.readDirectoryEntries(`${srcRoot}/${folder}`)) {
      const subRel = folder + entry.name;
      const src = `${srcRoot}/${subRel}`;
      const dst = `${dstRoot}/${subRel}`;
      const childInfo = yield* fs.lstat(src);
      if (childInfo.type === "Directory") {
        yield* fs.makeDirectory(dst, { recursive: true });
        folders.push(`${subRel}/`);
      } else if (childInfo.type === "File") {
        yield* fs.copyFile(src, dst);
        if (process.platform !== "win32") yield* fs.chmod(dst, childInfo.mode & 0o777);
      } else {
        return yield* new DesktopConfigError({
          file: src,
          problem: `declared build input contains unsupported ${childInfo.type}`,
        });
      }
    }
  }
});

const HAS_GLOB_META = /[*?[\]{}]/;

/**
 * Validates `icons` (`mac` `.iconset` directory, `win`/`linux` regular files) beneath
 * `realProjectDir` without following symlinks and returns the declared root inputs and
 * deterministic sorted project-relative file paths.
 */
export const collectDeclaredIconFiles = Effect.fnUntraced(function* (
  realProjectDir: string,
  icons: DesktopApp["icons"],
) {
  const fs = yield* FileSystem.FileSystem;
  const roots: string[] = [];
  const files = new Set<string>();

  if (icons?.mac !== undefined) {
    const macIconInfo = yield* assertRealPathInside(realProjectDir, icons.mac);
    if (macIconInfo.type !== "Directory") {
      return yield* new DesktopConfigError({
        file: `${realProjectDir}/${icons.mac}`,
        problem: `macOS .iconset input must be a directory, got a ${macIconInfo.type}`,
      });
    }
    const srcRoot = `${realProjectDir}/${icons.mac}`;
    const folders = [""];
    let hasTopLevelPng = false;
    for (const folder of folders) {
      for (const entry of yield* fs.readDirectoryEntries(`${srcRoot}/${folder}`)) {
        const subRel = folder + entry.name;
        const src = `${srcRoot}/${subRel}`;
        const childInfo = yield* fs.lstat(src);
        if (childInfo.type === "Directory") {
          folders.push(`${subRel}/`);
        } else if (childInfo.type === "File") {
          if (folder === "" && entry.name.toLowerCase().endsWith(".png")) {
            hasTopLevelPng = true;
          }
          files.add(`${icons.mac}/${subRel}`);
        } else {
          return yield* new DesktopConfigError({
            file: src,
            problem: `declared build input contains unsupported ${childInfo.type}`,
          });
        }
      }
    }
    if (!hasTopLevelPng) {
      return yield* new DesktopConfigError({
        file: srcRoot,
        problem: "macOS .iconset directory must contain at least one .png image",
      });
    }
    roots.push(icons.mac);
  }

  for (const iconPath of [icons?.win, icons?.linux]) {
    if (iconPath !== undefined) {
      const iconInfo = yield* assertRealPathInside(realProjectDir, iconPath);
      if (iconInfo.type !== "File") {
        return yield* new DesktopConfigError({
          file: `${realProjectDir}/${iconPath}`,
          problem: `icon input must be a regular file, got a ${iconInfo.type}`,
        });
      }
      roots.push(iconPath);
      files.add(iconPath);
    }
  }

  return {
    roots: roots as readonly string[],
    files: [...files].sort() as readonly string[],
  };
});

/**
 * Generates the packaging directory itself inside the private sandbox: writes the generated `electrobun.config.ts` and
 * `hutch.config.ts` and lays out declared `copy` and per-platform `icons` inputs as real files/directories (never symlinks).
 */
const preparePackagingDir = Effect.fn("preparePackagingDir")(function* (
  projectDir: string,
  realProjectDir: string,
  app: DesktopApp,
  stagedProject: string,
  env: "dev" | "stable",
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(stagedProject, { mode: 0o700, recursive: true });

  const resolvedEntry = resolve(projectDir, app.entry);
  const realEntry = yield* fs.realPath(resolvedEntry);
  const entryInfo = yield* fs.lstat(realEntry);
  if (entryInfo.type !== "File") {
    return yield* new DesktopConfigError({
      file: realEntry,
      problem: `entrypoint must be a file, got a ${entryInfo.type}`,
    });
  }

  for (const sourcePattern of Object.keys(app.copy ?? {})) {
    if (HAS_GLOB_META.test(sourcePattern)) {
      const matches = yield* Effect.promise(() =>
        Array.fromAsync(
          new Bun.Glob(sourcePattern).scan({
            cwd: realProjectDir,
            onlyFiles: true,
            followSymlinks: false,
          }),
        ),
      );
      for (const rel of matches) {
        if (isStartupFile(rel.split("/")[0]!)) continue;
        yield* copyDeclaredInput(realProjectDir, stagedProject, rel);
      }
    } else {
      yield* copyDeclaredInput(realProjectDir, stagedProject, sourcePattern);
    }
  }

  const { roots: iconRoots } = yield* collectDeclaredIconFiles(realProjectDir, app.icons);
  for (const iconRoot of iconRoots) {
    yield* copyDeclaredInput(realProjectDir, stagedProject, iconRoot);
  }

  if (app.kind === "editor") {
    const editorServiceSource = yield* fs.realPath(
      fileURLToPath(new URL("../../../editor/src/service.ts", import.meta.url)),
    );
    const outPath = join(stagedProject, EDITOR_SERVICE_STAGE_PATH);
    yield* fs.makeDirectory(dirname(outPath), { recursive: true });
    // Emit a thin launcher rather than an inlined bundle so `@takten/editor`, `@takten/build`, and
    // `@takten/tools-host` keep their real `import.meta.dir` paths (`ENGINE_ROOT`, `@types/bun`,
    // `runtime/*`, and `client/*`).
    const launcher =
      env === "stable"
        ? `import { pathToFileURL } from "node:url";
const entry = process.env.TAKTEN_SERVICE_MODULE;
if (!entry) throw new Error("Launch this editor through takten editor.");
const { startEditorServiceMain } = await import(pathToFileURL(entry).href);
startEditorServiceMain(process.argv[2]);\n`
        : `import { startEditorServiceMain } from ${JSON.stringify(editorServiceSource)};\nstartEditorServiceMain(process.argv[2]);\n`;
    yield* fs.writeFileString(outPath, launcher);
  }

  yield* writeConfig(stagedProject, { ...app, entry: realEntry });

  return realEntry;
});

const pathExistsLstat = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.as(true),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
  );
});

const buildTmpDir = (): string => process.env.TMPDIR || tmpdir();

/**
 * Removes a sandbox directory while keeping its `.lease` marker until every other entry is gone,
 * then releases `leaseRelease` before removing the empty directory itself so a partial failure
 * leaves `.lease` intact for the next sweep.
 */
const removeSandbox = Effect.fnUntraced(function* (dir: string, leaseRelease: Effect.Effect<void>) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs.readDirectoryEntries(dir).pipe(
    Effect.map(Option.some),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none())),
  );
  if (Option.isNone(entries)) {
    yield* leaseRelease;
    return "gone" as const;
  }
  for (const entry of entries.value) {
    if (entry.name === SANDBOX_LEASE_FILE) continue;
    yield* fs.remove(join(dir, entry.name), { recursive: true, force: true });
  }
  if (entries.value.some((entry) => entry.name === SANDBOX_LEASE_FILE)) {
    yield* fs.remove(join(dir, SANDBOX_LEASE_FILE), { force: true });
  }
  yield* leaseRelease;
  return yield* fs.remove(dir).pipe(
    Effect.as("removed" as const),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("gone" as const)),
  );
});

/**
 * Creates a private 0700 sandbox directory under `baseDir`, acquiring its OS-backed exclusive lease
 * before publishing it under `SANDBOX_PREFIX` so no concurrent sweeper can ever observe an unleased active sandbox.
 * On scope exit, removes the sandbox directory while keeping `.lease` until last, then closes the lease fd.
 */
export const acquireLeasedSandbox = Effect.fnUntraced(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const initDir = yield* fs.makeTempDirectory({
    directory: baseDir,
    prefix: ".takten-desktop-init-",
  });

  let activeDir = initDir;
  let leaseRelease: Effect.Effect<void> = Effect.void;
  yield* Effect.addFinalizer(() =>
    removeSandbox(activeDir, leaseRelease).pipe(
      Effect.ensuring(leaseRelease),
      Effect.catch((error) =>
        Effect.logWarning(
          `could not clean up desktop build sandbox ${activeDir}: ${String(error)}`,
        ),
      ),
    ),
  );

  yield* checkPrivateDir(initDir);
  const verifiedInit = yield* checkTrustedParents(initDir);
  activeDir = verifiedInit;

  const lease = yield* tryAcquireLease(join(verifiedInit, SANDBOX_LEASE_FILE), { create: true });
  if (!lease) {
    return yield* new PrivateHomeError({
      home: verifiedInit,
      problem: "failed to acquire exclusive OS lease on new build sandbox",
    });
  }
  leaseRelease = lease.release;

  const finalSandbox = join(dirname(verifiedInit), `${SANDBOX_PREFIX}${crypto.randomUUID()}`);
  yield* fs.rename(verifiedInit, finalSandbox);
  activeDir = finalSandbox;
  return finalSandbox;
});

/**
 * Sweeps crash-left per-build sandbox directories: those with a `.lease` file whose OS-backed lock can be acquired
 * non-blockingly. A directory without that file is not a sandbox, whatever its name, and stays.
 * Never inspects PIDs/PGIDs and never signals any process: active sandboxes stay locked by the kernel until their
 * owning build exits or is killed. Reports deletion errors explicitly with paths and counts only actually deleted sandboxes.
 */
export const sweepStaleSandboxes = Effect.fn("sweepStaleSandboxes")(function* (
  baseDir: string = buildTmpDir(),
) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs
    .readDirectoryEntries(baseDir)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
  const uid = process.platform !== "win32" ? process.getuid?.() : undefined;
  const removed: string[] = [];
  const failures: SandboxSweepFailure[] = [];

  for (const entry of entries) {
    if (!entry.name.startsWith(SANDBOX_PREFIX)) continue;
    const candidate = join(baseDir, entry.name);
    const info = yield* fs.lstat(candidate).pipe(
      Effect.map(Option.some),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none())),
    );
    if (Option.isNone(info) || info.value.type !== "Directory") continue;
    if (uid !== undefined && Option.getOrUndefined(info.value.uid) !== uid) continue;

    const leased = yield* Effect.result(
      tryAcquireLease(join(candidate, SANDBOX_LEASE_FILE), { create: false }),
    );
    if (leased._tag === "Failure") {
      failures.push({ path: candidate, problem: leased.failure.message });
      continue;
    }
    // Without a lease, a live build holds it or there is no lease file.
    const lease = leased.success;
    if (!lease) continue;

    // Another sweeper that removed it first did the work, so it is not counted here.
    const outcome = yield* removeSandbox(candidate, lease.release).pipe(
      Effect.catch((error) => Effect.succeed({ problem: String(error) })),
      Effect.ensuring(lease.release),
    );

    if (outcome === "gone") continue;
    if (outcome !== "removed") {
      failures.push({ path: candidate, problem: outcome.problem });
      continue;
    }
    if (yield* pathExistsLstat(candidate)) {
      failures.push({ path: candidate, problem: "sandbox directory still exists after removal" });
      continue;
    }
    removed.push(candidate);
  }

  if (failures.length > 0) {
    return yield* new SandboxSweepError({ removed, failures });
  }
  return removed as readonly string[];
});

/**
 * On Linux `bwrap` mounts a fresh `--tmpfs /tmp`. If a required read-only path (such as an entrypoint in a test
 * fixture or a repo checkout copied under `/tmp`) lives beneath `/tmp`, compute the minimal enclosing directory
 * strictly below `/tmp` to bind read-only. Never binds `/tmp` itself.
 */
const tmpReadOnlyRoot = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const realTmp = yield* fs.realPath("/tmp").pipe(Effect.catch(() => Effect.succeed("/tmp")));
  const prefixes = [...new Set(["/tmp", realTmp])];
  const matchedPrefix = prefixes.find((prefix) => filePath.startsWith(`${prefix}/`));
  if (!matchedPrefix) return undefined;

  const entryDir = dirname(filePath);
  let best = entryDir;
  let current = entryDir;
  while (current.startsWith(`${matchedPrefix}/`)) {
    if (yield* fs.exists(join(current, "package.json"))) best = current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return best;
});

/** Publishes Hutch's outputs for this platform and channel as one generation of the channel's release. */
const publishDeclaredOutputs = Effect.fnUntraced(function* (options: {
  readonly stagedProject: string;
  readonly realProjectDir: string;
  readonly app: DesktopApp;
  readonly env: "dev" | "stable";
}) {
  const fs = yield* FileSystem.FileSystem;
  const { stagedProject, realProjectDir, app, env } = options;
  const channel = channelFolder(env);
  const platformTag = buildPlatformTag();
  const bundle = channelDirectory(stagedProject, app, env);
  if (!(yield* pathExistsLstat(bundle))) {
    return yield* new BuildOutputError({
      path: bundle,
      problem: "Hutch completed without creating it",
    });
  }

  const artifacts: string[] = [];
  const folder = join(stagedProject, HUTCH_ARTIFACTS);
  if (env === "stable" && (yield* pathExistsLstat(folder))) {
    for (const entry of yield* fs.readDirectoryEntries(folder)) {
      if (entry.type !== "File" || entry.name.startsWith(".")) continue;
      if (entry.name.startsWith(`${channel}-`) || entry.name.startsWith(`${platformTag}-`)) {
        artifacts.push(join(folder, entry.name));
      }
    }
  }
  // Hutch replaces the stable Linux bundle with a self-extractor. The CLI needs
  // the runnable payload so its cache covers the actual launcher and service.
  let runnable = bundle;
  if (app.kind === "editor" && env === "stable" && process.platform === "linux") {
    const payload = artifacts.find(
      (path) => path.startsWith(join(folder, channel + "-")) && path.endsWith(".tar.zst"),
    );
    if (!payload) {
      return yield* new BuildOutputError({ path: folder, problem: "Missing Linux editor payload" });
    }
    runnable = yield* fs.makeTempDirectoryScoped({ directory: stagedProject, prefix: "editor-" });
    const compressed = yield* fs.readFile(payload);
    yield* Effect.tryPromise({
      try: async () => new Bun.Archive(await Bun.zstdDecompress(compressed)).extract(runnable),
      catch: (cause) => new BuildOutputError({ path: payload, problem: String(cause) }),
    });
  }
  return yield* publishRelease(
    desktopRelease(realProjectDir, app, env),
    { bundle: runnable, artifacts },
    { boundaryRoot: realProjectDir },
  );
});

/**
 * Resolves the current build of a channel of the project with `desktop.json` in `project`, which says where its builds
 * are. The paths stay valid until `pruneDesktopReleases` removes the build.
 */
export const readDesktopRelease = Effect.fn("readDesktopRelease")(function* (
  project: string,
  env: "dev" | "stable",
) {
  const fs = yield* FileSystem.FileSystem;
  const app = yield* readDesktopApp(project);
  const realProjectDir = yield* fs.realPath(resolve(project));
  return yield* readRelease(desktopRelease(realProjectDir, app, env), {
    boundaryRoot: realProjectDir,
  });
});

/**
 * Removes the builds of both channels except the current and the previous one. A program started from an older build
 * loses its files, so this runs only when asked (`hutch clean <project>`).
 */
export const pruneDesktopReleases = Effect.fn("pruneDesktopReleases")(function* (project: string) {
  const fs = yield* FileSystem.FileSystem;
  const app = yield* readDesktopApp(project);
  const realProjectDir = yield* fs.realPath(resolve(project));
  const removed: string[] = [];
  for (const env of ["dev", "stable"] as const) {
    const stream = desktopRelease(realProjectDir, app, env);
    removed.push(...(yield* pruneReleases(stream, { boundaryRoot: realProjectDir })));
  }
  return removed as readonly string[];
});

export interface BuildOptions<E = never, R = never> {
  /** Runs inside the per-build sandbox scope right after Hutch succeeds, before outputs are published and the sandbox is discarded. */
  readonly inspect?: (sandbox: {
    readonly home: string;
    readonly project: string;
  }) => Effect.Effect<void, E, R>;
}

/**
 * Builds the project in a per-build private 0700 sandbox guarded by an OS-backed exclusive lease,
 * containing a verified copy of `HUTCH_HOME`, the unpacked Hutch binary, and a freshly generated packaging
 * directory (generated configs + real copies of declared inputs, no symlinks, no startup files).
 * Validates every output path component (no symlinks, inside the project) and ownership mark before staging,
 * then publishes only the declared outputs for the current platform and channel via the shared staged publisher.
 * Returns the build it published, with the paths of the app and its installers.
 */
export const build = Effect.fn("build")(function* <E = never, R = never>(
  project: string,
  app: DesktopApp,
  env: "dev" | "stable",
  cache: string,
  options?: BuildOptions<E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const tools = yield* toolchain;
  const sourceHome = hutchHome(cache, tools);
  yield* fs
    .lstat(sourceHome)
    .pipe(
      Effect.catchReason(
        "PlatformError",
        "NotFound",
        () => new NoHutchHomeError({ home: sourceHome }),
      ),
    );
  yield* checkPrivateDir(sourceHome);

  const projectDir = resolve(project);
  const realProjectDir = yield* fs.realPath(projectDir);

  const validated = yield* decodeDesktopApp(app).pipe(
    Effect.mapError(
      (error) =>
        new DesktopConfigError({
          file: projectDir,
          problem: String(error),
        }),
    ),
  );

  // Fail before creating a sandbox or running Hutch when the channel cannot be published.
  yield* verifyReleaseStream(desktopRelease(realProjectDir, validated, env), {
    boundaryRoot: realProjectDir,
  });

  const verifiedSandbox = yield* acquireLeasedSandbox(buildTmpDir());
  // Sweep crash-left sandboxes in the verified temp directory after confirming its parent chain is trusted.
  yield* sweepStaleSandboxes(dirname(verifiedSandbox));

  const stagedHome = `${verifiedSandbox}/home`;
  const stagedProject = `${verifiedSandbox}/project`;
  const hutchDir = `${verifiedSandbox}/hutch`;

  const core = yield* digestArchive(yield* readArchive(tools.core, cache));
  yield* copyHomeTree(sourceHome, stagedHome);
  const expectedHome = homeFiles(tools, core);
  yield* expectFiles(stagedHome, yield* digestFolder(stagedHome), expectedHome);

  const program = yield* unpackHutch(cache, hutchDir);
  const realEntry = yield* preparePackagingDir(
    projectDir,
    realProjectDir,
    validated,
    stagedProject,
    env,
  );

  const readonlyBinds: string[] = [hutchDir];
  if (process.platform === "linux") {
    for (const candidate of [realEntry, launcher, process.execPath]) {
      const root = yield* tmpReadOnlyRoot(candidate);
      if (root) readonlyBinds.push(root);
    }
  }

  yield* runSealed([program, "electrobun", "build", `--env=${env}`], {
    cwd: stagedProject,
    home: stagedHome,
    network: "denied",
    readonly: readonlyBinds,
  }).pipe(keepingPersonalFiles);

  // Verify the per-build HUTCH_HOME copy Hutch actually used before publishing or discarding it.
  const actualHomeAfter = new Map(
    [...(yield* digestFolder(stagedHome))].filter(([path]) => !path.startsWith("state/")),
  );
  yield* expectFiles(stagedHome, actualHomeAfter, expectedHome);

  if (options?.inspect) {
    yield* options.inspect({ home: stagedHome, project: stagedProject });
  }

  return yield* publishDeclaredOutputs({ stagedProject, realProjectDir, app: validated, env });
}, Effect.scoped);
