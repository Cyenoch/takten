import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { BuildServiceKey, buildTools } from "@takten/build";
import { CliExitError, createHostEffect, definePlugin } from "@takten/tools-host";
import {
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Scope,
} from "effect";
import { Command } from "effect/cli";
import { TestClock } from "effect/testing";

import { currentCommit } from "../src/git";
import {
  archiveBuild,
  changedFiles,
  readManifest,
  readUploadReceipt,
  releaseCommands,
  releaseLayer,
  snapshotBuild,
  writeUploadReceipt,
} from "../src/index";

const runRelease = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof releaseLayer>>,
): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(releaseLayer)));

setDefaultTimeout(60_000);

let temp: string;
const scopes: Scope.Closeable[] = [];
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-release-test-"));
});
// The tools of a project watch it: they end with its test.
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const output = spyOn(console, "log").mockImplementation(() => {});
beforeEach(() => output.mockClear());
afterAll(() => output.mockRestore());

const MAIN = `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { openChest } from "./chest";
export const inputs = [];
export const configure = (options) =>
  Effect.sync(() => {
    if (options.maxEntities === 7) openChest("chest");
    return createApp(options);
  });
`;
const CHEST = `// The line numbers of this file matter.
export function openChest(name) {
  const label = name.toUpperCase();

  throw new Error("the lid is stuck: " + label);
}
`;

/** Keeps what the package is given, and answers like it. */
const FAKE = `
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
module.exports = {
  Project: class { constructor(options) { this.options = options; } },
  async upload({ project, version }) {
    const game = fs.readFileSync(path.join(project.options.projectPath, "subpackages/runtime/game.js"));
    const runtimeSha256 = crypto.createHash("sha256").update(game).digest("hex");
    fs.writeFileSync("uploaded.json", JSON.stringify({ ...project.options, version, runtimeSha256 }));
    return { subPackageInfo: [{ name: "__APP__", size: 1234 }] };
  },
};`;

async function newProject(name: string) {
  const root = join(temp, name);
  const files = {
    "takten.json": JSON.stringify({ name, targets: { wechat: { appid: "wx-test" } } }),
    "src/main.ts": MAIN,
    "src/chest.ts": CHEST,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
    "scenes/main.scene": `{"entities":{}}`,
    "assets/data.txt": "eggs",
    "node_modules/miniprogram-ci/package.json": `{ "name": "miniprogram-ci", "main": "i.js" }`,
    "node_modules/miniprogram-ci/i.js": FAKE,
  };
  for (const [path, content] of Object.entries(files)) await Bun.write(join(root, path), content);
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const { host, build } = await Effect.runPromise(
    Effect.gen(function* () {
      const created = yield* createHostEffect();
      yield* created.host.loadAll(
        [...buildTools, ...releaseCommands].map((plugin) => ({ plugin })),
      );
      const buildService = yield* created.service(BuildServiceKey);
      return { host: created, build: buildService };
    }).pipe(Scope.provide(scope), Effect.provide(releaseLayer)),
  );
  const engine = async (command: string, ...args: string[]): Promise<number> => {
    const found = await Effect.runPromise(host.cli.find(command));
    if (Option.isNone(found)) throw new Error(`no command ${command}`);
    try {
      await runRelease(
        Command.runWith(found.value as Command.Command<string, unknown, unknown, unknown, never>, {
          version: "0.1.0",
          renderErrors: false,
        })(args),
      );
      return 0;
    } catch (error) {
      if (error instanceof CliExitError) return error.code;
      throw error;
    }
  };
  const engineWithConfig = async (
    config: Record<string, string>,
    command: string,
    ...args: string[]
  ): Promise<number> => {
    const found = await Effect.runPromise(host.cli.find(command));
    if (Option.isNone(found)) throw new Error(`no command ${command}`);
    try {
      await Effect.runPromise(
        Command.runWith(found.value as Command.Command<string, unknown, unknown, unknown, never>, {
          version: "0.1.0",
          renderErrors: false,
        })(args).pipe(
          Effect.provide(releaseLayer),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
        ),
      );
      return 0;
    } catch (error) {
      if (error instanceof CliExitError) return error.code;
      throw error;
    }
  };
  const releases = join(root, "releases");
  const archives = async () =>
    existsSync(releases) ? (await readdir(releases)).map((dir) => join(releases, dir)) : [];
  return { root, host, build, engine, engineWithConfig, archives };
}

/** Where a browser or phone would report the error: the line and column of `new Error` in the script. */
function positionOf(code: string, text: string): string {
  const message = code.indexOf(text);
  const at = Math.max(code.lastIndexOf("Error(", message), 0);
  const before = code.slice(0, at).split("\n");
  return `${before.length}:${(before.at(-1) as string).length + 1}`;
}

test.each(["wechat", "web"] as const)(
  "%s: the position of an error in the minified script leads to its source line",
  async (target) => {
    const { root, engine, archives } = await newProject(`symbols-${target}`);
    expect(await engine("release", root, "--target", target)).toBe(0);
    const out = join(root, "dist", target);
    const scripts = [...new Bun.Glob("**/*.js").scanSync(out)];
    const codes = await Promise.all(
      scripts.map(async (path) => ({ path, code: await Bun.file(join(out, path)).text() })),
    );
    const script = codes.find(({ code }) => code.includes("the lid is stuck"));
    if (!script) throw new Error("the error is in no script");
    const host = target === "web" ? "https://example.invalid/game/" : "https://usr/";
    const stack = `Error: the lid is stuck: CHEST
    at a (${host}${script.path}:${positionOf(script.code, "the lid is stuck")})
    at b (WAGame.js:1:200)
`;
    const file = join(root, "stack.txt");
    await Bun.write(file, stack);
    const [archive = ""] = await archives();
    const written = spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await engine("symbolicate", archive, file);
    const text = written.mock.calls.map(([chunk]) => chunk).join("");
    written.mockRestore();
    expect(code).toBe(0);
    expect(text).toMatch(/src\/chest\.ts:5:\d+/);
    expect(text).toContain("WAGame.js:1:200");
  },
);

