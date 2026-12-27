import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { ENGINE_ROOT, type Project } from "@takten/tools-host";
import sharp from "sharp";

import { type BundleOptions, compileNativeAot, gameEntry, NO_BUILD_ID } from "./bundle";
import { generatedEntry } from "./engineResolver";
import { buildMark, markedFile } from "./output";
import type { PublishedAssets } from "./runtime/assetPaths";
import { TAKTEN_APP_ICON_SVG } from "./runtime/start/taktenBrand";
import { resolveStartScreenFile } from "./startScreen";
import type { PackagedCode } from "./web";

/** Environment variable overriding the path to `libtakten_native.{dylib,so,dll}`. */
export const NATIVE_HOST_LIB_ENV = "TAKTEN_NATIVE_HOST_LIB";
/** Environment variable overriding the path to the SDL3 shared library (`libSDL3.0.dylib` / `libSDL3.so.0` / `SDL3.dll`). */
export const NATIVE_SDL3_LIB_ENV = "TAKTEN_NATIVE_SDL3_LIB";

export interface NativeLibraryManifestEntry {
  readonly path: string;
  readonly sha256: string;
}

export interface NativeBuildManifest {
  readonly description: string;
  readonly target: "native";
  readonly aot: true;
  readonly platform: string;
  readonly buildId: string;
  readonly executable: string;
  readonly bundle?: string;
  readonly libraries: readonly NativeLibraryManifestEntry[];
}

export interface NativePackageOptions extends Pick<
  BundleOptions,
  "files" | "imports" | "transform3D" | "graphics3D"
> {
  readonly batchModules?: ReadonlyMap<string, string>;
  readonly wasm?: ReadonlyMap<string, Uint8Array>;
  readonly buildId?: string;
  /** Override path to `libtakten_native.{dylib,so,dll}` (defaults to `TAKTEN_NATIVE_HOST_LIB` or `packages/native-host/target/release`). */
  readonly hostLibPath?: string;
  /** Override list of runtime shared libraries to package alongside the executable (e.g. `libSDL3`). */
  readonly runtimeLibPaths?: readonly string[];
  /** Override host platform (defaults to `process.platform`), useful for cross-layout unit tests. */
  readonly platform?: NodeJS.Platform;
  /** Override host arch (defaults to `process.arch`). */
  readonly arch?: string;
  /** Override TypeScript entry path/source (for unit tests). */
  readonly entryPath?: string;
  readonly entrySource?: string;
  /** Optional hook invoked after staging resources and before macOS codesign / manifest hashing. */
  readonly writeGeneratedFiles?: (
    resourcesDir: string,
    modules: readonly string[],
  ) => Promise<void>;
  /** Skip `codesign` on macOS (false by default; never use outside synthetic tests on non-macOS). */
  readonly skipCodesign?: boolean;
}

export interface StagedNativePackage extends PackagedCode {
  /** Directory where runtime resources and generated files belong (`.app/Contents/Resources` on macOS). */
  readonly resourcesDir: string;
  /** Signs the macOS `.app` bundle (if applicable), hashes final libraries, and writes `native.json`. */
  readonly finalize: () => Promise<NativeBuildManifest>;
}

export function nativeHostLibraryName(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "libtakten_native.dylib";
    case "win32":
      return "takten_native.dll";
    default:
      return "libtakten_native.so";
  }
}

export function sdl3LibraryName(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "darwin":
      return "libSDL3.0.dylib";
    case "win32":
      return "SDL3.dll";
    default:
      return "libSDL3.so.0";
  }
}

export function sanitizeNativeName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") {
    return "game";
  }
  return cleaned;
}

