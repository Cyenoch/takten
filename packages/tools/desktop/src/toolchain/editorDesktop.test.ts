import {
  buildLaunchCommand,
  buildLaunchEnv,
  resolveProjectLaunchArg,
} from "@takten/tools-host/desktopLaunch";
import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Stream } from "effect";
import { HttpClient, HttpClientError } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import { CACHE, findGitMainRepoRoot, resolveDesktopCache } from "./cache";
import { configFiles, DESKTOP_MANIFEST, EDITOR_SERVICE_BUNDLE_PATH } from "./config";
import { unpackDevkit } from "./devkit";
import { currentToolchainSync, VERSIONS } from "./digests";
import {
  buildEditorDesktop,
  computeEditorDesktopFingerprint,
  DESKTOP_PACKAGE_DIR,
  editorDesktopStampPath,
  ensureEditorDesktopBuild,
  inspectEditorBundle,
  launchEditorDesktop,
} from "./editorDesktop";
import { hutchHome, readDesktopApp } from "./hutch";

const tempRoot = await realpath(await mkdtemp(join(tmpdir(), "takten-editor-desktop-test-")));
afterAll(() => rm(tempRoot, { recursive: true, force: true }));

const archiveName = (url: string) => url.slice(url.lastIndexOf("/") + 1);

const hasOfflineCache = async (): Promise<boolean> => {
  const tools = currentToolchainSync();
  if (!tools) return false;
  return Bun.file(
    join(hutchHome(CACHE, tools), "toolchains", "bun", VERSIONS.bun, tools.platform, "bun"),
  ).exists();
};

function readPngDimensions(bytes: Uint8Array): readonly [number, number] {
  const magic = [137, 80, 78, 71, 13, 10, 26, 10];
  expect(bytes.byteLength).toBeGreaterThanOrEqual(24);
  for (let i = 0; i < magic.length; i++) expect(bytes[i]).toBe(magic[i]);
  expect(new TextDecoder().decode(bytes.subarray(12, 16))).toBe("IHDR");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [view.getUint32(16, false), view.getUint32(20, false)];
}

test("packages/tools/desktop/desktop.json is a valid editor manifest matching package entry", async () => {
  const app = await Effect.runPromise(
    readDesktopApp(DESKTOP_PACKAGE_DIR).pipe(Effect.provide(BunServices.layer)),
  );
  expect(app.kind).toBe("editor");
  expect(app.name).toBe("Takten");
  expect(app.identifier).toBe("dev.takten.editor");
  expect(app.entry).toBe("src/shell/main.ts");
  expect(await Bun.file(join(DESKTOP_PACKAGE_DIR, app.entry)).exists()).toBe(true);
});