test("the uploaded folder has no source map, and the archive describes every file of it", async () => {
  const { root, engine, archives } = await newProject("manifest");
  await engine("release", root, "--target", "web");
  const out = join(root, "dist/web");
  for (const path of new Bun.Glob("**/*").scanSync(out)) {
    expect(path).not.toEndWith(".map");
    expect(await Bun.file(join(out, path)).text()).not.toContain("sourceMappingURL");
  }
  const [archive = ""] = await archives();
  const manifest = await runRelease(readManifest(archive));
  for (const { path, sha256, bytes } of manifest.files) {
    const content = await Bun.file(join(out, path)).bytes();
    expect(content.length).toBe(bytes);
    expect(new Bun.CryptoHasher("sha256").update(content).digest("hex")).toBe(sha256);
  }
  expect(manifest.files.map((file) => file.path).sort()).toEqual(
    [...new Bun.Glob("**/*").scanSync(out)].sort(),
  );
  expect(manifest.commit).toBeNull();

  // The same sources are the same release.
  await engine("release", root, "--target", "web");
  expect(await archives()).toEqual([archive]);
});

test("the commit is in the archive, and whether there were other changes", async () => {
  const { root, engine, archives } = await newProject("commit");
  const git = async (...args: string[]) => {
    const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(0);
    return (await new Response(child.stdout).text()).trim();
  };
  await Bun.write(join(root, ".gitignore"), "dist\nreleases\n.takten\nnode_modules\n");
  await git("init", "-q");
  await git("add", ".");
  await git("commit", "-q", "-m", "first", "--no-gpg-sign");
  const id = await git("rev-parse", "HEAD");
  await engine("release", root, "--target", "web");
  const [archive = ""] = await archives();
  expect((await runRelease(readManifest(archive))).commit).toEqual({ id, dirty: false });

  // Without more builds: they read the engine's sources, and fail when somebody saves one at that moment.
  await Bun.write(join(root, "assets/data.txt"), "more eggs");
  expect(await runRelease(currentCommit(root))).toEqual({ id, dirty: true });
  await git("checkout", "-q", "assets/data.txt");
  expect(await runRelease(currentCommit(root))).toEqual({ id, dirty: false });
  // A new file counts too, also for people who hide them in `git status`.
  await git("config", "status.showUntrackedFiles", "no");
  await Bun.write(join(root, "assets/new.txt"), "eggs");
  expect(await runRelease(currentCommit(root))).toEqual({ id, dirty: true });
});

test("upload sends exactly the archived build, and keeps the receipt", async () => {
  const { root, engine, archives } = await newProject("upload");
  const key = join(root, "key.pem");
  await Bun.write(key, "an invented key\n");
  const previousKey = process.env.WECHAT_UPLOAD_KEY_FILE;
  process.env.WECHAT_UPLOAD_KEY_FILE = key;
  try {
    const upload = () => engine("upload", root, "--target", "wechat", "--version", "1.2.3");
    await expect(upload()).rejects.toThrow(/there is no build/);
    await engine("release", root, "--target", "wechat");
    expect(await Bun.file(join(root, "uploaded.json")).exists()).toBe(false);

    const game = Bun.file(join(root, "dist/wechat/game.js"));
    const code = await game.text();
    await Bun.write(game, `${code}//`);
    await expect(upload()).rejects.toThrow(/is in none of the 1 wechat archives/);
    expect(await Bun.file(join(root, "uploaded.json")).exists()).toBe(false);

    await Bun.write(game, code);
    expect(await upload()).toBe(0);
    const [archive = ""] = await archives();
    const manifest = await runRelease(readManifest(archive));
    const uploaded = (await Bun.file(join(root, "uploaded.json")).json()) as {
      appid: string;
      projectPath: string;
      version: string;
      runtimeSha256: string;
    };
    expect(uploaded).toMatchObject({
      appid: "wx-test",
      version: "1.2.3",
      runtimeSha256:
        manifest.files.find(({ path }) => path === "subpackages/runtime/game.js")?.sha256 ?? "",
    });
    expect(uploaded.projectPath).not.toBe(join(root, "dist/wechat"));
    expect(existsSync(uploaded.projectPath)).toBe(false);
    const [receipt = ""] = await readdir(join(archive, "uploads"));
    const text = await Bun.file(join(archive, "uploads", receipt)).text();
    expect(JSON.parse(text)).toMatchObject({ version: "1.2.3", packages: { __APP__: 1234 } });
    expect(text).not.toContain("invented key");
  } finally {
    if (previousKey === undefined) delete process.env.WECHAT_UPLOAD_KEY_FILE;
    else process.env.WECHAT_UPLOAD_KEY_FILE = previousKey;
  }
});

/** With a key, so that only the stand-in for the host's package decides. */
async function withKey(root: string, run: () => Promise<void>) {
  const key = join(root, "key.pem");
  await Bun.write(key, "an invented key\n");
  const previousKey = process.env.WECHAT_UPLOAD_KEY_FILE;
  process.env.WECHAT_UPLOAD_KEY_FILE = key;
  try {
    await run();
  } finally {
    if (previousKey === undefined) delete process.env.WECHAT_UPLOAD_KEY_FILE;
    else process.env.WECHAT_UPLOAD_KEY_FILE = previousKey;
  }
}

