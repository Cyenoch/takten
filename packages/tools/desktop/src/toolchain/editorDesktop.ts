import { launchNativeEditor, resolveProjectLaunchArg } from "@takten/tools-host/desktopLaunch";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  editorLoading,
  EDITOR_LOADING_SCRIPT,
  EDITOR_LOADING_STYLES,
} from "@takten/tools-host/editorLoading";
import type { ResolvedRelease } from "@takten/tools-host/publish";
import { Effect, FileSystem, Result, Schema } from "effect";
import { CACHE } from "./cache";
import {
  DEFAULT_BUILD_FOLDER,
  DESKTOP_MANIFEST,
  EDITOR_SERVICE_BUNDLE_PATH,
  type DesktopApp,
} from "./config";
import { VERSIONS } from "./digests";
import {
  build,
  BuildOutputError,
  channelFolder,
  collectDeclaredIconFiles,
  DesktopConfigError,
  readDesktopApp,
  readDesktopRelease,
} from "./hutch";

export type DesktopBuildEnv = "dev" | "stable";

export const DESKTOP_PACKAGE_DIR = resolve(fileURLToPath(new URL("../../", import.meta.url)));

const STAMP_VERSION = 1 as const;

export const EditorDesktopBuildStamp = Schema.Struct({
  version: Schema.Literal(STAMP_VERSION),
  generation: Schema.String,
  fingerprint: Schema.String,
  appVersion: Schema.String,
  electrobun: Schema.String,
});
export type EditorDesktopBuildStamp = typeof EditorDesktopBuildStamp.Type;

const decodeStamp = Schema.decodeUnknownResult(Schema.fromJsonString(EditorDesktopBuildStamp), {
  onExcessProperty: "error",
});

export interface InspectedEditorBundle {
  readonly appBundle: string;
  readonly launcher: string;
  readonly entryJs: string;
  readonly editorServiceJs: string;
}

export interface BuiltEditorDesktop extends InspectedEditorBundle {
  readonly app: DesktopApp;
  readonly env: DesktopBuildEnv;
  readonly release: ResolvedRelease;
  readonly rebuilt: boolean;
}

const isNonEmptyRegularFile = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs
    .lstat(path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (!info || info.type !== "File") return false;
  return info.size > 0n;
});

/**
 * Validates and locates the packaged editor bundle, its native launcher executable,
 * `Resources/app/bun/index.js`, and `Resources/app/bun/editor-service.js`.
 */
export const inspectEditorBundle = Effect.fn("inspectEditorBundle")(function* (
  releaseBundleDir: string,
  platform: NodeJS.Platform = process.platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const bundleInfo = yield* fs
    .lstat(releaseBundleDir)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (!bundleInfo || bundleInfo.type !== "Directory") return null;

  if (platform === "darwin") {
    const entries = yield* fs.readDirectoryEntries(releaseBundleDir);
    const appDir = entries.find(
      (entry) => entry.type === "Directory" && entry.name.endsWith(".app"),
    );
    if (!appDir) return null;

    const appBundle = join(releaseBundleDir, appDir.name);
    const infoPlist = join(appBundle, "Contents", "Info.plist");
    const launcher = join(appBundle, "Contents", "MacOS", "launcher");
    const entryJs = join(appBundle, "Contents", "Resources", "app", "bun", "index.js");
    const editorServiceJs = join(
      appBundle,
      "Contents",
      "Resources",
      "app",
      EDITOR_SERVICE_BUNDLE_PATH,
    );

    const checks = yield* Effect.all([
      isNonEmptyRegularFile(infoPlist),
      isNonEmptyRegularFile(launcher),
      isNonEmptyRegularFile(entryJs),
      isNonEmptyRegularFile(editorServiceJs),
    ]);
    return checks.every(Boolean) ? { appBundle, launcher, entryJs, editorServiceJs } : null;
  }

  const [entryJs] = yield* Effect.promise(() =>
    Array.fromAsync(
      new Bun.Glob("**/Resources/app/bun/index.js").scan({
        cwd: releaseBundleDir,
        absolute: true,
      }),
    ),
  );
  const [editorServiceJs] = yield* Effect.promise(() =>
    Array.fromAsync(
      new Bun.Glob(`**/Resources/app/${EDITOR_SERVICE_BUNDLE_PATH}`).scan({
        cwd: releaseBundleDir,
        absolute: true,
      }),
    ),
  );
  const launcherName = platform === "win32" ? "launcher.exe" : "launcher";
  const [launcher] = yield* Effect.promise(() =>
    Array.fromAsync(
      new Bun.Glob(`**/${launcherName}`).scan({
        cwd: releaseBundleDir,
        absolute: true,
      }),
    ),
  );
  if (!entryJs || !editorServiceJs || !launcher) return null;
  const checks = yield* Effect.all([
    isNonEmptyRegularFile(launcher),
    isNonEmptyRegularFile(entryJs),
    isNonEmptyRegularFile(editorServiceJs),
  ]);
  return checks.every(Boolean)
    ? { appBundle: releaseBundleDir, launcher, entryJs, editorServiceJs }
    : null;
});

