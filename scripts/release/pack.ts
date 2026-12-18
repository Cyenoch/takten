import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import {
  discoverPublishablePackages,
  distPathForSource,
  dtsPathForSource,
  internalDepsOf,
  MANIFEST_PATH,
  parsePackagesSelection,
  readRootLicense,
  REPO_BUGS,
  REPO_GIT_URL,
  REPO_HOMEPAGE,
  REPO_ROOT,
  rewriteExternalVersion,
  selectPublishablePackages,
  sortTopologically,
  STAGE_DIR,
  TARBALLS_DIR,
  transitiveClosure,
  type ExportValue,
  type PublishablePackage,
  type ReleaseManifest,
  type ReleaseManifestEntry,
} from "./packages";

const TSC_BIN = join(REPO_ROOT, "node_modules/.bin/tsc");
const GAME_ENV_DTS = join(REPO_ROOT, "packages/tools/build/types/game.d.ts");
const CONCURRENCY = 8;

function resolveEmittedRelativeSpecifier(fileDir: string, spec: string): string {
  if (/\.(?:[cm]?js|d\.[cm]?ts|json|wasm|cjs|mjs|css)$/i.test(spec)) {
    return spec;
  }
  const candidate = resolve(fileDir, spec);
  if (existsSync(`${candidate}.js`) || existsSync(`${candidate}.d.ts`)) {
    return `${spec}.js`;
  }
  if (existsSync(join(candidate, "index.js")) || existsSync(join(candidate, "index.d.ts"))) {
    return `${spec.replace(/\/$/, "")}/index.js`;
  }
  return spec;
}

/**
 * Rewrites relative module specifiers in emitted `.js` / `.d.ts` files without touching comments or
 * non-import strings (handles `import`/`export ... from "..."`, `export * from "..."`, `import "..."`,
 * `import("...")`, and `require("...")`).
 */
function rewriteRelativeSpecifiersInText(text: string, fileDir: string): string {
  const out: string[] = [];
  let lastFlush = 0;
  let i = 0;
  const n = text.length;

  // Tracks the last non-whitespace token preceding a string literal.
  let prevIdent = "";
  let prevPunct = "";
  let beforeLParenIdent = "";

  while (i < n) {
    const ch = text.charCodeAt(i);

    // Line comment
    if (ch === 47 && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < n && text.charCodeAt(i) !== 10) i++;
      continue;
    }
    // Block comment
    if (ch === 47 && text.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < n && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) i++;
      i += 2;
      continue;
    }
    // Template literal (skip without rewriting)
    if (ch === 96) {
      i++;
      while (i < n) {
        const tc = text.charCodeAt(i);
        if (tc === 92) {
          i += 2;
          continue;
        }
        if (tc === 96) {
          i++;
          break;
        }
        i++;
      }
      prevIdent = "";
      prevPunct = "";
      continue;
    }

    // String literal (`'` or `"`)
    if (ch === 34 || ch === 39) {
      const quote = ch;
      const strStart = i + 1;
      i++;
      while (i < n) {
        const sc = text.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === quote) break;
        i++;
      }
      const strEnd = i;
      i++; // past closing quote
      const rawSpec = text.slice(strStart, strEnd);

      const isModuleSpecifier =
        prevIdent === "from" ||
        prevIdent === "import" ||
        (prevPunct === "(" && (beforeLParenIdent === "import" || beforeLParenIdent === "require"));

      if (isModuleSpecifier && rawSpec.startsWith(".")) {
        const nextSpec = resolveEmittedRelativeSpecifier(fileDir, rawSpec);
        if (nextSpec !== rawSpec) {
          out.push(text.slice(lastFlush, strStart), nextSpec);
          lastFlush = strEnd;
        }
      }

      prevIdent = "";
      prevPunct = "";
      beforeLParenIdent = "";
      continue;
    }

    // Whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }

    // Identifier
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36) {
      const start = i;
      i++;
      while (i < n) {
        const ic = text.charCodeAt(i);
        if (
          (ic >= 65 && ic <= 90) ||
          (ic >= 97 && ic <= 122) ||
          (ic >= 48 && ic <= 57) ||
          ic === 95 ||
          ic === 36
        ) {
          i++;
        } else {
          break;
        }
      }
      prevIdent = text.slice(start, i);
      prevPunct = "";
      continue;
    }

    // Punctuation
    if (ch === 40) {
      beforeLParenIdent = prevIdent;
      prevPunct = "(";
      prevIdent = "";
    } else {
      prevPunct = text[i] ?? "";
      prevIdent = "";
      beforeLParenIdent = "";
    }
    i++;
  }

  if (lastFlush === 0) return text;
  out.push(text.slice(lastFlush));
  return out.join("");
}