test("wechat upload compares project.config.json against the archived copy with an allowlist", async () => {
  const { root, engine, archives } = await newProject("settings");
  await withKey(root, async () => {
    await engine("release", root, "--target", "wechat");
    const [archive = ""] = await archives();
    const manifest = await runRelease(readManifest(archive));
    const archivedConfig = await Bun.file(join(archive, "project.config.json")).bytes();
    expect(new Bun.CryptoHasher("sha256").update(archivedConfig).digest("hex")).toBe(
      manifest.files.find(({ path }) => path === "project.config.json")?.sha256 ?? "",
    );

    const file = Bun.file(join(root, "dist/wechat/project.config.json"));
    const built = await file.json();
    const upload = async (changes: object, setting: object = {}) => {
      const config = { ...built, ...changes, setting: { ...built.setting, ...setting } };
      await Bun.write(file, JSON.stringify(config));
      return engine("upload", root, "--target", "wechat", "--version", "1.2.3");
    };
    await expect(upload({}, { es6: true, minified: true })).rejects.toThrow(
      /project\.config\.json.*setting\.es6, setting\.minified/,
    );
    await expect(upload({}, { useCompilerPlugins: ["typescript"] })).rejects.toThrow(
      /project\.config\.json.*setting\.useCompilerPlugins/,
    );
    await expect(upload({}, { useCompilerPlugins: false })).rejects.toThrow(
      /project\.config\.json.*setting\.useCompilerPlugins/,
    );
    // Nobody knows what the host does without it.
    await expect(upload({}, { enhance: undefined })).rejects.toThrow(
      /project\.config\.json.*setting\.enhance/,
    );
    const ignore = [{ type: "suffix", value: ".webp" }];
    await expect(upload({ packOptions: { ignore } })).rejects.toThrow(
      /project\.config\.json.*packOptions/,
    );
    await expect(upload({ packOptions: { ignore: [] } })).rejects.toThrow(
      /project\.config\.json.*packOptions/,
    );
    for (const name of ["swc", "condition", "compileWorklet"]) {
      await expect(upload({}, { [name]: true })).rejects.toThrow(`setting.${name}`);
    }
    await expect(upload({}, { swc: false })).rejects.toThrow(/setting\.swc/);
    await expect(upload({}, { disableSWC: false })).rejects.toThrow(/setting\.disableSWC/);
    await expect(upload({}, { disableSWC: true })).rejects.toThrow(/setting\.disableSWC/);
    // The host would take the code from another folder than the one that was compared.
    await expect(upload({ miniprogramRoot: "other/" })).rejects.toThrow(/miniprogramRoot/);
    await expect(upload({ miniprogramRoot: "./" })).rejects.toThrow(/miniprogramRoot/);
    await expect(upload({ cloudfunctionRoot: "subpackages/cave" })).rejects.toThrow(
      /project\.config\.json.*cloudfunctionRoot/,
    );
    await expect(upload({ compileType: "miniprogram" })).rejects.toThrow(/compileType/);
    await expect(upload({}, { urlCheck: "false" })).rejects.toThrow(/setting\.urlCheck/);
    await expect(upload({ libVersion: "not-a-version" })).rejects.toThrow(/libVersion/);
    expect(await Bun.file(join(root, "uploaded.json")).exists()).toBe(false);

    const devtoolsTop = {
      projectname: "Renamed in WeChat DevTools",
      description: "Edited in DevTools",
      libVersion: "3.7.8",
      editorSetting: { tabIndent: "insertSpaces", tabSize: 2 },
      simulatorType: "wechat",
      simulatorPluginLibVersion: {},
      condition: { game: { current: -1, list: [] } },
      watchOptions: { ignore: ["logs/**"] },
      staticServerOptions: { servePath: "static" },
      debugOptions: { hideInDevtools: [] },
    };
    const devtoolsSetting = {
      urlCheck: false,
      compileHotReLoad: true,
      autoAudits: false,
      checkInvalidKey: true,
      showES6CompileOption: false,
      showShadowRootInWxmlPanel: true,
      useIsolateContext: true,
      useMultiFrameRuntime: true,
      useApiHook: true,
      useApiHostProcess: true,
      useLanDebug: false,
      useStaticServer: false,
      preloadBackgroundData: false,
      lazyloadPlaceholderEnable: true,
      coverView: true,
    };
    expect(await upload(devtoolsTop, devtoolsSetting)).toBe(0);
    expect(await runRelease(changedFiles(manifest, join(root, "dist/wechat")))).toEqual([
      "project.config.json has changed",
    ]);
  });
});

test("douyin upload rejects cloudfunctionRoot and unlisted project.config.json changes, and allows DevTools-only fields", async () => {
  const { root, engine, archives } = await newProject("douyin-cloudfunction");
  const douyinFake = `
const fs = require("fs");
module.exports = {
  async upload(options) {
    fs.writeFileSync("uploaded-douyin.json", JSON.stringify(options));
    return {
      shortUrl: "https://example.invalid/douyin-qr",
      passJson: { packageSize: { __APP__: 900, "subpackages/cave/": 120 } },
    };
  },
};`;
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name: "douyin-cloudfunction",
      subpackages: { cave: { assets: ["cave/**"] } },
      targets: { douyin: { appid: "tt-test" } },
    }),
  );
  await Bun.write(join(root, "assets/cave/map.txt"), "stalactite");
  await Bun.write(
    join(root, "node_modules/tt-minigame-ide-cli/package.json"),
    JSON.stringify({ name: "tt-minigame-ide-cli", main: "i.js" }),
  );
  await Bun.write(join(root, "node_modules/tt-minigame-ide-cli/i.js"), douyinFake);

  expect(await engine("release", root, "--target", "douyin")).toBe(0);
  expect(existsSync(join(root, "dist/douyin/subpackages/cave/cave/map.txt"))).toBe(true);
  const [archive = ""] = await archives();

  const file = Bun.file(join(root, "dist/douyin/project.config.json"));
  const built = await file.json();
  const upload = async (changes: object, setting: object = {}) => {
    const config = { ...built, ...changes, setting: { ...built.setting, ...setting } };
    await Bun.write(file, JSON.stringify(config));
    return engine("upload", root, "--target", "douyin", "--version", "1.2.3");
  };

  for (const folder of ["subpackages/cave", "subpackages/cave/"]) {
    await expect(upload({ cloudfunctionRoot: folder })).rejects.toThrow(
      /dist\/douyin\/project\.config\.json.*cloudfunctionRoot/,
    );
  }
  await expect(upload({ ttappid: "tt-other" })).rejects.toThrow(/project\.config\.json.*ttappid/);
  await expect(upload({ ttProjectType: "microapp" })).rejects.toThrow(
    /project\.config\.json.*ttProjectType/,
  );
  await expect(upload({ scripts: { beforeUpload: "rm -rf subpackages" } })).rejects.toThrow(
    /project\.config\.json.*scripts/,
  );
  await expect(upload({}, { nativeCompile: true })).rejects.toThrow(
    /project\.config\.json.*setting\.nativeCompile/,
  );
  await expect(upload({}, { bigPackageSizeSupport: true })).rejects.toThrow(
    /project\.config\.json.*setting\.bigPackageSizeSupport/,
  );
  // WeChat-only editorSetting is not on Douyin's allowlist.
  await expect(upload({ editorSetting: { tabSize: 2 } })).rejects.toThrow(
    /project\.config\.json.*editorSetting/,
  );
  expect(existsSync(join(root, "uploaded-douyin.json"))).toBe(false);
  expect(existsSync(join(archive, "uploads"))).toBe(false);

  expect(
    await upload(
      {
        projectname: "Renamed in ByteDance DevTools",
        description: "Edited in ByteDance DevTools",
        condition: { game: { current: -1, list: [] } },
      },
      {
        urlCheck: false,
        autoCompile: true,
        compileHotReLoad: false,
        mockLogin: true,
        autoPush: false,
        IDEPreviewHotRestartCache: true,
        IDEPreviewXScreen: false,
        IDEPreviewOpenVConsole: true,
        webDetect: false,
        previewPreload: true,
      },
    ),
  ).toBe(0);
  expect(existsSync(join(root, "uploaded-douyin.json"))).toBe(true);
  expect((await readdir(join(archive, "uploads"))).length).toBe(1);
});