export function nativeExecutableName(
  name: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const base = sanitizeNativeName(name);
  return platform === "win32" ? `${base}.exe` : base;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function macosInfoPlist(options: {
  readonly appName: string;
  readonly executableName: string;
  readonly bundleId?: string;
  readonly version?: string;
  readonly iconFile?: string;
}): string {
  const bundleId =
    options.bundleId ?? `com.takten.${sanitizeNativeName(options.appName).toLowerCase()}`;
  const version = options.version ?? "1.0.0";
  const iconEntry =
    options.iconFile !== undefined
      ? `  <key>CFBundleIconFile</key>\n  <string>${escapeXml(options.iconFile)}</string>\n`
      : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${escapeXml(options.appName)}</string>
  <key>CFBundleExecutable</key>
  <string>${escapeXml(options.executableName)}</string>
${iconEntry}  <key>CFBundleIdentifier</key>
  <string>${escapeXml(bundleId)}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${escapeXml(options.appName)}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${escapeXml(version)}</string>
  <key>CFBundleVersion</key>
  <string>${escapeXml(version)}</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

const MAC_ICONSET_ENTRIES: ReadonlyArray<readonly [string, number]> = [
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
];

function resolveNativeIconSource(project: Project): {
  readonly bytes: Buffer;
  readonly custom: boolean;
} {
  const { favicon, logo } = project.config.startScreen;
  if (favicon !== undefined) {
    const resolved = resolveStartScreenFile(project, favicon, "favicon");
    if (resolved.mime !== "image/x-icon") return { bytes: resolved.bytes, custom: true };
  }
  if (logo !== undefined) {
    const resolved = resolveStartScreenFile(project, logo, "logo");
    if (resolved.mime !== "image/x-icon") return { bytes: resolved.bytes, custom: true };
  }
  return { bytes: Buffer.from(TAKTEN_APP_ICON_SVG, "utf8"), custom: false };
}

/**
 * Generates `AppIcon.icns` in `resourcesDir` on macOS hosts using `sharp` + `iconutil`
 * from `startScreen.favicon`, `startScreen.logo`, or the built-in Takten SVG icon.
 * Returns `"AppIcon"` on success, or `undefined` when not running on macOS.
 */
async function generateMacAppIcon(
  project: Project,
  resourcesDir: string,
): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const source = resolveNativeIconSource(project);
  const workDir = await mkdtemp(join(tmpdir(), "takten-icns-"));
  const iconsetDir = join(workDir, "AppIcon.iconset");
  try {
    await mkdir(iconsetDir, { recursive: true });
    await Promise.all(
      MAC_ICONSET_ENTRIES.map(async ([fileName, size]) => {
        const pipeline = sharp(source.bytes, { density: 288 });
        if (source.custom) {
          const inset = Math.max(1, Math.round(size * 0.82));
          const pad = Math.floor((size - inset) / 2);
          const padRight = size - inset - pad;
          const fitted = await pipeline
            .resize(inset, inset, {
              fit: "contain",
              background: { r: 0, g: 0, b: 0, alpha: 0 },
            })
            .png()
            .toBuffer();
          await sharp(fitted)
            .extend({
              top: pad,
              bottom: padRight,
              left: pad,
              right: padRight,
              background: { r: 0, g: 0, b: 0, alpha: 0 },
            })
            .png()
            .toFile(join(iconsetDir, fileName));
        } else {
          await pipeline.resize(size, size).png().toFile(join(iconsetDir, fileName));
        }
      }),
    );
    const outPath = join(resourcesDir, "AppIcon.icns");
    const proc = Bun.spawnSync(["iconutil", "-c", "icns", iconsetDir, "-o", outPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(
        `[build] iconutil failed to create AppIcon.icns (exit ${proc.exitCode}): ${proc.stderr.toString().trim()}`,
      );
    }
    return "AppIcon";
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function pkgConfigSdl3LibDir(): string | undefined {
  try {
    const proc = Bun.spawnSync(["pkg-config", "--variable=libdir", "sdl3"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode !== 0) return undefined;
    const value = proc.stdout.toString().trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

export function resolveNativeHostLibrary(
  platform: NodeJS.Platform = process.platform,
  explicitPath?: string,
): string {
  const libName = nativeHostLibraryName(platform);
  const candidates = [
    explicitPath,
    process.env[NATIVE_HOST_LIB_ENV],
    resolve(ENGINE_ROOT, "native-host/target/release", libName),
  ].filter((c): c is string => c !== undefined && c.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  throw new Error(
    `[build] native host library "${libName}" not found (checked: ${candidates.join(", ")}). Build packages/native-host with "cargo build --release" or set ${NATIVE_HOST_LIB_ENV}.`,
  );
}

export function resolveSdl3RuntimeLibrary(
  hostLibPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const sdlName = sdl3LibraryName(platform);
  const envOverride = process.env[NATIVE_SDL3_LIB_ENV];
  const pkgLibDir = platform === "win32" ? undefined : pkgConfigSdl3LibDir();
  const candidates = [
    envOverride,
    join(dirname(hostLibPath), sdlName),
    ...(pkgLibDir !== undefined ? [join(pkgLibDir, sdlName)] : []),
    ...(platform === "darwin"
      ? [`/opt/homebrew/opt/sdl3/lib/${sdlName}`, `/usr/local/opt/sdl3/lib/${sdlName}`]
      : []),
    ...(platform === "linux" ? [`/usr/local/lib/${sdlName}`, `/usr/lib/${sdlName}`] : []),
  ].filter((c): c is string => c !== undefined && c.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  throw new Error(
    `[build] required platform library "${sdlName}" not found (checked: ${candidates.join(", ")}). Install SDL3 or set ${NATIVE_SDL3_LIB_ENV}.`,
  );
}

const sha256File = async (path: string): Promise<string> =>
  new Bun.CryptoHasher("sha256").update(await Bun.file(path).bytes()).digest("hex");

function runCodesign(args: readonly string[], label: string): void {
  const proc = Bun.spawnSync(["codesign", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const stderr = proc.stderr.toString().trim();
    throw new Error(`[build] codesign ${label} failed (exit ${proc.exitCode}): ${stderr}`);
  }
}

/** Parses `otool -L` output lines into full dylib paths (preserving spaces in paths). */
export function parseOtoolDylibDeps(stdout: string): string[] {
  const deps: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/).slice(1)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const dep = trimmed.replace(/\s+\(compatibility version .*$/, "").trim();
    if (dep.length > 0) deps.push(dep);
  }
  return deps;
}

/**
 * Rewrites macOS dylib install names so bundled libraries resolve each other via `@loader_path`
 * rather than host-local build or Homebrew paths, then ad-hoc signs the `.app` bundle inside-out
 * and verifies with `codesign --verify --deep --strict`.
 */
function relinkMacDylibs(libraryPaths: readonly string[]): void {
  const bundledNames = new Set(libraryPaths.map((p) => basename(p)));
  for (const libPath of libraryPaths) {
    const selfName = basename(libPath);
    const idProc = Bun.spawnSync(
      ["install_name_tool", "-id", `@loader_path/${selfName}`, libPath],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    if (idProc.exitCode !== 0) {
      throw new Error(
        `[build] install_name_tool -id failed on ${libPath}: ${idProc.stderr.toString().trim()}`,
      );
    }
    const otool = Bun.spawnSync(["otool", "-L", libPath], { stdout: "pipe", stderr: "pipe" });
    if (otool.exitCode !== 0) {
      throw new Error(
        `[build] otool -L failed on ${libPath} (exit ${otool.exitCode}): ${otool.stderr.toString().trim()}`,
      );
    }
    for (const dep of parseOtoolDylibDeps(otool.stdout.toString())) {
      if (dep.startsWith("@loader_path/")) continue;
      const depName = basename(dep);
      if (!bundledNames.has(depName) || depName === selfName) continue;
      const ch = Bun.spawnSync(
        ["install_name_tool", "-change", dep, `@loader_path/${depName}`, libPath],
        { stdout: "pipe", stderr: "pipe" },
      );
      if (ch.exitCode !== 0) {
        throw new Error(
          `[build] install_name_tool -change failed on ${libPath}: ${ch.stderr.toString().trim()}`,
        );
      }
    }
  }
}

export function adHocSignMacApp(
  bundlePath: string,
  executablePath: string,
  libraryPaths: readonly string[],
): void {
  relinkMacDylibs(libraryPaths);
  for (const libPath of libraryPaths) {
    runCodesign(["--force", "--sign", "-", libPath], libPath);
  }
  runCodesign(["--force", "--sign", "-", executablePath], executablePath);
  runCodesign(["--force", "--sign", "-", bundlePath], bundlePath);
  runCodesign(["--verify", "--deep", "--strict", bundlePath], `verify ${bundlePath}`);
}

/**
 * Compiles and stages a `native` desktop game executable, shared libraries, relocated assets,
 * and `Info.plist`, returning `resourcesDir` and a `finalize()` callback that runs macOS
 * ad-hoc codesigning, computes final library SHA-256 digests, and writes `native.json`.
 */
export async function stageNativePackage(
  project: Project,
  dir: string,
  assets: PublishedAssets,
  options: NativePackageOptions = {},
): Promise<StagedNativePackage> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformId = `${platform}-${arch}`;
  const buildId = options.buildId ?? NO_BUILD_ID;
  const appName = project.config.name;
  const execName = nativeExecutableName(appName, platform);
  const hostLibSrc = resolveNativeHostLibrary(platform, options.hostLibPath);
  const runtimeLibSrcs =
    options.runtimeLibPaths !== undefined
      ? options.runtimeLibPaths.map((p) => resolve(p))
      : [resolveSdl3RuntimeLibrary(hostLibSrc, platform)];
  const allLibSrcs = [hostLibSrc, ...runtimeLibSrcs];

  const isMacApp = platform === "darwin";
  const bundleRel = isMacApp ? `${sanitizeNativeName(appName)}.app` : undefined;
  const bundleDir = bundleRel !== undefined ? join(dir, bundleRel) : undefined;
  const binDir = bundleDir !== undefined ? join(bundleDir, "Contents", "MacOS") : dir;
  const resourcesDir = bundleDir !== undefined ? join(bundleDir, "Contents", "Resources") : dir;

  await mkdir(binDir, { recursive: true });
  await mkdir(resourcesDir, { recursive: true });

  const executableOut = join(binDir, execName);
  const entryPath = options.entryPath ?? generatedEntry(project, "native");
  const entrySource =
    options.entrySource ??
    (options.entryPath === undefined
      ? gameEntry(project, "native", assets, { nativeWasm: [...(options.wasm?.keys() ?? [])] })
      : undefined);

  const compiled = await compileNativeAot(project, entryPath, {
    outfile: executableOut,
    buildId,
    ...(options.files && { files: options.files }),
    ...(options.wasm && { wasm: options.wasm }),
    ...(options.imports && { imports: options.imports }),
    ...(options.transform3D !== undefined && { transform3D: options.transform3D }),
    ...(options.graphics3D !== undefined && { graphics3D: options.graphics3D }),
    ...(options.batchModules !== undefined && { modules: options.batchModules }),
    ...(entrySource !== undefined && { entrySource }),
  });

  if (platform !== "win32") {
    await chmod(executableOut, 0o755);
  }

  // Copy native host and platform runtime shared libraries alongside the executable.
  const copiedLibs: Array<{ readonly dest: string; readonly relPath: string }> = [];
  for (const src of allLibSrcs) {
    const fileName = basename(src);
    const dest = join(binDir, fileName);
    await copyFile(src, dest);
    if (platform !== "win32") {
      await chmod(dest, 0o755);
    }
    const relPath = bundleRel !== undefined ? `${bundleRel}/Contents/MacOS/${fileName}` : fileName;
    copiedLibs.push({ dest, relPath });
  }

  // On macOS, relocate published assets and subpackages into `Contents/Resources/`,
  // generate `AppIcon.icns`, and emit `Contents/Info.plist`. Signing happens in `finalize()`
  // after generated files are written.
  if (bundleDir !== undefined && bundleRel !== undefined) {
    for (const folder of ["assets", "subpackages"] as const) {
      const srcDir = join(dir, folder);
      if (existsSync(srcDir)) {
        await rename(srcDir, join(resourcesDir, folder));
      }
    }
    const iconFile = await generateMacAppIcon(project, resourcesDir);
    await Bun.write(
      join(bundleDir, "Contents", "Info.plist"),
      macosInfoPlist({
        appName,
        executableName: execName,
        ...(iconFile !== undefined && { iconFile }),
      }),
    );
  }

  const finalize = async (): Promise<NativeBuildManifest> => {
    if (
      bundleDir !== undefined &&
      platform === "darwin" &&
      process.platform === "darwin" &&
      !options.skipCodesign
    ) {
      adHocSignMacApp(
        bundleDir,
        executableOut,
        copiedLibs.map((l) => l.dest),
      );
    }

    const manifestLibraries: NativeLibraryManifestEntry[] = [];
    for (const lib of copiedLibs) {
      manifestLibraries.push({
        path: lib.relPath,
        sha256: await sha256File(lib.dest),
      });
    }

    const executableRel =
      bundleRel !== undefined ? `${bundleRel}/Contents/MacOS/${execName}` : execName;
    const manifest: NativeBuildManifest = {
      description: buildMark("native"),
      target: "native",
      aot: true,
      platform: platformId,
      buildId,
      executable: executableRel,
      ...(bundleRel !== undefined && { bundle: bundleRel }),
      libraries: manifestLibraries,
    };
    await Bun.write(join(dir, markedFile("native")), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  };

  return {
    modules: compiled.modules,
    inputs: compiled.inputs,
    imports: compiled.imports,
    warnings: compiled.warnings,
    buildId,
    sourceMaps: {},
    resourcesDir,
    finalize,
  };
}

/**
 * Compiles and packages a `native` desktop game executable directly from TypeScript using
 * Bun 1.5 AOT (`compile: { aot: true, trim: true, functionSource: false }`), copies
 * `libtakten_native.{dylib,so,dll}` and runtime libraries (e.g. `libSDL3`), assembles an
 * ad-hoc signed `.app` bundle on macOS, and writes `native.json`.
 */
export async function packageNative(
  project: Project,
  dir: string,
  assets: PublishedAssets,
  options: NativePackageOptions = {},
): Promise<PackagedCode & { readonly manifest: NativeBuildManifest }> {
  const staged = await stageNativePackage(project, dir, assets, options);
  if (options.writeGeneratedFiles !== undefined) {
    await options.writeGeneratedFiles(staged.resourcesDir, staged.modules);
  }
  const manifest = await staged.finalize();
  return {
    modules: staged.modules,
    inputs: staged.inputs,
    imports: staged.imports,
    warnings: staged.warnings,
    buildId: staged.buildId,
    sourceMaps: staged.sourceMaps,
    manifest,
  };
}