function rewriteAllEmittedSpecifiers(distDir: string): void {
  const glob = new Bun.Glob("**/*.{js,d.ts}");
  for (const relFile of glob.scanSync({ cwd: distDir })) {
    const absFile = join(distDir, relFile);
    const original = readFileSync(absFile, "utf8");
    const rewritten = rewriteRelativeSpecifiersInText(original, dirname(absFile));
    if (rewritten !== original) {
      writeFileSync(absFile, rewritten);
    }
  }
}

function buildPathsMap(
  currentPkgName: string,
  pkgs: readonly PublishablePackage[],
  useStageFor: ReadonlySet<string>,
): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  for (const pkg of pkgs) {
    if (pkg.name === currentPkgName) continue;
    const useStage = useStageFor.has(pkg.name);
    for (const [subpath, target] of Object.entries(pkg.manifest.exports ?? {})) {
      const spec = subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
      const srcRel = typeof target === "string" ? target : target.default;
      if (!srcRel) continue;
      if (useStage) {
        const dtsRel = dtsPathForSource(pkg, srcRel);
        const absDts = join(pkg.stageDir, dtsRel);
        if (existsSync(absDts)) {
          paths[spec] = [absDts];
          continue;
        }
      }
      paths[spec] = [join(pkg.dir, srcRel)];
    }
  }
  return paths;
}

interface CompileOptions {
  readonly pkg: PublishablePackage;
  readonly allPackages: readonly PublishablePackage[];
  readonly compiledSet: ReadonlySet<string>;
  readonly includeFiles?: readonly string[];
  readonly excludePatterns?: readonly string[];
  readonly tag: string;
}