test("rerunning takten release does not reuse an older-layout archive without project.config.json", async () => {
  const { root, engine, archives } = await newProject("archive-layout-upgrade");
  await withKey(root, async () => {
    expect(await engine("release", root, "--target", "wechat")).toBe(0);
    const [initial = ""] = await archives();
    const current = await runRelease(readManifest(initial));
    const v1Manifest = { ...current, formatVersion: 1 };
    const v1Json = `${JSON.stringify(v1Manifest, null, 2)}\n`;
    const v1Hash = new Bun.CryptoHasher("sha256")
      .update(new TextEncoder().encode(v1Json))
      .digest("hex")
      .slice(0, 8);
    const v1Dir = join(root, "releases", `wechat-${current.buildId}-${v1Hash}`);
    const notices = await Bun.file(join(initial, "licenses.txt")).bytes();
    const mapEntries = await Promise.all(
      Object.values(current.maps).map(
        async (rel) => [rel, await Bun.file(join(initial, rel)).bytes()] as const,
      ),
    );
    await rm(join(root, "releases"), { recursive: true, force: true });
    for (const [rel, bytes] of mapEntries) await Bun.write(join(v1Dir, rel), bytes);
    await Bun.write(join(v1Dir, "licenses.txt"), notices);
    await Bun.write(join(v1Dir, "manifest.json"), v1Json);

    const upload = () => engine("upload", root, "--target", "wechat", "--version", "1.2.3");
    await expect(runRelease(readManifest(v1Dir))).rejects.toThrow(/manifest\.json is invalid/);
    await expect(upload()).rejects.toThrow(/run takten release --target wechat/);

    // Rerunning release without deleting releases/ creates a complete current-layout archive.
    expect(await engine("release", root, "--target", "wechat")).toBe(0);
    const allArchives = await archives();
    expect(allArchives).toHaveLength(2);
    expect(allArchives).toContain(v1Dir);

    expect(await upload()).toBe(0);
    const v2Dir = allArchives.find((dir) => dir !== v1Dir)!;
    expect(existsSync(join(v1Dir, "uploads"))).toBe(false);
    expect(existsSync(join(v2Dir, "project.config.json"))).toBe(true);
    expect((await readdir(join(v2Dir, "uploads"))).length).toBe(1);
  });
});

test("a build plugin that writes project.config.json archives those exact staged bytes so upload succeeds", async () => {
  const { root, host, engine, archives } = await newProject("plugin-host-config");
  await Effect.runPromise(
    host.host.load({
      plugin: definePlugin({
        name: "custom-host-config",
        requires: [BuildServiceKey],
        layer: () =>
          Layer.effectDiscard(
            Effect.gen(function* () {
              const buildService = yield* BuildServiceKey;
              yield* buildService.file(
                "project.config.json",
                {
                  async content({ project }) {
                    return `${JSON.stringify(
                      {
                        description: "Written by plugin",
                        appid: "wx-test",
                        projectname: `${project.config.name}-custom`,
                        compileType: "game",
                        setting: { es6: false, minified: false, enhance: false },
                      },
                      null,
                      2,
                    )}\n`;
                  },
                },
                "custom-host-config",
              );
            }),
          ),
      }),
    }),
  );

  await withKey(root, async () => {
    expect(await engine("release", root, "--target", "wechat")).toBe(0);
    const [archive = ""] = await archives();
    const manifest = await runRelease(readManifest(archive));
    const archivedBytes = await Bun.file(join(archive, "project.config.json")).bytes();
    expect(new TextDecoder().decode(archivedBytes)).toContain("plugin-host-config-custom");
    expect(new Bun.CryptoHasher("sha256").update(archivedBytes).digest("hex")).toBe(
      manifest.files.find(({ path }) => path === "project.config.json")?.sha256 ?? "",
    );
    expect(await engine("upload", root, "--target", "wechat", "--version", "1.2.3")).toBe(0);
  });
});

test("a QR code of an earlier preview does not count as the new one", async () => {
  const { root, engine } = await newProject("qrcode");
  await Bun.write(
    join(root, "node_modules/miniprogram-ci/i.js"),
    `${FAKE}\nmodule.exports.preview = async () => ({ subPackageInfo: [] });`,
  );
  await withKey(root, async () => {
    await engine("release", root, "--target", "wechat");
    await Bun.write(join(root, "dist/preview-wechat.jpg"), "old");
    await expect(engine("preview", root, "--target", "wechat")).rejects.toThrow(/wrote no QR code/);
    expect(await Bun.file(join(root, "dist/preview-wechat.jpg")).text()).toBe("old");
    await Bun.write(
      join(root, "node_modules/miniprogram-ci/i.js"),
      `${FAKE}\nmodule.exports.preview = async (o) => {
  require("fs").writeFileSync(o.qrcodeOutputDest, "new");
  return { subPackageInfo: [] };
};`,
    );
    expect(await engine("preview", root, "--target", "wechat")).toBe(0);
    expect(await Bun.file(join(root, "dist/preview-wechat.jpg")).text()).toBe("new");
    const left = (await readdir(join(root, "dist"))).filter((name) => !name.endsWith(".lock"));
    expect(left.sort()).toEqual(["preview-wechat.jpg", "wechat"]);
  });
});