test("desktop.json icons resolve to valid macOS .iconset (10 sizes), Windows .ico (4 frames), and Linux 512x512 .png", async () => {
  const app = await Effect.runPromise(
    readDesktopApp(DESKTOP_PACKAGE_DIR).pipe(Effect.provide(BunServices.layer)),
  );
  expect(app.icons).toEqual({
    mac: "assets/takten.iconset",
    win: "assets/takten.ico",
    linux: "assets/takten.png",
  });

  const generated = configFiles({ ...app, entry: join(DESKTOP_PACKAGE_DIR, app.entry) });
  expect(generated["electrobun.config.ts"]).toContain('"icons": "assets/takten.iconset"');
  expect(generated["electrobun.config.ts"]).toContain('"icon": "assets/takten.ico"');
  expect(generated["electrobun.config.ts"]).toContain('"icon": "assets/takten.png"');

  const expectedIconset = [
    ["icon_16x16.png", 16],
    ["icon_16x16@2x.png", 32],
    ["icon_32x32.png", 32],
    ["icon_32x32@2x.png", 64],
    ["icon_128x128.png", 128],
    ["icon_128x128@2x.png", 256],
    ["icon_256x256.png", 256],
    ["icon_256x256@2x.png", 512],
    ["icon_512x512.png", 512],
    ["icon_512x512@2x.png", 1024],
  ] as const;
  for (const [fileName, size] of expectedIconset) {
    const pngBytes = await Bun.file(join(DESKTOP_PACKAGE_DIR, app.icons!.mac!, fileName)).bytes();
    expect(readPngDimensions(pngBytes)).toEqual([size, size]);
  }

  const linuxBytes = await Bun.file(join(DESKTOP_PACKAGE_DIR, app.icons!.linux!)).bytes();
  expect(readPngDimensions(linuxBytes)).toEqual([512, 512]);

  const icoBytes = await Bun.file(join(DESKTOP_PACKAGE_DIR, app.icons!.win!)).bytes();
  const icoView = new DataView(icoBytes.buffer, icoBytes.byteOffset, icoBytes.byteLength);
  expect(icoView.getUint16(0, true)).toBe(0);
  expect(icoView.getUint16(2, true)).toBe(1);
  expect(icoView.getUint16(4, true)).toBe(4);
  const icoSizes: number[] = [];
  for (let i = 0; i < 4; i++) {
    const entryOffset = 6 + i * 16;
    const rawW = icoBytes[entryOffset]!;
    const rawH = icoBytes[entryOffset + 1]!;
    const width = rawW === 0 ? 256 : rawW;
    const height = rawH === 0 ? 256 : rawH;
    const byteSize = icoView.getUint32(entryOffset + 8, true);
    const dataOffset = icoView.getUint32(entryOffset + 12, true);
    expect(width).toBe(height);
    expect(readPngDimensions(icoBytes.subarray(dataOffset, dataOffset + byteSize))).toEqual([
      width,
      height,
    ]);
    icoSizes.push(width);
  }
  expect(icoSizes).toEqual([16, 32, 48, 256]);
});