async function compilePackage({
  pkg,
  allPackages,
  compiledSet,
  includeFiles,
  excludePatterns = [],
  tag,
}: CompileOptions): Promise<void> {
  const rootDir = pkg.rootDir === "src" ? join(pkg.dir, "src") : pkg.dir;
  const outDir = join(pkg.stageDir, "dist");
  const tsconfigPath = join(STAGE_DIR, `.tsconfig.${pkg.slug}.${tag}.json`);

  const types: string[] = [];
  if (pkg.needsBunTypes) types.push("bun");
  if (pkg.needsReactTypes) types.push("react", "react-dom");
  const typeRoots =
    types.length > 0
      ? [
          join(REPO_ROOT, "node_modules/@types"),
          ...(existsSync(join(pkg.dir, "node_modules/@types"))
            ? [join(pkg.dir, "node_modules/@types")]
            : []),
        ]
      : undefined;

  const defaultIncludes =
    pkg.rootDir === "src"
      ? [join(pkg.dir, "src/**/*.ts"), join(pkg.dir, "src/**/*.tsx")]
      : [
          join(pkg.dir, "src/**/*.ts"),
          join(pkg.dir, "src/**/*.tsx"),
          ...(existsSync(join(pkg.dir, "effect")) ? [join(pkg.dir, "effect/**/*.ts")] : []),
          ...(existsSync(join(pkg.dir, "pixi")) ? [join(pkg.dir, "pixi/**/*.ts")] : []),
        ];

  const files: string[] = [];
  if (pkg.needsGameEnvTypes || pkg.name === "@takten/physics2d-box2d") {
    files.push(GAME_ENV_DTS);
  }

  const exportsTesting = Object.keys(pkg.manifest.exports ?? {}).some((k) => k.includes("testing"));

  const tsconfig = {
    compilerOptions: {
      target: pkg.runtimeEnv === "universal" ? "ES2022" : "ES2023",
      lib: ["ES2023", "DOM", "DOM.Iterable", "ESNext.Disposable"],
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      noUncheckedIndexedAccess: true,
      noImplicitOverride: true,
      noFallthroughCasesInSwitch: true,
      noImplicitReturns: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      verbatimModuleSyntax: true,
      isolatedModules: true,
      skipLibCheck: true,
      jsx: "react-jsx",
      jsxImportSource: pkg.name === "@takten/editor" ? "react" : "@takten/ui",
      types,
      ...(typeRoots && { typeRoots }),
      rootDir,
      outDir,
      declaration: true,
      declarationMap: false,
      sourceMap: true,
      noEmitOnError: true,
      paths: buildPathsMap(pkg.name, allPackages, compiledSet),
    },
    ...(files.length > 0 && { files }),
    include: includeFiles ?? defaultIncludes,
    exclude: [
      join(pkg.dir, "**/node_modules/**"),
      join(pkg.dir, "**/dist/**"),
      join(pkg.dir, "**/*.test.ts"),
      join(pkg.dir, "**/*.test.tsx"),
      join(pkg.dir, "**/*.test-support.ts"),
      join(pkg.dir, "**/*.spec.ts"),
      join(pkg.dir, "**/*.spec.tsx"),
      join(pkg.dir, "**/*.bench.ts"),
      ...(!exportsTesting
        ? [join(pkg.dir, "src/testing/**"), join(pkg.dir, "src/testing.ts")]
        : []),
      ...(pkg.name === "@takten/physics2d-box2d"
        ? [
            join(pkg.dir, "src/testing/box2dCave.ts"),
            join(pkg.dir, "src/testing/caveGame.ts"),
            join(pkg.dir, "src/testing/deviceScene.ts"),
            join(pkg.dir, "src/testing/snapshotTests.ts"),
            join(pkg.dir, "src/testing/topDownScene.ts"),
          ]
        : []),
      ...(pkg.name === "@takten/relay"
        ? [join(pkg.dir, "src/testPlayer.ts"), join(pkg.dir, "src/testSocket.ts")]
        : []),
      join(pkg.dir, "tests/**"),
      join(pkg.dir, "bench/**"),
      join(pkg.dir, "bench-compare/**"),
      join(pkg.dir, "effect-check/**"),
      join(pkg.dir, "checks/**"),
      join(pkg.dir, "scripts/**"),
      join(pkg.dir, "native/**"),
      ...excludePatterns,
    ],
  };

  writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`);
  try {
    const proc = Bun.spawn([TSC_BIN, "-p", tsconfigPath], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      throw new Error(`tsc failed for ${pkg.name} (${tag}):\n${stdout}\n${stderr}`);
    }
  } finally {
    rmSync(tsconfigPath, { force: true });
  }
}

function copyExtraAssets(pkg: PublishablePackage): string[] {
  const extraFiles: string[] = [];

  if (pkg.name === "@takten/physics2d-box2d") {
    cpSync(join(pkg.dir, "box2d.wasm"), join(pkg.stageDir, "box2d.wasm"));
    extraFiles.push("box2d.wasm");
  }
  if (pkg.name === "@takten/build") {
    cpSync(join(pkg.dir, "types"), join(pkg.stageDir, "types"), { recursive: true });
    extraFiles.push("types");
  }
  if (pkg.name === "@takten/cli") {
    cpSync(join(pkg.dir, "templates"), join(pkg.stageDir, "templates"), { recursive: true });
    extraFiles.push("templates");
  }
  if (pkg.name === "@takten/release") {
    cpSync(join(pkg.dir, "src/hosts"), join(pkg.stageDir, "dist/hosts"), { recursive: true });
    cpSync(join(REPO_ROOT, "THIRD_PARTY_NOTICES.md"), join(pkg.stageDir, "THIRD_PARTY_NOTICES.md"));
    extraFiles.push("THIRD_PARTY_NOTICES.md");
  }
  if (pkg.name === "@takten/tools-host") {
    const mapperPkg = JSON.parse(
      readFileSync(join(pkg.dir, "src/contentMapper/package.json"), "utf8"),
    ) as {
      typescript: {
        contentMapper: {
          exec: string[];
          extensions: string[];
          dynamicConfig: boolean;
        };
      };
      [key: string]: unknown;
    };
    mapperPkg.typescript.contentMapper.exec = ["bun", "./server.js"];
    mkdirSync(join(pkg.stageDir, "dist/contentMapper"), { recursive: true });
    writeFileSync(
      join(pkg.stageDir, "dist/contentMapper/package.json"),
      `${JSON.stringify(mapperPkg, null, 2)}\n`,
    );
  }
  if (pkg.name === "@takten/editor") {
    mkdirSync(join(pkg.stageDir, "dist/ui"), { recursive: true });
    cpSync(join(pkg.dir, "src/ui/reset.css"), join(pkg.stageDir, "dist/ui/reset.css"));
  }

  return extraFiles;
}

function ensureExecutableBins(pkg: PublishablePackage): Record<string, string> | undefined {
  if (!pkg.manifest.bin) return undefined;
  const rawBin =
    typeof pkg.manifest.bin === "string" ? { [pkg.name]: pkg.manifest.bin } : pkg.manifest.bin;
  const rewritten: Record<string, string> = {};
  for (const [cmd, rel] of Object.entries(rawBin)) {
    const distRel = distPathForSource(pkg, rel);
    const absBin = join(pkg.stageDir, distRel);
    const current = readFileSync(absBin, "utf8");
    if (!current.startsWith("#!")) {
      writeFileSync(absBin, `#!/usr/bin/env -S bun --no-install\n${current}`);
    }
    chmodSync(absBin, 0o755);
    rewritten[cmd] = distRel;
  }
  return rewritten;
}