test("an upload without any archive says how to make one", async () => {
  const { root, engine } = await newProject("no-archive");
  await engine("release", root, "--target", "wechat");
  await rm(join(root, "releases"), { recursive: true });
  await expect(engine("upload", root, "--target", "wechat", "--version", "1.2.3")).rejects.toThrow(
    /run takten release --target wechat/,
  );
});

test("archiving build A's report after build B replaced the output keeps A's staged inputs and never satisfies upload for B", async () => {
  const remoteBase = "https://cdn.example.invalid/game/";
  const serverFiles = new Map<string, Uint8Array>();
  const originalFetch = globalThis.fetch;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(remoteBase)) {
      const bytes = serverFiles.get(url.slice(remoteBase.length));
      return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
    }
    return originalFetch(input, init);
  }) as typeof fetch);

  try {
    const { root, host, build, engine } = await newProject("archive-ab");
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({
        name: "archive-ab",
        remoteUrl: remoteBase,
        subpackages: { cave: { assets: ["cave/**"], remote: true } },
        targets: { wechat: { appid: "wx-test" } },
        licenses: { assets: [{ include: ["**"], file: "licenses/ART.txt" }] },
      }),
    );
    await Bun.write(join(root, "licenses/ART.txt"), "Art Licence");
    await Bun.write(join(root, "assets/cave/map.txt"), "cave-v1");

    await withKey(root, async () => {
      await Effect.runPromise(host.project.open(root));
      const reportA = await Effect.runPromise(build.run("wechat", undefined, { release: true }));
      for (const file of reportA.remote) serverFiles.set(file.name, file.content);

      await Bun.write(join(root, "assets/cave/map.txt"), "cave-v2");
      await Bun.write(join(root, "assets/cave/extra.txt"), "only-in-b");
      const reportB = await Effect.runPromise(build.run("wechat", undefined, { release: true }));
      expect(reportB.buildId).not.toBe(reportA.buildId);

      const { dir: archiveA, manifest: manifestA } = await runRelease(archiveBuild(reportA));
      expect(manifestA.buildId).toBe(reportA.buildId);
      expect(await runRelease(changedFiles(manifestA, reportB.outDir))).toContain(
        "subpackages/runtime/game.js has changed",
      );

      const archivedNotice = await Bun.file(join(archiveA, "licenses.txt")).bytes();
      expect(new TextDecoder().decode(archivedNotice)).not.toContain("cave/extra.txt");
      expect(new Bun.CryptoHasher("sha256").update(archivedNotice).digest("hex")).toBe(
        manifestA.files.find(({ path }) => path === "licenses.txt")?.sha256 ?? "",
      );

      const upload = () => engine("upload", root, "--target", "wechat", "--version", "1.2.3");
      await expect(upload()).rejects.toThrow(/is in none of the 1 wechat archives/);
      expect(await Bun.file(join(root, "uploaded.json")).exists()).toBe(false);

      const { dir: archiveB } = await runRelease(archiveBuild(reportB));
      const missingFromB = reportB.remote.find(({ name }) => !serverFiles.has(name));
      expect(missingFromB).toBeDefined();
      await expect(upload()).rejects.toThrow(missingFromB!.name);
      expect(await Bun.file(join(root, "uploaded.json")).exists()).toBe(false);

      for (const file of reportB.remote) serverFiles.set(file.name, file.content);
      expect(await upload()).toBe(0);
      expect(existsSync(join(archiveA, "uploads"))).toBe(false);
      expect((await readdir(join(archiveB, "uploads"))).length).toBe(1);
    });
  } finally {
    fetchSpy.mockRestore();
  }
});

test("upload sends the validated archive's bytes even when a newer build replaces dist/<target> during the remote-file check", async () => {
  const remoteBase = "https://cdn.example.invalid/swap/";
  const serverFiles = new Map<string, Uint8Array>();
  const originalFetch = globalThis.fetch;
  let onRemoteCheck: (() => Promise<void>) | undefined;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(remoteBase)) {
      const hook = onRemoteCheck;
      onRemoteCheck = undefined;
      if (hook) await hook();
      const bytes = serverFiles.get(url.slice(remoteBase.length));
      return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 });
    }
    return originalFetch(input, init);
  }) as typeof fetch);

  try {
    const { root, build, engine, archives } = await newProject("upload-swap");
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({
        name: "upload-swap",
        remoteUrl: remoteBase,
        subpackages: { cave: { assets: ["cave/**"], remote: true } },
        targets: { wechat: { appid: "wx-test" } },
      }),
    );
    await Bun.write(join(root, "assets/cave/map.txt"), "cave-build-a");

    await withKey(root, async () => {
      expect(await engine("release", root, "--target", "wechat")).toBe(0);
      const [archiveA = ""] = await archives();
      const manifestA = await runRelease(readManifest(archiveA));
      for (const { name } of manifestA.remote?.files ?? []) {
        serverFiles.set(name, await Bun.file(join(root, "dist/wechat-remote", name)).bytes());
      }
      const expectedRuntimeSha256 =
        manifestA.files.find(({ path }) => path === "subpackages/runtime/game.js")?.sha256 ?? "";
      expect(expectedRuntimeSha256).toHaveLength(64);

      let buildBRuntimeSha256 = "";
      onRemoteCheck = async () => {
        await Bun.write(join(root, "assets/cave/map.txt"), "cave-build-b");
        const reportB = await Effect.runPromise(build.run("wechat", undefined, { release: true }));
        buildBRuntimeSha256 =
          reportB.files.find(({ path }) => path === "subpackages/runtime/game.js")?.sha256 ?? "";
      };

      expect(await engine("upload", root, "--target", "wechat", "--version", "1.2.3")).toBe(0);
      expect(buildBRuntimeSha256).toHaveLength(64);
      expect(buildBRuntimeSha256).not.toBe(expectedRuntimeSha256);

      const uploaded = (await Bun.file(join(root, "uploaded.json")).json()) as {
        projectPath: string;
        runtimeSha256: string;
      };
      expect(uploaded.runtimeSha256).toBe(expectedRuntimeSha256);
      expect(uploaded.projectPath).not.toBe(join(root, "dist/wechat"));
      expect(existsSync(uploaded.projectPath)).toBe(false);

      await symlink(join(root, "assets/data.txt"), join(root, "dist/wechat/link.txt"));
      await expect(
        engine("upload", root, "--target", "wechat", "--version", "1.2.4"),
      ).rejects.toThrow(/refusing symbolic link/);
    });
  } finally {
    fetchSpy.mockRestore();
  }
});