/** Path to the cached editor build stamp stored inside `<desktopDir>/<buildFolder>`. */
export function editorDesktopStampPath(
  desktopDir: string,
  app: Pick<DesktopApp, "buildFolder">,
  env: DesktopBuildEnv,
): string {
  return join(
    resolve(desktopDir),
    app.buildFolder ?? DEFAULT_BUILD_FOLDER,
    `.editor-desktop-stamp-${channelFolder(env)}.json`,
  );
}

/**
 * Computes a deterministic SHA-256 fingerprint of all desktop shell build inputs
 * (`desktop.json`, `hutch-digests.json`, `package.json`, runtime sources under `src/`, and
 * declared `icons` assets).
 */
export const computeEditorDesktopFingerprint = Effect.fn("computeEditorDesktopFingerprint")(
  function* (desktopDir: string, env: DesktopBuildEnv) {
    const fs = yield* FileSystem.FileSystem;
    const root = resolve(desktopDir);
    const realRoot = yield* fs.realPath(root);
    const app = yield* readDesktopApp(realRoot);
    const { files: iconFiles } = yield* collectDeclaredIconFiles(realRoot, app.icons);

    const hasher = new Bun.CryptoHasher("sha256");
    const addRecord = (key: string, bytes: Uint8Array) => {
      hasher.update(`${key}\0${bytes.byteLength}\0`);
      hasher.update(bytes);
    };
    const encoder = new TextEncoder();
    addRecord("meta:env", encoder.encode(env));
    addRecord("meta:platform", encoder.encode(`${process.platform}-${process.arch}`));
    // The native splash is bundled, while the next page reads the shared design at startup.
    addRecord("loading:html", encoder.encode(editorLoading("", "")));
    addRecord("loading:css", encoder.encode(EDITOR_LOADING_STYLES));
    addRecord("loading:js", encoder.encode(EDITOR_LOADING_SCRIPT));

    const staticFiles = [DESKTOP_MANIFEST, "hutch-digests.json", "package.json"];
    const sourceFiles = yield* Effect.promise(() =>
      Array.fromAsync(new Bun.Glob("src/**/*.ts").scan({ cwd: realRoot })),
    );
    const filteredSources = sourceFiles
      .map((rel) => rel.replaceAll("\\", "/"))
      .filter((rel) => !rel.endsWith(".test.ts") && !rel.startsWith("src/shell/testing/"))
      .sort();

    for (const rel of [...staticFiles, ...filteredSources, ...iconFiles]) {
      const fullPath = join(realRoot, rel);
      const exists = yield* fs.exists(fullPath);
      if (!exists) {
        addRecord(relative(realRoot, fullPath), encoder.encode("<missing>"));
        continue;
      }
      addRecord(rel, yield* fs.readFile(fullPath));
    }
    return hasher.digest("hex");
  },
);

const assertEditorManifest = Effect.fnUntraced(function* (desktopDir: string) {
  const app = yield* readDesktopApp(desktopDir);
  if (app.kind !== "editor") {
    return yield* new DesktopConfigError({
      file: join(resolve(desktopDir), DESKTOP_MANIFEST),
      problem: `expected kind "editor", got "${app.kind}"`,
    });
  }
  return app;
});

const writeBuildStamp = Effect.fnUntraced(function* (
  stampPath: string,
  stamp: EditorDesktopBuildStamp,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dirname(stampPath), { recursive: true });
  const tempPath = `${stampPath}.${crypto.randomUUID()}.tmp`;
  yield* fs.writeFileString(tempPath, `${JSON.stringify(stamp, null, 2)}\n`);
  yield* fs.rename(tempPath, stampPath);
});

const readBuildStamp = Effect.fnUntraced(function* (stampPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(stampPath)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));
  if (text === undefined) return undefined;
  const decoded = decodeStamp(text);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
});