export function rewriteDeps(
  deps: Readonly<Record<string, string>> | undefined,
  versionByName: ReadonlyMap<string, string>,
): Record<string, string> | undefined {
  if (!deps || Object.keys(deps).length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(deps)) {
    const internalVersion = versionByName.get(name);
    if (
      internalVersion !== undefined &&
      (spec.startsWith("workspace:") || spec === internalVersion)
    ) {
      out[name] = `^${internalVersion}`;
    } else if (spec.startsWith("workspace:")) {
      throw new Error(`Unresolved workspace dependency "${name}": "${spec}"`);
    } else {
      out[name] = rewriteExternalVersion(spec);
    }
  }
  return out;
}

function buildStagedManifest(
  pkg: PublishablePackage,
  versionByName: ReadonlyMap<string, string>,
  extraFiles: readonly string[],
  rewrittenBin: Record<string, string> | undefined,
): Record<string, unknown> {
  const { manifest } = pkg;
  const exportsOut: Record<string, ExportValue> = {};
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    const srcRel = typeof target === "string" ? target : target.default;
    if (!srcRel) continue;
    exportsOut[subpath] = {
      types: dtsPathForSource(pkg, srcRel),
      default: distPathForSource(pkg, srcRel),
    };
  }

  const rootExport = exportsOut["."];
  const rootDefault = typeof rootExport === "object" ? rootExport.default : rootExport;
  const rootTypes = typeof rootExport === "object" ? rootExport.types : undefined;

  const dependencies = rewriteDeps(manifest.dependencies, versionByName);
  const peerDependencies = rewriteDeps(manifest.peerDependencies, versionByName);
  const optionalDependencies = rewriteDeps(manifest.optionalDependencies, versionByName);

  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    license: manifest.license ?? "Apache-2.0",
    type: manifest.type ?? "module",
    publishConfig: { access: "public" },
    repository: {
      type: "git",
      url: REPO_GIT_URL,
      directory: pkg.relDir,
    },
    homepage: REPO_HOMEPAGE,
    bugs: { url: REPO_BUGS },
    ...(pkg.runtimeEnv === "bun" && { engines: { bun: ">=1.4.5" } }),
    ...(rewrittenBin && { bin: rewrittenBin }),
    ...(rootDefault && { main: rootDefault }),
    ...(rootTypes && { types: rootTypes }),
    ...(Object.keys(exportsOut).length > 0 && { exports: exportsOut }),
    files: ["dist", "README.md", "LICENSE", ...extraFiles],
    ...(dependencies && { dependencies }),
    ...(peerDependencies && { peerDependencies }),
    ...(manifest.peerDependenciesMeta && { peerDependenciesMeta: manifest.peerDependenciesMeta }),
    ...(optionalDependencies && { optionalDependencies }),
  };
}