test("upload receipts round-trip DateTime ISO timestamps with strict Schema validation", async () => {
  const archive = join(temp, "receipt-datetime");
  const { file, parsed } = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 11, 5, 10, 20, 30, 456));
      const at = yield* DateTime.now;
      const written = yield* writeUploadReceipt(archive, {
        at,
        version: "1.2.3",
        description: "release note",
        appid: "wx-test",
        robot: 3,
        packages: { __APP__: 1234 },
        url: "https://example.invalid/preview",
      });
      const loaded = yield* readUploadReceipt(written);
      return { file: written, parsed: loaded };
    }).pipe(Effect.provide(Layer.merge(releaseLayer, TestClock.layer()))),
  );

  expect(file).toEndWith("1.2.3-2026-12-05T10-20-30-456Z.json");
  expect(DateTime.formatIso(parsed.at)).toBe("2026-12-05T10:20:30.456Z");
  expect(parsed).toMatchObject({
    version: "1.2.3",
    description: "release note",
    appid: "wx-test",
    robot: 3,
    packages: { __APP__: 1234 },
    url: "https://example.invalid/preview",
  });

  // Excess property & invalid ISO timestamp are both rejected.
  const badExtra = join(archive, "uploads/bad-extra.json");
  await Bun.write(
    badExtra,
    JSON.stringify({
      at: "2026-12-05T10:20:30.456Z",
      version: "1.2.3",
      description: "",
      appid: "wx-test",
      robot: 1,
      packages: {},
      unexpected: true,
    }),
  );
  await expect(runRelease(readUploadReceipt(badExtra))).rejects.toThrow(/is invalid/);

  const badDate = join(archive, "uploads/bad-date.json");
  await Bun.write(
    badDate,
    JSON.stringify({
      at: "not-a-timestamp",
      version: "1.2.3",
      description: "",
      appid: "wx-test",
      robot: 1,
      packages: {},
    }),
  );
  await expect(runRelease(readUploadReceipt(badDate))).rejects.toThrow(/is invalid/);

  // Receipt file is written atomically with 0o600 permissions and leaves no leftover temp files.
  if (process.platform !== "win32") {
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  }
  expect((await readdir(join(archive, "uploads"))).some((name) => name.endsWith(".tmp"))).toBe(
    false,
  );

  // Invalid receipt fails as typed ReleaseError BEFORE touching disk.
  const untouchedArchive = join(temp, "receipt-invalid-precheck");
  await expect(
    runRelease(
      writeUploadReceipt(untouchedArchive, {
        at: DateTime.makeUnsafe("2026-12-05T10:20:30.456Z"),
        version: "1.2.3",
        description: "",
        appid: "wx-test",
        robot: 99,
        packages: { __APP__: -1 },
      }),
    ),
  ).rejects.toThrow(/upload receipt is invalid/);
  expect(existsSync(untouchedArchive)).toBe(false);

  // Refuses an `uploads/` symlink pointing outside the archive directory.
  const escapedArchive = join(temp, "receipt-escaped-archive");
  const outsideDir = join(temp, "receipt-outside-target");
  await mkdir(escapedArchive, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await symlink(outsideDir, join(escapedArchive, "uploads"));
  await expect(
    runRelease(
      writeUploadReceipt(escapedArchive, {
        at: DateTime.makeUnsafe("2026-12-05T10:20:30.456Z"),
        version: "1.2.3",
        description: "",
        appid: "wx-test",
        robot: 1,
        packages: { __APP__: 100 },
      }),
    ),
  ).rejects.toThrow(/refusing symbolic link/);
  expect(await readdir(outsideDir)).toEqual([]);

  // Concurrent first-time `writeUploadReceipt` calls race cleanly to create `uploads/` without EEXIST failure.
  const concurrentArchive = join(temp, "receipt-concurrent-uploads");
  await mkdir(concurrentArchive, { recursive: true });
  const [firstFile, secondFile] = await runRelease(
    Effect.all(
      [
        writeUploadReceipt(concurrentArchive, {
          at: DateTime.makeUnsafe("2026-12-05T10:20:30.001Z"),
          version: "1.2.3",
          description: "first",
          appid: "wx-test",
          robot: 1,
          packages: { __APP__: 100 },
        }),
        writeUploadReceipt(concurrentArchive, {
          at: DateTime.makeUnsafe("2026-12-05T10:20:30.002Z"),
          version: "1.2.4",
          description: "second",
          appid: "wx-test",
          robot: 2,
          packages: { __APP__: 200 },
        }),
      ],
      { concurrency: "unbounded" },
    ),
  );
  expect((await runRelease(readUploadReceipt(firstFile))).version).toBe("1.2.3");
  expect((await runRelease(readUploadReceipt(secondFile))).version).toBe("1.2.4");
});

