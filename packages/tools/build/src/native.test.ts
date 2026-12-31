import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AREA, SEARCH } from "@takten/render/aa";
import { loadProject, ProblemError } from "@takten/tools-host";

import { bundleCode, compileNativeAot } from "./bundle";
import { configureGame } from "./configuredGame";
import { rendererModules } from "./renderChoice";
import {
  adHocSignMacApp,
  macosInfoPlist,
  nativeExecutableName,
  nativeHostLibraryName,
  packageNative,
  parseOtoolDylibDeps,
  sanitizeNativeName,
  sdl3LibraryName,
  type NativeBuildManifest,
} from "./native";
import { markedFile } from "./output";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createMinimalProject(
  files: Readonly<Record<string, string>>,
  config: Readonly<Record<string, unknown>> = {},
) {
  const root = await makeTempDir("takten-native-test-");
  await writeFile(
    join(root, "takten.json"),
    JSON.stringify({ name: "NativeTestApp", entry: "src/main.ts", ...config }, null, 2),
  );
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content);
  }
  return loadProject(root);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

test("native build rejects pixi.js imported transitively with importing module path and source context", async () => {
  const project = await createMinimalProject({
    "src/main.ts": `import { helper } from "./helper";\nconsole.log(helper());\n`,
    "src/helper.ts": `export { deep as helper } from "./deep";\n`,
    "src/deep.ts": `import { Application } from "pixi.js";\nexport const deep = () => typeof Application;\n`,
  });
  const outDir = await makeTempDir("takten-native-pixi-");
  const outfile = join(outDir, "game");

  let caught: unknown;
  try {
    await compileNativeAot(project, project.entry, { outfile });
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(ProblemError);
  const problemError = caught as ProblemError;
  expect(problemError.message).toContain("pixi.js");
  expect(problemError.message).toContain("src/deep.ts");
  expect(problemError.message).toContain('import { Application } from "pixi.js";');
  expect(problemError.problems[0]).toMatchObject({
    severity: "error",
    code: "native-forbidden-module",
    target: "native",
    file: "src/deep.ts",
    line: 1,
  });
  expect(existsSync(outfile)).toBe(false);
});

test("native configuration packages the requested spatial filters before opening a device", async () => {
  for (const [policy, fxaa, smaa] of [
    ['"off"', false, false],
    ['"fxaa"', true, false],
    ['"smaa"', false, true],
    ['() => "auto"', true, true],
  ] as const) {
    const project = await createMinimalProject({
      "src/main.ts": `import { createApp } from "@takten/core";
import { assetsPlugin } from "@takten/assets";
import { transformPlugin } from "@takten/transform";
import { spritePlugin } from "@takten/sprite";
import { cameraPlugin } from "@takten/camera";
import { graphics3D } from "@takten/graphics3d";
import { nativeRender } from "@takten/render-native";
import { Effect } from "effect";
export const inputs = [];
export const configure = options => Effect.sync(() => createApp(options)
  .use(assetsPlugin).use(transformPlugin).use(spritePlugin).use(cameraPlugin)
  .use(graphics3D()).use(nativeRender({ aa: ${policy} })));\n`,
    });
    const configured = await configureGame(project, "native", () => async (path) => {
      throw new Error(`unexpected asset ${path}`);
    });
    expect(configured.failure).toBeUndefined();
    const modules = rendererModules(configured);
    expect(modules).toMatchObject({ graphics3D: true, fxaa, smaa });
    const bundle = await bundleCode(
      project,
      "native",
      `export * from ${JSON.stringify(project.entry)};`,
      modules,
    );
    const code = (await Promise.all(bundle.files.map((file) => file.text()))).join("\n");
    expect(code.includes("fn endOfSpan(")).toBe(fxaa);
    expect(code.includes("2014-2015, NVIDIA CORPORATION")).toBe(fxaa);
    expect(code.includes("fn diagonalWeights(")).toBe(smaa);
    expect(code.includes(AREA)).toBe(smaa);
    expect(code.includes(SEARCH)).toBe(smaa);
  }
}, 30_000);

test("native build rejects DOM-only backends with accurate importer path", async () => {
  for (const specifier of [
    "three",
    "@takten/render-pixi",
    "@takten/platform/web",
    "@takten/audio-webaudio",
  ]) {
    const project = await createMinimalProject({
      "src/main.ts": `import "./bad";\n`,
      "src/bad.ts": `import * as mod from ${JSON.stringify(specifier)};\nconsole.log(mod);\n`,
    });
    let caught: unknown;
    try {
      await bundleCode(project, "native", `import ${JSON.stringify(project.entry)};\n`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProblemError);
    const err = caught as ProblemError;
    expect(err.message).toContain(specifier);
    expect(err.message).toContain("src/bad.ts");
    expect(err.problems[0]).toMatchObject({
      severity: "error",
      code: "native-forbidden-module",
      file: "src/bad.ts",
      line: 1,
    });
  }
});

test("compileNativeAot compiles TypeScript directly with trim and stripped function sources", async () => {
  const project = await createMinimalProject({
    "tsconfig.json": JSON.stringify({
      extends: "./.takten/tsconfig.json",
      compilerOptions: { paths: { "@local/*": ["./src/*"] } },
    }),
    "src/calc.ts":
      "export function secretMath(a: number, b: number): number { return a * 10 + b; }",
    "src/main.ts": `import { secretMath } from "@local/calc";
console.log(JSON.stringify({
  platform: import.meta.env.PLATFORM,
  val: secretMath(4, 2),
  src: secretMath.toString(),
  standalone: Bun.isStandaloneExecutable,
}));
`,
  });
  const outDir = await makeTempDir("takten-native-aot-");
  const outfile = join(outDir, nativeExecutableName("NativeTestApp"));

  const compiled = await compileNativeAot(project, project.entry, {
    outfile,
    buildId: "0123456789abcdef",
  });
  expect(compiled.warnings.filter((w) => w.severity === "error")).toEqual([]);
  expect(existsSync(outfile)).toBe(true);
  expect(existsSync(join(project.root, ".takten/tsconfig.json"))).toBe(false);

  const proc = Bun.spawnSync([outfile], { stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode).toBe(0);
  expect(JSON.parse(proc.stdout.toString().trim())).toEqual({
    platform: "native",
    val: 42,
    src: "function secretMath() { [native code] }",
    standalone: true,
  });
});

test("native AOT embeds the frozen WASM module with its readable source bytes", async () => {
  const project = await createMinimalProject({
    "tsconfig.json": JSON.stringify({ extends: "./.takten/tsconfig.json" }),
    "src/main.ts": `
      import type { PlatformApi } from "@takten/platform";
      import source module from "native-wasm:wasm/score.wasm";
      import file from "native-wasm:wasm/score.wasm" with { type: "file" };
      const game = new WebAssembly.Instance(module);
      const platform: PlatformApi["name"] | undefined = import.meta.env.PLATFORM;
      console.log(platform, (game.exports.score as () => number)(), await Bun.file(file).size);
    `,
  });
  // (module (func (export "score") (result i32) i32.const 42))
  const bytes = Uint8Array.of(
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    1,
    5,
    1,
    96,
    0,
    1,
    127,
    3,
    2,
    1,
    0,
    7,
    9,
    1,
    5,
    115,
    99,
    111,
    114,
    101,
    0,
    0,
    10,
    6,
    1,
    4,
    0,
    65,
    42,
    11,
  );
  const outfile = join(project.root, nativeExecutableName("Score"));
  await compileNativeAot(project, project.entry, {
    outfile,
    wasm: new Map([["wasm/score.wasm", bytes]]),
  });
  const proc = Bun.spawnSync([outfile], { stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode).toBe(0);
  expect(proc.stdout.toString().trim()).toBe(`native 42 ${bytes.length}`);
});

test("packageNative emits manifest, assets, and ad-hoc signed macOS .app bundle", async () => {
  const project = await createMinimalProject({
    "src/main.ts": `console.log((await import("./renderer")).shader);`,
    "src/renderer.ts": `import "three"; export const shader = "web";`,
    "src/renderer.native.ts": `
      declare const ENGINE_SPATIAL_SCENE: boolean;
      declare const ENGINE_GRAPHICS3D: boolean;
      declare const ENGINE_WEBGPU: boolean;
      declare const ENGINE_SPATIAL_AA: boolean;
      declare const ENGINE_FXAA: boolean;
      declare const ENGINE_SMAA: boolean;
      const spatial = ENGINE_SPATIAL_SCENE && ENGINE_GRAPHICS3D && ENGINE_WEBGPU;
      const filters = ENGINE_SPATIAL_AA && ENGINE_FXAA && ENGINE_SMAA;
      export const shader = spatial && filters ? "spatial-wgsl-auto" : "flat";
    `,
  });
  const outDir = await makeTempDir("takten-native-pkg-");
  await mkdir(join(outDir, "assets"), { recursive: true });
  await writeFile(join(outDir, "assets/hello.txt"), "hello-native");

  // On macOS, use genuine Mach-O libraries so `codesign --verify --deep --strict` validates end-to-end.
  const darwinSdl3 = "/opt/homebrew/opt/sdl3/lib/libSDL3.0.dylib";
  const builtHostDylib = join(
    import.meta.dir,
    "../../../native-host/target/release",
    nativeHostLibraryName(),
  );
  const useRealDarwinLibs = process.platform === "darwin" && existsSync(darwinSdl3);
  const libDir = await makeTempDir("takten-native-libs-");
  const hostLibPath =
    useRealDarwinLibs && existsSync(builtHostDylib)
      ? builtHostDylib
      : useRealDarwinLibs
        ? darwinSdl3
        : join(libDir, nativeHostLibraryName());
  if (!existsSync(hostLibPath)) {
    await writeFile(hostLibPath, "fake-native-host-lib");
  }
  const runtimeLibPath = useRealDarwinLibs ? darwinSdl3 : join(libDir, sdl3LibraryName());
  if (!existsSync(runtimeLibPath)) {
    await writeFile(runtimeLibPath, "fake-sdl3-lib");
  }

  const packaged = await packageNative(
    project,
    outDir,
    { files: { "hello.txt": "assets/hello.txt" }, regions: {} },
    {
      buildId: "fedcba9876543210",
      graphics3D: true,
      fxaa: true,
      smaa: true,
      hostLibPath,
      runtimeLibPaths: [runtimeLibPath],
      entryPath: project.entry,
    },
  );

  const manifestPath = join(outDir, markedFile("native"));
  expect(existsSync(manifestPath)).toBe(true);
  const manifest = JSON.parse(await Bun.file(manifestPath).text()) as NativeBuildManifest;
  expect(manifest).toMatchObject({
    description: "Built with @takten/build for native",
    target: "native",
    aot: true,
    platform: `${process.platform}-${process.arch}`,
    buildId: "fedcba9876543210",
  });
  expect(manifest.libraries.length).toBe(2);
  for (const lib of manifest.libraries) {
    expect(lib.sha256).toMatch(/^[0-9a-f]{64}$/);
    const libFile = join(outDir, lib.path);
    expect(existsSync(libFile)).toBe(true);
    const actualSha = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(libFile).bytes())
      .digest("hex");
    expect(lib.sha256).toBe(actualSha);
  }
  expect(packaged.manifest).toEqual(manifest);
  const launch = Bun.spawnSync([join(outDir, manifest.executable)]);
  expect(launch.exitCode, launch.stderr.toString()).toBe(0);
  expect(launch.stdout.toString().trim()).toBe("spatial-wgsl-auto");

  if (process.platform === "darwin") {
    expect(manifest.bundle).toBe("NativeTestApp.app");
    expect(existsSync(join(outDir, "NativeTestApp.app/Contents/Info.plist"))).toBe(true);
    expect(existsSync(join(outDir, "NativeTestApp.app/Contents/Resources/assets/hello.txt"))).toBe(
      true,
    );
    const verify = Bun.spawnSync(
      ["codesign", "--verify", "--deep", "--strict", join(outDir, "NativeTestApp.app")],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(verify.exitCode).toBe(0);
  }
});

test("packageNative writes generated files into Resources before macOS codesign and hashes final signed dylibs", async () => {
  const project = await createMinimalProject({
    "src/main.ts": `console.log("ok");\n`,
  });
  const outDir = await makeTempDir("takten-native-gen-");
  const darwinSdl3 = "/opt/homebrew/opt/sdl3/lib/libSDL3.0.dylib";
  const builtHostDylib = join(
    import.meta.dir,
    "../../../native-host/target/release",
    nativeHostLibraryName(),
  );
  const useRealDarwinLibs = process.platform === "darwin" && existsSync(darwinSdl3);
  const libDir = await makeTempDir("takten-native-gen-libs-");
  const hostLibPath =
    useRealDarwinLibs && existsSync(builtHostDylib)
      ? builtHostDylib
      : useRealDarwinLibs
        ? darwinSdl3
        : join(libDir, nativeHostLibraryName());
  if (!existsSync(hostLibPath)) {
    await writeFile(hostLibPath, "fake-native-host-lib");
  }
  const runtimeLibPath = useRealDarwinLibs ? darwinSdl3 : join(libDir, sdl3LibraryName());
  if (!existsSync(runtimeLibPath)) {
    await writeFile(runtimeLibPath, "fake-sdl3-lib");
  }

  let capturedResourcesDir = "";
  const packaged = await packageNative(
    project,
    outDir,
    { files: {}, regions: {} },
    {
      buildId: "0011223344556677",
      hostLibPath,
      runtimeLibPaths: [runtimeLibPath],
      entryPath: project.entry,
      writeGeneratedFiles: async (resourcesDir) => {
        capturedResourcesDir = resourcesDir;
        await Bun.write(join(resourcesDir, "generated/navmesh.json"), '{"polygons":[]}');
      },
    },
  );

  const expectedGenFile =
    process.platform === "darwin"
      ? join(outDir, "NativeTestApp.app/Contents/Resources/generated/navmesh.json")
      : join(outDir, "generated/navmesh.json");
  expect(capturedResourcesDir).toBe(
    process.platform === "darwin" ? join(outDir, "NativeTestApp.app/Contents/Resources") : outDir,
  );
  expect(existsSync(expectedGenFile)).toBe(true);
  expect(await Bun.file(expectedGenFile).text()).toBe('{"polygons":[]}');

  for (const lib of packaged.manifest.libraries) {
    const actualSha = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(join(outDir, lib.path)).bytes())
      .digest("hex");
    expect(lib.sha256).toBe(actualSha);
  }

  if (process.platform === "darwin") {
    const icnsPath = join(outDir, "NativeTestApp.app/Contents/Resources/AppIcon.icns");
    expect(existsSync(icnsPath)).toBe(true);
    expect((await Bun.file(icnsPath).bytes()).byteLength).toBeGreaterThan(1024);
    const plistText = await Bun.file(join(outDir, "NativeTestApp.app/Contents/Info.plist")).text();
    expect(plistText).toContain("<key>CFBundleIconFile</key>");
    expect(plistText).toContain("<string>AppIcon</string>");

    const verify = Bun.spawnSync(
      ["codesign", "--verify", "--deep", "--strict", join(outDir, "NativeTestApp.app")],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(verify.exitCode).toBe(0);
  }
});

test("macosInfoPlist escapes XML, sets high-DPI metadata, and optionally emits CFBundleIconFile", () => {
  const plist = macosInfoPlist({ appName: "A & B <Game>", executableName: "a-b-game" });
  expect(plist).toContain("<string>A &amp; B &lt;Game&gt;</string>");
  expect(plist).toContain("<string>a-b-game</string>");
  expect(plist).toContain("<key>NSHighResolutionCapable</key>");
  expect(plist).toContain("<true/>");
  expect(plist).not.toContain("CFBundleIconFile");

  const withIcon = macosInfoPlist({
    appName: "Iconic",
    executableName: "iconic",
    iconFile: "AppIcon",
  });
  expect(withIcon).toContain("<key>CFBundleIconFile</key>");
  expect(withIcon).toContain("<string>AppIcon</string>");
});

test.each(["web", "wechat", "douyin", "native"])("CLI checks --aot for %s", async (target) => {
  const cliMain = join(import.meta.dir, "../../cli/src/main.ts");
  // An accepted flag reaches project loading. Invalid pairs must fail before that.
  const dir = await makeTempDir("takten-native-option-");
  const proc = Bun.spawnSync(
    [process.execPath, cliMain, "build", dir, "--target", target, "--aot"],
    { stdout: "pipe", stderr: "pipe" },
  );
  const stderr = proc.stderr.toString();
  if (target === "native") {
    expect(proc.exitCode).toBe(1);
    expect(stderr).toContain("takten.json does not exist");
  } else {
    expect(proc.exitCode).toBe(2);
    expect(stderr).toContain("--aot is only valid for server, api, game-server, or native targets");
  }
});

test("packageNative supports non-macOS flat layout for Linux and Windows manifests", async () => {
  const project = await createMinimalProject({
    "src/main.ts": `console.log("ok");\n`,
  });
  const libDir = await makeTempDir("takten-native-flat-libs-");
  const fakeLinuxHost = join(libDir, nativeHostLibraryName("linux"));
  const fakeLinuxSdl = join(libDir, sdl3LibraryName("linux"));
  await writeFile(fakeLinuxHost, "so");
  await writeFile(fakeLinuxSdl, "sdl");

  const outDir = await makeTempDir("takten-native-linux-out-");
  const res = await packageNative(
    project,
    outDir,
    { files: {}, regions: {} },
    {
      platform: "linux",
      arch: "x64",
      hostLibPath: fakeLinuxHost,
      runtimeLibPaths: [fakeLinuxSdl],
      entryPath: project.entry,
      buildId: "1111222233334444",
    },
  );
  expect(res.manifest.bundle).toBeUndefined();
  expect(res.manifest.platform).toBe("linux-x64");
  expect(res.manifest.executable).toBe("NativeTestApp");
  expect(res.manifest.libraries.map((l) => l.path)).toEqual([
    "libtakten_native.so",
    "libSDL3.so.0",
  ]);
  expect(existsSync(join(outDir, "native.json"))).toBe(true);
});

test("sanitizeNativeName rejects dot-only and leading-dot traversal names", () => {
  expect(sanitizeNativeName(".")).toBe("game");
  expect(sanitizeNativeName("..")).toBe("game");
  expect(sanitizeNativeName("...")).toBe("game");
  expect(sanitizeNativeName("../escape")).toBe("escape");
  expect(sanitizeNativeName(".hidden")).toBe("hidden");
  expect(sanitizeNativeName("My Game 2.0.")).toBe("My-Game-2.0");
  expect(sanitizeNativeName("v1.2.3")).toBe("v1.2.3");
});

test("parseOtoolDylibDeps preserves library paths containing spaces", () => {
  const sample = [
    "/Users/My User/My App/libtakten_native.dylib:",
    "\t@loader_path/libtakten_native.dylib (compatibility version 0.0.0, current version 0.0.0)",
    "\t/Users/My User/My Libraries/SDL 3/libSDL3.0.dylib (compatibility version 1.0.0, current version 3.2.0)",
    "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)",
    "",
  ].join("\n");
  expect(parseOtoolDylibDeps(sample)).toEqual([
    "@loader_path/libtakten_native.dylib",
    "/Users/My User/My Libraries/SDL 3/libSDL3.0.dylib",
    "/usr/lib/libSystem.B.dylib",
  ]);
});

if (process.platform === "darwin") {
  test("adHocSignMacApp fails explicitly when otool -L fails instead of swallowing errors", async () => {
    const dir = await makeTempDir("takten-native-otool-fail-");
    const bogusLib = join(dir, "broken.dylib");
    await writeFile(bogusLib, "not-a-mach-o");
    expect(() => adHocSignMacApp(dir, join(dir, "app"), [bogusLib])).toThrow(
      /install_name_tool|otool -L failed/,
    );
  });
}