async function runPool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const next = items[cursor++]!;
      await fn(next);
    }
  });
  await Promise.all(workers);
}

async function packTarball(pkg: PublishablePackage): Promise<{
  readonly tarball: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly unpackedFiles: number;
}> {
  const proc = Bun.spawn(["bun", "pm", "pack", "--destination", TARBALLS_DIR, "--quiet"], {
    cwd: pkg.stageDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`bun pm pack failed for ${pkg.name}:\n${stdout}\n${stderr}`);
  }
  const tgzName = stdout.trim().split("\n").at(-1)?.trim();
  if (!tgzName) {
    throw new Error(`bun pm pack returned no tarball name for ${pkg.name}`);
  }
  const absTarball = resolve(pkg.stageDir, tgzName);
  const bytesBuffer = readFileSync(absTarball);
  const sha256 = createHash("sha256").update(bytesBuffer).digest("hex");

  const listProc = Bun.spawn(["tar", "-tzf", absTarball], { stdout: "pipe", stderr: "pipe" });
  const [listOut, , listCode] = await Promise.all([
    new Response(listProc.stdout).text(),
    new Response(listProc.stderr).text(),
    listProc.exited,
  ]);
  if (listCode !== 0) {
    throw new Error(`tar -tzf failed for ${absTarball}`);
  }
  const unpackedFiles = listOut.split("\n").filter((l) => l.length > 0).length;

  return {
    tarball: relative(REPO_ROOT, absTarball).replaceAll("\\", "/"),
    sha256,
    bytes: bytesBuffer.byteLength,
    unpackedFiles,
  };
}