test("archiveBuild rejects ..-prefixed directories inside outDir and symlinked archives, and snapshotBuild is interruptible and cleans up on SIGTERM", async () => {
  const { root, host, build } = await newProject("realpath-and-sigterm");
  await Effect.runPromise(host.project.open(root));
  const report = await Effect.runPromise(build.run("wechat", undefined, { release: true }));

  // A legitimate `..staging` directory inside `outDir` must still be recognized as inside `outDir` and rejected.
  const dotDotInside = join(report.outDir, "..staging");
  await mkdir(dotDotInside, { recursive: true });
  await expect(runRelease(archiveBuild(report, dotDotInside))).rejects.toThrow(/cannot be in/);
  await rm(dotDotInside, { recursive: true, force: true });

  // A legitimate `..releases` sibling OUTSIDE `outDir` must be accepted cleanly.
  const dotDotSibling = join(root, "..releases");
  const { dir: siblingArchive } = await runRelease(archiveBuild(report, dotDotSibling));
  expect(existsSync(join(siblingArchive, "manifest.json"))).toBe(true);
  await rm(dotDotSibling, { recursive: true, force: true });

  // Symlink outside outDir that points inside outDir must be rejected via realpath check.
  const sneakyLink = join(root, "sneaky-releases");
  await symlink(report.outDir, sneakyLink);
  await expect(runRelease(archiveBuild(report, sneakyLink))).rejects.toThrow(
    /cannot be in|refusing symbolic link/,
  );

  // Interrupting `snapshotBuild` mid-copy responds immediately and removes the temporary snapshot directory.
  let createdTempDir = "";
  const interruptExit = await Effect.runPromise(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const enteredCopy = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const wrappedFs = FileSystem.makeNoop({
        ...realFs,
        makeTempDirectory: (options) =>
          realFs.makeTempDirectory(options).pipe(
            Effect.tap((dir) =>
              Effect.sync(() => {
                createdTempDir = dir;
              }),
            ),
          ),
        readDirectory: (path, options) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(enteredCopy, undefined);
            yield* Deferred.await(gate);
            return yield* realFs.readDirectory(path, options);
          }),
      });
      const fiber = yield* Effect.forkChild(
        Effect.scoped(snapshotBuild(report.outDir, "wechat")).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        ),
      );
      yield* Deferred.await(enteredCopy);
      expect(existsSync(createdTempDir)).toBe(true);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(releaseLayer)),
  );
  expect(Exit.isFailure(interruptExit)).toBe(true);
  expect(createdTempDir.length).toBeGreaterThan(0);
  expect(existsSync(createdTempDir)).toBe(false);

  // Spawn a subprocess holding a scoped `snapshotBuild`; POSIX ends it with SIGTERM, Windows closes stdin.
  const childTemp = join(temp, "realpath-and-sigterm-child-tmp");
  await mkdir(childTemp, { recursive: true });
  const childEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !["TMPDIR", "TEMP", "TMP"].includes(key.toUpperCase()),
      ),
    ),
    TMPDIR: childTemp,
    TEMP: childTemp,
    TMP: childTemp,
  };
  const script = `
    import { Effect } from "effect";
    import { releaseLayer, snapshotBuild } from ${JSON.stringify(join(import.meta.dir, "../src/index.ts"))};
    const stdinClosed = new Promise((resolve) => process.stdin.once("end", resolve));
    process.stdin.resume();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* snapshotBuild(${JSON.stringify(report.outDir)}, "wechat");
          console.log(dir);
          yield* Effect.raceFirst(Effect.never, Effect.promise(() => stdinClosed));
        }),
      ).pipe(Effect.provide(releaseLayer)),
    );
  `;
  let child: Bun.Subprocess | undefined;
  try {
    const spawned = Bun.spawn([process.execPath, "-e", script], {
      env: childEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    child = spawned;
    const reader = spawned.stdout.getReader();
    const decoder = new TextDecoder();
    let line = "";
    while (!line.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      line += decoder.decode(chunk.value, { stream: true });
    }
    reader.releaseLock();
    const snapshotPath = line.trim();
    if (snapshotPath.length === 0) {
      const [stderr, code] = await Promise.all([
        new Response(spawned.stderr).text(),
        spawned.exited,
      ]);
      throw new Error(`snapshot subprocess exited with ${code}: ${stderr}`);
    }
    expect(spawned.exitCode).toBeNull();
    expect(existsSync(snapshotPath)).toBe(true);
    expect(existsSync(join(snapshotPath, "game.js"))).toBe(true);
    const snapshotRelative = relative(childTemp, snapshotPath);
    expect(snapshotRelative.length).toBeGreaterThan(0);
    expect(isAbsolute(snapshotRelative)).toBe(false);
    expect(snapshotRelative === ".." || snapshotRelative.startsWith(`..${sep}`)).toBe(false);

    // POSIX SIGTERM runs atExit; Windows closes stdin so the scoped Effect ends normally.
    if (process.platform === "win32") {
      await spawned.stdin.end();
      expect(await spawned.exited).toBe(0);
      expect(existsSync(snapshotPath)).toBe(false);
    } else {
      spawned.kill("SIGTERM");
      expect(await spawned.exited).toBe(143);
      expect(existsSync(snapshotPath)).toBe(false);
    }
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    await rm(childTemp, { recursive: true, force: true });
  }
});