/** Runs an offline Hutch build for the desktop editor and verifies the packaged `.app` and `editor-service.js`. */
export const buildEditorDesktop = Effect.fn("buildEditorDesktop")(function* (
  options: {
    readonly desktopDir?: string;
    readonly env?: DesktopBuildEnv;
    readonly cache?: string;
  } = {},
) {
  const desktopDir = resolve(options.desktopDir ?? DESKTOP_PACKAGE_DIR);
  const env = options.env ?? "dev";
  const cache = options.cache ?? CACHE;

  const app = yield* assertEditorManifest(desktopDir);
  // Capture the input fingerprint BEFORE Hutch runs so edits made mid-build never get stamped onto stale outputs.
  const fingerprint = yield* computeEditorDesktopFingerprint(desktopDir, env);
  const release = yield* build(desktopDir, app, env, cache);
  const inspected = yield* inspectEditorBundle(release.bundle);
  if (inspected === null) {
    return yield* new BuildOutputError({
      path: release.bundle,
      problem: `missing packaged editor bundle or ${EDITOR_SERVICE_BUNDLE_PATH}`,
    });
  }

  yield* writeBuildStamp(editorDesktopStampPath(desktopDir, app, env), {
    version: STAMP_VERSION,
    generation: release.generation,
    fingerprint,
    appVersion: app.version,
    electrobun: VERSIONS.electrobun,
  });

  return {
    app,
    env,
    release,
    rebuilt: true,
    ...inspected,
  } satisfies BuiltEditorDesktop;
});

/**
 * Resolves the latest packaged editor build when present and up-to-date, or performs an offline
 * Hutch build first if `--rebuild` is requested, no bundle exists yet, or inputs/version changed.
 */
export const ensureEditorDesktopBuild = Effect.fn("ensureEditorDesktopBuild")(function* (
  options: {
    readonly desktopDir?: string;
    readonly env?: DesktopBuildEnv;
    readonly rebuild?: boolean;
    readonly cache?: string;
  } = {},
) {
  const desktopDir = resolve(options.desktopDir ?? DESKTOP_PACKAGE_DIR);
  const env = options.env ?? "dev";
  const cache = options.cache ?? CACHE;
  const app = yield* assertEditorManifest(desktopDir);

  if (!options.rebuild) {
    const release = yield* readDesktopRelease(desktopDir, env).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (release !== undefined) {
      const inspected = yield* inspectEditorBundle(release.bundle);
      if (inspected !== null) {
        const fingerprint = yield* computeEditorDesktopFingerprint(desktopDir, env);
        const stamp = yield* readBuildStamp(editorDesktopStampPath(desktopDir, app, env));
        if (
          stamp !== undefined &&
          stamp.generation === release.generation &&
          stamp.fingerprint === fingerprint &&
          stamp.appVersion === app.version &&
          stamp.electrobun === VERSIONS.electrobun
        ) {
          return {
            app,
            env,
            release,
            rebuilt: false,
            ...inspected,
          } satisfies BuiltEditorDesktop;
        }
      }
    }
  }

  return yield* buildEditorDesktop({ desktopDir, env, cache });
});

/** Ensures the desktop editor bundle is built (offline) and launches the native desktop window, returning immediately. */
export const launchEditorDesktop = Effect.fn("launchEditorDesktop")(function* (
  options: {
    readonly desktopDir?: string;
    readonly env?: DesktopBuildEnv;
    readonly rebuild?: boolean;
    readonly projectDir?: string;
    readonly cwd?: string;
    readonly cache?: string;
    readonly platform?: NodeJS.Platform;
    readonly spawnDetached?: (
      command: readonly [string, ...string[]],
      env: Readonly<Record<string, string | undefined>>,
    ) => void;
  } = {},
) {
  const projectDir = yield* resolveProjectLaunchArg(options.projectDir, options.cwd);
  const built = yield* ensureEditorDesktopBuild({
    ...(options.desktopDir !== undefined && { desktopDir: options.desktopDir }),
    ...(options.env !== undefined && { env: options.env }),
    ...(options.rebuild !== undefined && { rebuild: options.rebuild }),
    ...(options.cache !== undefined && { cache: options.cache }),
  });

  const command = yield* launchNativeEditor(built, projectDir, {
    ...options,
    ...(built.env === "stable" && {
      environment: {
        TAKTEN_SERVICE_MODULE: resolve(DESKTOP_PACKAGE_DIR, "../editor/src/service.ts"),
        TAKTEN_CLI_NEW_PROJECT: resolve(DESKTOP_PACKAGE_DIR, "../cli/src/newProject.ts"),
      },
    }),
  });
  return { built, projectDir, command };
});