async function main() {
  const startMs = Date.now();
  const allPackages = sortTopologically(discoverPublishablePackages());
  if (allPackages.length !== 57) {
    throw new Error(`Expected 57 publishable packages, found ${allPackages.length}`);
  }
  const selection = parsePackagesSelection(Bun.argv.slice(2));
  const selectedPackages = selectPublishablePackages(allPackages, selection);
  if (selectedPackages.length === 0) {
    console.log("No packages selected to pack.");
    return;
  }
  const packagesToCompile = transitiveClosure(allPackages, selectedPackages);
  const versionByName = new Map(allPackages.map((p) => [p.name, p.manifest.version]));
  const licenseText = readRootLicense();
  const internalNames = new Set(allPackages.map((p) => p.name));

  rmSync(STAGE_DIR, { recursive: true, force: true });
  rmSync(TARBALLS_DIR, { recursive: true, force: true });
  mkdirSync(STAGE_DIR, { recursive: true });
  mkdirSync(TARBALLS_DIR, { recursive: true });

  const transformPkg = packagesToCompile.find((p) => p.name === "@takten/transform");
  const scenePkg = packagesToCompile.find((p) => p.name === "@takten/scene");
  const compileNames = new Set(packagesToCompile.map((p) => p.name));

  const compiledSet = new Set<string>();
  const remaining = new Set(packagesToCompile.map((p) => p.name));

  // Wave-based compilation: packages whose dependencies (breaking transform->scene temporarily) are compiled run in parallel.
  let bootstrappedTransform = false;
  while (remaining.size > 0) {
    const ready: PublishablePackage[] = [];
    if (
      bootstrappedTransform &&
      transformPkg &&
      compiledSet.has("@takten/scene") &&
      remaining.has("@takten/transform")
    ) {
      ready.push(transformPkg);
    } else {
      for (const pkg of packagesToCompile) {
        if (!remaining.has(pkg.name)) continue;
        const deps = internalDepsOf(pkg, compileNames).filter((dep) => {
          if (
            pkg.name === "@takten/transform" &&
            dep === "@takten/scene" &&
            !bootstrappedTransform
          ) {
            return false;
          }
          return true;
        });
        if (deps.every((d) => compiledSet.has(d))) {
          ready.push(pkg);
        }
      }
    }

    if (ready.length === 0) {
      throw new Error(`Deadlock in compilation waves; remaining: ${[...remaining].join(", ")}`);
    }

    await runPool(ready, CONCURRENCY, async (pkg) => {
      mkdirSync(pkg.stageDir, { recursive: true });
      const pkgNodeModules = join(pkg.dir, "node_modules");
      const stageNodeModules = join(pkg.stageDir, "node_modules");
      if (existsSync(pkgNodeModules) && !lstatSync(stageNodeModules, { throwIfNoEntry: false })) {
        symlinkSync(pkgNodeModules, stageNodeModules, "dir");
      }
      if (pkg.name === "@takten/transform" && scenePkg && !compiledSet.has("@takten/scene")) {
        await compilePackage({
          pkg,
          allPackages,
          compiledSet,
          excludePatterns: [join(pkg.dir, "src/authoring.ts")],
          tag: "bootstrap",
        });
        rewriteAllEmittedSpecifiers(join(pkg.stageDir, "dist"));
        bootstrappedTransform = true;
        return;
      }

      rmSync(join(pkg.stageDir, "dist"), { recursive: true, force: true });
      await compilePackage({ pkg, allPackages, compiledSet, tag: "full" });
      rewriteAllEmittedSpecifiers(join(pkg.stageDir, "dist"));
      const extraFiles = copyExtraAssets(pkg);
      const rewrittenBin = ensureExecutableBins(pkg);
      writeFileSync(join(pkg.stageDir, "LICENSE"), licenseText);
      const readmeSrc = join(pkg.dir, "README.md");
      if (!existsSync(readmeSrc)) {
        throw new Error(`Missing README.md for ${pkg.name}`);
      }
      cpSync(readmeSrc, join(pkg.stageDir, "README.md"));
      const stagedManifest = buildStagedManifest(pkg, versionByName, extraFiles, rewrittenBin);
      writeFileSync(
        join(pkg.stageDir, "package.json"),
        `${JSON.stringify(stagedManifest, null, 2)}\n`,
      );
    });

    for (const pkg of ready) {
      if (pkg.name === "@takten/transform" && scenePkg && !compiledSet.has("@takten/scene")) {
        compiledSet.add("@takten/transform");
        continue;
      }
      compiledSet.add(pkg.name);
      remaining.delete(pkg.name);
    }
  }

  // Remove temporary stage node_modules symlinks before packing tarballs.
  for (const pkg of packagesToCompile) {
    const stageNodeModules = join(pkg.stageDir, "node_modules");
    if (lstatSync(stageNodeModules, { throwIfNoEntry: false })) {
      unlinkSync(stageNodeModules);
    }
  }

  // Pack tarballs in parallel for selected packages and emit manifest in strict topological order.
  const packedResults = new Map<
    string,
    { tarball: string; sha256: string; bytes: number; unpackedFiles: number }
  >();
  await runPool(selectedPackages, CONCURRENCY, async (pkg) => {
    packedResults.set(pkg.name, await packTarball(pkg));
  });

  const entries: ReleaseManifestEntry[] = selectedPackages.map((pkg) => {
    const packed = packedResults.get(pkg.name)!;
    return {
      name: pkg.name,
      version: pkg.manifest.version,
      slug: pkg.slug,
      relDir: pkg.relDir,
      tarball: packed.tarball,
      sha256: packed.sha256,
      bytes: packed.bytes,
      unpackedFiles: packed.unpackedFiles,
      dependencies: internalDepsOf(pkg, internalNames),
    };
  });

  const manifest: ReleaseManifest = {
    generatedAt: new Date().toISOString(),
    packages: entries,
  };
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);

  const sums = entries.map((e) => `${e.sha256}  ${e.tarball.split("/").at(-1)}`).join("\n");
  writeFileSync(join(TARBALLS_DIR, "SHA256SUMS.txt"), `${sums}\n`);

  const totalBytes = entries.reduce((acc, e) => acc + e.bytes, 0);
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  console.log(
    `Packed ${entries.length} package(s) into ${relative(REPO_ROOT, TARBALLS_DIR)} ` +
      `(${(totalBytes / (1024 * 1024)).toFixed(2)} MB total) in ${elapsedSec}s.`,
  );
}

if (import.meta.main) {
  await main();
}