test("release, upload, and upload-remote consistently apply --appid and --remote-url overrides end-to-end", async () => {
  const { root, engine, engineWithConfig } = await newProject("cli-overrides-release");
  await Bun.write(join(root, "assets/extra.bin"), "remote-payload");
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name: "cli-overrides-release",
      subpackages: { extra: { assets: ["extra.bin"], remote: true } },
    }),
  );

  // Local mock HTTP server acting as both S3 path-style endpoint and public CDN.
  const stored = new Map<string, { body: Uint8Array; headers: Record<string, string> }>();
  await using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/s3/assets-bucket/")) {
        const key = url.pathname.slice("/s3/assets-bucket/".length);
        if (req.method === "HEAD") {
          const hit = stored.get(key);
          if (!hit) return new Response(null, { status: 404 });
          const etag = new Bun.CryptoHasher("md5").update(hit.body).digest("hex");
          return new Response(null, {
            status: 200,
            headers: { "content-length": String(hit.body.byteLength), etag: `"${etag}"` },
          });
        }
        if (req.method === "PUT") {
          const body = new Uint8Array(await req.arrayBuffer());
          stored.set(key, {
            body,
            headers: {
              "cache-control": req.headers.get("cache-control") ?? "",
              "content-type": req.headers.get("content-type") ?? "",
            },
          });
          const etag = new Bun.CryptoHasher("md5").update(body).digest("hex");
          return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
        }
      }
      if (url.pathname.startsWith("/cdn/")) {
        const key = url.pathname.slice(1);
        const hit = stored.get(key);
        return hit
          ? new Response(new Uint8Array(hit.body), { status: 200 })
          : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    },
  });

  const remoteUrl = `${server.url.origin}/cdn/game/`;
  const archivesDir = join(root, "releases");

  // 1. `release` refuses non-HTTPS remoteUrl on mini-game targets.
  await expect(
    engine(
      "release",
      root,
      "--target",
      "wechat",
      "--appid",
      "wx-override-1",
      "--remote-url",
      remoteUrl,
    ),
  ).rejects.toThrow(/only allows https:\/\//);

  // 2. `release` with `--appid` and HTTPS `--remote-url` writes overridden appid into project.config.json and remoteUrl into manifest.
  const httpsRemoteUrl = "https://cdn.override.invalid/game/";
  expect(
    await engine(
      "release",
      root,
      "--target",
      "wechat",
      "--appid",
      "wx-override-1",
      "--remote-url",
      httpsRemoteUrl,
    ),
  ).toBe(0);
  const builtCfg = await Bun.file(join(root, "dist/wechat/project.config.json")).json();
  expect(builtCfg.appid).toBe("wx-override-1");

  const [archiveName] = await readdir(archivesDir);
  const manifest = await runRelease(readManifest(join(archivesDir, archiveName!)));
  expect(manifest.remote?.url).toBe(httpsRemoteUrl);

  // 3. `upload-remote` uploads the release's remote files to our local S3 path-style server.
  const uploadEnv = {
    S3_BUCKET: "assets-bucket",
    S3_ENDPOINT: `${server.url.origin}/s3`,
    S3_REGION: "us-east-1",
    S3_ACCESS_KEY_ID: "test-ak",
    S3_SECRET_ACCESS_KEY: "test-sk",
    S3_FORCE_PATH_STYLE: "true",
    WECHAT_UPLOAD_KEY: "dummy-wechat-key",
  };
  expect(
    await engineWithConfig(
      uploadEnv,
      "upload-remote",
      root,
      "--target",
      "wechat",
      "--provider",
      "s3",
      "--prefix",
      "cdn/game",
      "--appid",
      "wx-override-1",
      "--remote-url",
      httpsRemoteUrl,
    ),
  ).toBe(0);
  expect(stored.size).toBe(1);
  const uploadedObj = [...stored.values()][0]!;
  expect(uploadedObj.headers["cache-control"]).toBe("public, max-age=31536000, immutable");

  // 4. `upload` with a mismatched `--appid` fails `verifyBuildConfig` instead of silently uploading wrong appid.
  await expect(
    engineWithConfig(
      uploadEnv,
      "upload",
      root,
      "--target",
      "wechat",
      "--version",
      "1.0.0",
      "--appid",
      "wx-different",
      "--remote-url",
      httpsRemoteUrl,
    ),
  ).rejects.toThrow(/has the appid wx-override-1, expected wx-different/);

  // 5. `upload` with `--provider` without `--upload-remote` fails with usage error.
  await expect(
    engineWithConfig(
      uploadEnv,
      "upload",
      root,
      "--target",
      "wechat",
      "--version",
      "1.0.0",
      "--provider",
      "s3",
      "--appid",
      "wx-override-1",
      "--remote-url",
      httpsRemoteUrl,
    ),
  ).rejects.toThrow(/--provider and --prefix require --upload-remote/);

  // 6. End-to-end `takten upload --upload-remote`: builds + archives against loopback CDN, uploads remote assets, passes `missingOnServer`, invokes host upload, and writes receipt without secrets.
  stored.clear();
  const {
    root: e2eRoot,
    host: e2eHost,
    build: e2eBuild,
    engineWithConfig: e2eEngine,
  } = await newProject("upload-with-remote-e2e");
  await Bun.write(join(e2eRoot, "assets/extra.bin"), "e2e-remote-payload");
  await Bun.write(
    join(e2eRoot, "takten.json"),
    JSON.stringify({
      name: "upload-with-remote-e2e",
      subpackages: { extra: { assets: ["extra.bin"], remote: true } },
    }),
  );
  await Effect.runPromise(
    e2eHost.project.open(e2eRoot, {
      overrides: {
        appid: { wechat: "wx-e2e-upload" },
        remoteUrl,
        env: {},
      },
    }),
  );
  const e2eReport = await Effect.runPromise(e2eBuild.run("wechat"));
  await runRelease(archiveBuild(e2eReport));

  expect(
    await e2eEngine(
      uploadEnv,
      "upload",
      e2eRoot,
      "--target",
      "wechat",
      "--version",
      "1.2.3",
      "--upload-remote",
      "--provider",
      "s3",
      "--appid",
      "wx-e2e-upload",
      "--remote-url",
      remoteUrl,
    ),
  ).toBe(0);
  expect(stored.size).toBe(1);
  const uploadedMeta = await Bun.file(join(e2eRoot, "uploaded.json")).json();
  expect(uploadedMeta.appid).toBe("wx-e2e-upload");
  expect(uploadedMeta.version).toBe("1.2.3");
  const [e2eArchiveName] = await readdir(join(e2eRoot, "releases"));
  const [receiptFile] = await readdir(join(e2eRoot, "releases", e2eArchiveName!, "uploads"));
  const receiptRaw = await Bun.file(
    join(e2eRoot, "releases", e2eArchiveName!, "uploads", receiptFile!),
  ).text();
  expect(receiptRaw).not.toContain("test-ak");
  expect(receiptRaw).not.toContain("test-sk");
  expect(receiptRaw).not.toContain("dummy-wechat-key");
});