test("computeEditorDesktopFingerprint tracks declared icon assets and triggers ensureEditorDesktopBuild rebuilds on icon edits", async () => {
  const fixtureDir = join(tempRoot, "icon-fingerprint-fixture");
  await mkdir(join(fixtureDir, "src", "shell"), { recursive: true });
  await mkdir(join(fixtureDir, "assets", "takten.iconset"), { recursive: true });
  await Bun.write(
    join(fixtureDir, "package.json"),
    JSON.stringify({ name: "fixture-icon-fp", version: "0.1.0" }),
  );
  await Bun.write(
    join(fixtureDir, "hutch-digests.json"),
    await Bun.file(join(DESKTOP_PACKAGE_DIR, "hutch-digests.json")).text(),
  );
  await Bun.write(
    join(fixtureDir, DESKTOP_MANIFEST),
    JSON.stringify({
      kind: "editor",
      name: "TaktenIconFp",
      identifier: "dev.takten.editor.iconfp",
      version: "0.1.0",
      entry: "src/shell/main.ts",
      icons: {
        mac: "assets/takten.iconset",
        win: "assets/takten.ico",
        linux: "assets/takten.png",
      },
      activateOnLaunch: false,
    }),
  );
  await Bun.write(join(fixtureDir, "src", "shell", "main.ts"), 'console.log("icon-fp");\n');
  const iconPngPath = join(fixtureDir, "assets", "takten.iconset", "icon_16x16.png");
  const basePngBytes = await Bun.file(
    join(DESKTOP_PACKAGE_DIR, "assets", "takten.iconset", "icon_16x16.png"),
  ).bytes();
  await Bun.write(iconPngPath, basePngBytes);
  await Bun.write(join(fixtureDir, "assets", "takten.ico"), new Uint8Array([0, 0, 1, 0]));
  await Bun.write(join(fixtureDir, "assets", "takten.png"), basePngBytes);

  const fp = () =>
    Effect.runPromise(
      computeEditorDesktopFingerprint(fixtureDir, "dev").pipe(Effect.provide(BunServices.layer)),
    );

  const initialFp = await fp();

  // Mutating an .iconset PNG invalidates the fingerprint.
  const mutatedPng = new Uint8Array(basePngBytes);
  mutatedPng[mutatedPng.length - 1] = mutatedPng[mutatedPng.length - 1]! ^ 0xff;
  await Bun.write(iconPngPath, mutatedPng);
  const afterPngEditFp = await fp();
  expect(afterPngEditFp).not.toBe(initialFp);

  // Mutating Windows .ico and Linux .png also invalidates the fingerprint.
  await Bun.write(join(fixtureDir, "assets", "takten.ico"), new Uint8Array([0, 0, 1, 1]));
  const afterIcoEditFp = await fp();
  expect(afterIcoEditFp).not.toBe(afterPngEditFp);

  await Bun.write(join(fixtureDir, "assets", "takten.png"), mutatedPng);
  const afterLinuxEditFp = await fp();
  expect(afterLinuxEditFp).not.toBe(afterIcoEditFp);

  // Symlinked files inside .iconset are rejected with DesktopConfigError.
  const externalTarget = join(tempRoot, "icon-fp-outside.png");
  await Bun.write(externalTarget, basePngBytes);
  const linkedPng = join(fixtureDir, "assets", "takten.iconset", "icon_32x32.png");
  await symlink(externalTarget, linkedPng);
  const symlinkErr = await Effect.runPromise(
    Effect.flip(computeEditorDesktopFingerprint(fixtureDir, "dev")).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(symlinkErr._tag).toBe("DesktopConfigError");
  await rm(linkedPng);

  if (process.platform === "win32" || !(await hasOfflineCache())) return;

  // Real build: restore valid 16x16 PNG, build once, verify unchanged reuses bundle, then edit PNG and verify rebuild.
  await Bun.write(iconPngPath, basePngBytes);
  const first = await Effect.runPromise(
    ensureEditorDesktopBuild({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(first.rebuilt).toBe(true);

  const cached = await Effect.runPromise(
    ensureEditorDesktopBuild({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(cached.rebuilt).toBe(false);

  // Add another valid size entry inside .iconset (guaranteed valid PNG bytes) -> triggers automatic rebuild.
  await Bun.write(join(fixtureDir, "assets", "takten.iconset", "icon_32x32.png"), basePngBytes);
  const rebuilt = await Effect.runPromise(
    ensureEditorDesktopBuild({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(rebuilt.rebuilt).toBe(true);
  expect(rebuilt.release.generation).not.toBe(first.release.generation);
}, 60_000);

test("resolveDesktopCache falls back to main repo cache in a git worktree only when main cache holds the offline toolchain", async () => {
  const tools = currentToolchainSync();
  if (!tools) return;

  const mainRepo = join(tempRoot, "wt-main-repo");
  const worktree = join(tempRoot, "wt-linked");
  const gitWorktreeAdmin = join(mainRepo, ".git", "worktrees", "wt-linked");
  await mkdir(gitWorktreeAdmin, { recursive: true });
  await mkdir(worktree, { recursive: true });
  await Bun.write(join(worktree, ".git"), `gitdir: ${gitWorktreeAdmin}\n`);
  await Bun.write(join(gitWorktreeAdmin, "commondir"), "../..\n");

  expect(findGitMainRepoRoot(worktree)).toBe(await realpath(mainRepo));
  expect(findGitMainRepoRoot(mainRepo)).toBeNull();

  const localCache = join(
    await realpath(worktree),
    "node_modules",
    ".cache",
    "takten-desktop",
    VERSIONS.electrobun,
  );
  const mainCache = join(
    await realpath(mainRepo),
    "node_modules",
    ".cache",
    "takten-desktop",
    VERSIONS.electrobun,
  );

  // Neither has offline toolchain yet -> defaults to local worktree cache so `setup` stays local.
  expect(resolveDesktopCache(worktree, tools)).toBe(localCache);

  // Main repo has full offline toolchain (`home-<platform>` + hutch + core archives) -> falls back to mainCache.
  await mkdir(join(mainCache, `home-${tools.platform}`), { recursive: true });
  await Bun.write(join(mainCache, "archives", archiveName(tools.hutch.url)), "hutch");
  await Bun.write(join(mainCache, "archives", archiveName(tools.core.url)), "core");
  expect(resolveDesktopCache(worktree, tools)).toBe(mainCache);

  // Once the worktree has its own complete cache, local worktree cache wins over main repo.
  await mkdir(join(localCache, `home-${tools.platform}`), { recursive: true });
  await Bun.write(join(localCache, "archives", archiveName(tools.hutch.url)), "hutch-local");
  await Bun.write(join(localCache, "archives", archiveName(tools.core.url)), "core-local");
  expect(resolveDesktopCache(worktree, tools)).toBe(localCache);
});

test("unpackDevkit reuses verified core archive from fallback cache offline and rejects corrupted fallback archives", async () => {
  const tools = currentToolchainSync();
  if (!tools) return;
  const mainCoreArchive = join(CACHE, "archives", archiveName(tools.core.url));
  const offlineHttp = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "offline test transport",
          }),
        }),
      ),
    ),
  );
  const testLayer = Layer.merge(BunServices.layer, offlineHttp);

  const missing = await Effect.runPromise(
    Effect.flip(unpackDevkit(join(tempRoot, "devkit-missing"))).pipe(Effect.provide(testLayer)),
  );
  expect(missing._tag).toBe("DownloadError");

  if (!(await Bun.file(mainCoreArchive).exists())) return;
  const localCache = join(tempRoot, "devkit-local-cache");
  await Effect.runPromise(unpackDevkit(localCache, CACHE).pipe(Effect.provide(testLayer)));
  expect(await Bun.file(join(localCache, "api", "sdks", "main", "index.ts")).exists()).toBe(true);

  const corruptFallback = join(tempRoot, "devkit-corrupt-fallback");
  const corruptArchive = join(corruptFallback, "archives", archiveName(tools.core.url));
  await mkdir(dirname(corruptArchive), { recursive: true });
  await Bun.write(corruptArchive, "corrupted-bytes");

  const emptyLocal = join(tempRoot, "devkit-empty-local");
  const err = await Effect.runPromise(
    Effect.flip(unpackDevkit(emptyLocal, corruptFallback)).pipe(Effect.provide(testLayer)),
  );
  expect(err._tag).toBe("DigestError");
});

test("resolveProjectLaunchArg normalizes relative directories to canonical absolute paths and rejects missing or file paths", async () => {
  expect(await Effect.runPromise(resolveProjectLaunchArg(undefined, tempRoot))).toBeUndefined();

  const workspace = join(tempRoot, "launch-arg-workspace");
  const project = join(workspace, "my-game");
  const symlinkAlias = join(workspace, "my-game-link");
  const regularFile = join(workspace, "not-a-dir.txt");
  await mkdir(project, { recursive: true });
  await symlink(project, symlinkAlias);
  await Bun.write(regularFile, "hello");

  const resolved = await Effect.runPromise(resolveProjectLaunchArg("./my-game-link", workspace));
  expect(resolved).toBe(await realpath(project));

  const missingErr = await Effect.runPromise(
    Effect.flip(resolveProjectLaunchArg("./missing-game", workspace)),
  );
  expect(missingErr._tag).toBe("EditorDesktopLaunchError");
  expect(missingErr.target).toBe(resolve(workspace, "missing-game"));

  const fileErr = await Effect.runPromise(
    Effect.flip(resolveProjectLaunchArg("./not-a-dir.txt", workspace)),
  );
  expect(fileErr._tag).toBe("EditorDesktopLaunchError");
  expect(fileErr.problem).toContain("not a directory");
});

test("buildLaunchCommand constructs macOS open -n commands with TAKTEN_PROJECT_DIR and detached commands elsewhere", () => {
  const macNoProject = buildLaunchCommand({
    platform: "darwin",
    appBundle: "/Applications/Takten.app",
    launcher: "/Applications/Takten.app/Contents/MacOS/launcher",
  });
  expect(macNoProject).toEqual({
    program: "open",
    args: ["-n", "/Applications/Takten.app"],
    env: {},
    detached: false,
  });

  const macWithProject = buildLaunchCommand({
    platform: "darwin",
    appBundle: "/Applications/Takten.app",
    launcher: "/Applications/Takten.app/Contents/MacOS/launcher",
    projectDir: "/Users/dev/sample-game",
  });
  expect(macWithProject).toEqual({
    program: "open",
    args: [
      "-n",
      "/Applications/Takten.app",
      "--env",
      "TAKTEN_PROJECT_DIR=/Users/dev/sample-game",
      "--args",
      "/Users/dev/sample-game",
    ],
    env: {},
    detached: false,
  });

  const linuxWithProject = buildLaunchCommand({
    platform: "linux",
    appBundle: "/opt/takten/bundle",
    launcher: "/opt/takten/bundle/bin/launcher",
    projectDir: "/home/dev/sample-game",
  });
  expect(linuxWithProject).toEqual({
    program: "/opt/takten/bundle/bin/launcher",
    args: ["/home/dev/sample-game"],
    env: { TAKTEN_PROJECT_DIR: "/home/dev/sample-game" },
    detached: true,
  });
});

test("ensureEditorDesktopBuild reuses up-to-date bundles, rebuilds on source change, missing service, or --rebuild, and launches with resolved dir", async () => {
  if (process.platform === "win32" || !(await hasOfflineCache())) return;

  const fixtureDir = join(tempRoot, "editor-desktop-fixture");
  await mkdir(join(fixtureDir, "src", "shell"), { recursive: true });
  await Bun.write(
    join(fixtureDir, "package.json"),
    JSON.stringify({ name: "fixture-desktop", version: "0.1.0" }),
  );
  await Bun.write(
    join(fixtureDir, "hutch-digests.json"),
    await Bun.file(join(DESKTOP_PACKAGE_DIR, "hutch-digests.json")).text(),
  );
  await Bun.write(
    join(fixtureDir, DESKTOP_MANIFEST),
    JSON.stringify({
      kind: "editor",
      name: "TaktenFixture",
      identifier: "dev.takten.editor.fixture",
      version: "0.1.0",
      entry: "src/shell/main.ts",
      activateOnLaunch: false,
    }),
  );
  await Bun.write(join(fixtureDir, "src", "shell", "main.ts"), 'console.log("v1");\n');

  // 1. Initial build via buildEditorDesktop
  const first = await Effect.runPromise(
    buildEditorDesktop({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(first.rebuilt).toBe(true);
  expect(await Bun.file(first.editorServiceJs).exists()).toBe(true);
  expect(await Bun.file(editorDesktopStampPath(fixtureDir, first.app, "dev")).exists()).toBe(true);

  const inspected = await Effect.runPromise(
    inspectEditorBundle(first.release.bundle).pipe(Effect.provide(BunServices.layer)),
  );
  expect(inspected?.editorServiceJs).toBe(first.editorServiceJs);
  expect(first.editorServiceJs).toEndWith(EDITOR_SERVICE_BUNDLE_PATH);

  // 2. Unchanged inputs -> ensureEditorDesktopBuild skips rebuild
  const cached = await Effect.runPromise(
    ensureEditorDesktopBuild({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(cached.rebuilt).toBe(false);
  expect(cached.release.generation).toBe(first.release.generation);

  // 3. Explicit --rebuild forces fresh generation
  const forced = await Effect.runPromise(
    ensureEditorDesktopBuild({
      desktopDir: fixtureDir,
      env: "dev",
      rebuild: true,
      cache: CACHE,
    }).pipe(Effect.provide(BunServices.layer)),
  );
  expect(forced.rebuilt).toBe(true);
  expect(forced.release.generation).not.toBe(first.release.generation);

  // 4. Source edit invalidates fingerprint -> automatic rebuild
  await Bun.write(join(fixtureDir, "src", "shell", "main.ts"), 'console.log("v2");\n');
  const afterEdit = await Effect.runPromise(
    ensureEditorDesktopBuild({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(afterEdit.rebuilt).toBe(true);
  expect(afterEdit.release.generation).not.toBe(forced.release.generation);

  // 5. Missing packaged editor-service.js -> automatic rebuild
  await rm(afterEdit.editorServiceJs);
  const afterMissingService = await Effect.runPromise(
    ensureEditorDesktopBuild({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(afterMissingService.rebuilt).toBe(true);
  expect(await Bun.file(afterMissingService.editorServiceJs).exists()).toBe(true);

  // 6. launchEditorDesktop resolves projectDir, isolates stale parent TAKTEN_PROJECT_DIR, and catches detached spawn errors
  const sampleGame = join(tempRoot, "fixture-sample-game");
  await mkdir(sampleGame, { recursive: true });
  const recordedCommands: {
    program: string;
    args: readonly string[];
    env: Readonly<Record<string, unknown>> | undefined;
    extendEnv: boolean | undefined;
  }[] = [];

  const recordingSpawner = ChildProcessSpawner.make((cmd) =>
    Effect.sync(() => {
      if (cmd._tag === "StandardCommand") {
        recordedCommands.push({
          program: cmd.command,
          args: cmd.args.map((arg) => (typeof arg === "string" ? arg : String(arg))),
          env: cmd.options.env,
          extendEnv: cmd.options.extendEnv,
        });
      }
      return {
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      } as never;
    }),
  );

  const previousProjectEnv = process.env.TAKTEN_PROJECT_DIR;
  process.env.TAKTEN_PROJECT_DIR = "/stale/parent/project";
  try {
    expect(buildLaunchEnv(process.env, {}, undefined).TAKTEN_PROJECT_DIR).toBeUndefined();
    expect(
      buildLaunchEnv(process.env, { TAKTEN_PROJECT_DIR: "/chosen/project" }, "/chosen/project")
        .TAKTEN_PROJECT_DIR,
    ).toBe("/chosen/project");

    // 6a. macOS with projectDir passes resolved dir and strips extendEnv leakage
    const launchedMacWithProject = await Effect.runPromise(
      launchEditorDesktop({
        desktopDir: fixtureDir,
        env: "dev",
        platform: "darwin",
        projectDir: "./fixture-sample-game",
        cwd: tempRoot,
        cache: CACHE,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner),
        Effect.provide(BunServices.layer),
      ),
    );
    expect(launchedMacWithProject.built.rebuilt).toBe(false);
    expect(launchedMacWithProject.projectDir).toBe(await realpath(sampleGame));
    expect(recordedCommands[0]!.program).toBe("open");
    expect(recordedCommands[0]!.args).toEqual([
      "-n",
      launchedMacWithProject.built.appBundle,
      "--env",
      `TAKTEN_PROJECT_DIR=${await realpath(sampleGame)}`,
      "--args",
      await realpath(sampleGame),
    ]);
    expect(recordedCommands[0]!.extendEnv).toBe(false);

    // 6b. F1 regression: macOS without projectDir strips parent TAKTEN_PROJECT_DIR completely
    await Effect.runPromise(
      launchEditorDesktop({
        desktopDir: fixtureDir,
        env: "dev",
        platform: "darwin",
        cache: CACHE,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recordingSpawner),
        Effect.provide(BunServices.layer),
      ),
    );
    expect(recordedCommands[1]!.args).toEqual(["-n", launchedMacWithProject.built.appBundle]);
    expect(recordedCommands[1]!.extendEnv).toBe(false);
    expect(recordedCommands[1]!.env?.TAKTEN_PROJECT_DIR).toBeUndefined();

    // 6c. F1 regression: non-macOS detached launch without projectDir strips parent TAKTEN_PROJECT_DIR
    let capturedDetachedEnv: Readonly<Record<string, string | undefined>> | undefined;
    await Effect.runPromise(
      launchEditorDesktop({
        desktopDir: fixtureDir,
        env: "dev",
        platform: "linux",
        cache: CACHE,
        spawnDetached: (_cmd, env) => {
          capturedDetachedEnv = env;
        },
      }).pipe(Effect.provide(BunServices.layer)),
    );
    expect(capturedDetachedEnv).toBeDefined();
    expect(capturedDetachedEnv!.TAKTEN_PROJECT_DIR).toBeUndefined();

    // 6d. F3 regression: non-macOS synchronous spawn failure maps to typed EditorDesktopLaunchError
    const spawnErr = await Effect.runPromise(
      Effect.flip(
        launchEditorDesktop({
          desktopDir: fixtureDir,
          env: "dev",
          platform: "linux",
          cache: CACHE,
          spawnDetached: () => {
            throw new Error("spawn ENOENT");
          },
        }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
    expect(spawnErr._tag).toBe("EditorDesktopLaunchError");
    expect(spawnErr.message).toContain("spawn ENOENT");
  } finally {
    if (previousProjectEnv === undefined) delete process.env.TAKTEN_PROJECT_DIR;
    else process.env.TAKTEN_PROJECT_DIR = previousProjectEnv;
  }
}, 60_000);

test("F2 regression: buildEditorDesktop captures fingerprint before build() so mid-build source edits force a rebuild", async () => {
  if (process.platform === "win32" || !(await hasOfflineCache())) return;

  const fixtureDir = join(tempRoot, "editor-desktop-f2-race");
  await mkdir(join(fixtureDir, "src", "shell"), { recursive: true });
  await Bun.write(
    join(fixtureDir, "package.json"),
    JSON.stringify({ name: "fixture-f2", version: "0.1.0" }),
  );
  await Bun.write(
    join(fixtureDir, "hutch-digests.json"),
    await Bun.file(join(DESKTOP_PACKAGE_DIR, "hutch-digests.json")).text(),
  );
  await Bun.write(
    join(fixtureDir, DESKTOP_MANIFEST),
    JSON.stringify({
      kind: "editor",
      name: "TaktenF2Race",
      identifier: "dev.takten.editor.f2race",
      version: "0.1.0",
      entry: "src/shell/main.ts",
      activateOnLaunch: false,
    }),
  );
  await Bun.write(join(fixtureDir, "src", "shell", "main.ts"), 'console.log("v1-before-build");\n');

  const preBuildFingerprint = await Effect.runPromise(
    computeEditorDesktopFingerprint(fixtureDir, "dev").pipe(Effect.provide(BunServices.layer)),
  );

  let editedMidBuild = false;
  const mutatingSpawnerLayer = Layer.merge(
    BunServices.layer,
    Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        return ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (
              !editedMidBuild &&
              command._tag === "StandardCommand" &&
              command.args.some((arg) => String(arg).includes("electrobun"))
            ) {
              editedMidBuild = true;
              yield* Effect.promise(() =>
                Bun.write(
                  join(fixtureDir, "src", "shell", "main.ts"),
                  'console.log("v2-edited-mid-build");\n',
                ),
              );
            }
            return yield* spawner.spawn(command);
          }),
        );
      }),
    ).pipe(Layer.provide(BunServices.layer)),
  );

  const built = await Effect.runPromise(
    buildEditorDesktop({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(mutatingSpawnerLayer),
    ),
  );
  expect(editedMidBuild).toBe(true);

  const stamp = (await Bun.file(editorDesktopStampPath(fixtureDir, built.app, "dev")).json()) as {
    readonly fingerprint: string;
  };
  expect(stamp.fingerprint).toBe(preBuildFingerprint);

  const next = await Effect.runPromise(
    ensureEditorDesktopBuild({ desktopDir: fixtureDir, env: "dev", cache: CACHE }).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  expect(next.rebuilt).toBe(true);
  expect(next.release.generation).not.toBe(built.release.generation);
}, 60_000);
