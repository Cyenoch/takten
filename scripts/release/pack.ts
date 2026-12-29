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
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect } from "effect";

import { rapier3dIdentity } from "../../packages/backends/physics3d-rapier/src/identity";
import { verifyWasm } from "../../packages/tools/build/src/wasmImports";
import { validateReleaseMetadataSync } from "./check-sync";
import {
  ReleaseValidationError,
  defaultConcurrency,
  parseConcurrencyArg,
  runCommandOrFail,
} from "./exec";
import {
  discoverPublishablePackages,
  distPathForSource,
  dtsPathForSource,
  internalDepsOf,
  parsePackagesSelection,
  readRootLicense,
  REPO_BUGS,
  REPO_GIT_URL,
  REPO_HOMEPAGE,
  REPO_ROOT,
  resolveReleasePaths,
  rewriteExternalVersion,
  selectPublishablePackages,
  sortTopologically,
  transformModuleSpecifiers,
  transitiveClosure,
  type ExportValue,
  type PublishablePackage,
  type ReleaseManifest,
  type ReleaseManifestEntry,
  type ReleasePaths,
} from "./packages";
import { listTarballEntries } from "./tarball";

const TSC_BIN = join(REPO_ROOT, "node_modules/.bin/tsc");
const GAME_ENV_DTS = join(REPO_ROOT, "packages/tools/build/types/game.d.ts");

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

function rewriteRelativeSpecifiersInText(text: string, fileDir: string): string {
  return transformModuleSpecifiers(text, (rawSpec) =>
    rawSpec.startsWith(".") ? resolveEmittedRelativeSpecifier(fileDir, rawSpec) : undefined,
  );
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
  readonly stageDir: string;
  readonly includeFiles?: readonly string[];
  readonly excludePatterns?: readonly string[];
  readonly tag: string;
}

const compilePackage = Effect.fn("release.pack.compilePackage")(function* ({
  pkg,
  allPackages,
  compiledSet,
  stageDir,
  includeFiles,
  excludePatterns = [],
  tag,
}: CompileOptions) {
  const rootDir = pkg.rootDir === "src" ? join(pkg.dir, "src") : pkg.dir;
  const outDir = join(pkg.stageDir, "dist");
  const tsconfigPath = join(stageDir, `.tsconfig.${pkg.slug}.${tag}.json`);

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
      join(pkg.dir, "**/tests/**"),
      join(pkg.dir, "**/fixtures/**"),
      join(pkg.dir, "src/*TestHarness.ts"),
      join(pkg.dir, "src/diagnosticHarness.ts"),
      join(pkg.dir, "src/testGame.ts"),
      join(pkg.dir, "src/testReplay.ts"),
      join(pkg.dir, "src/ui/testBundle.ts"),
      join(pkg.dir, "src/ui/testDomHarness.ts"),
      join(pkg.dir, "bench/**"),
      join(pkg.dir, "bench-compare/**"),
      join(pkg.dir, "effect-check/**"),
      join(pkg.dir, "checks/**"),
      join(pkg.dir, "scripts/**"),
      join(pkg.dir, "native/**"),
      ...excludePatterns,
    ],
  };

  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          writeFileSync(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`);
          return tsconfigPath;
        }),
        (path) => Effect.sync(() => rmSync(path, { force: true })),
      );
      yield* runCommandOrFail([TSC_BIN, "-p", tsconfigPath], `tsc failed for ${pkg.name} (${tag})`);
    }),
  );
});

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
    const desktop = process.env.TAKTEN_DESKTOP_MANIFESTS;
    if (desktop) {
      cpSync(desktop, join(pkg.stageDir, "dist/desktop"), {
        recursive: true,
        filter: (path) => path === desktop || path.endsWith(".json"),
      });
    }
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

// Physics rollback images and baked navigation maps depend on these exact implementations.
const simulationPins = new Set([
  "big.js",
  "@dimforge/rapier2d-deterministic",
  "@dimforge/rapier3d-deterministic",
  "delaunator",
  "navcat",
  "mathcat",
]);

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
      out[name] = simulationPins.has(name) ? spec : rewriteExternalVersion(spec);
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
  if (manifest.sideEffects !== undefined && typeof manifest.sideEffects !== "boolean") {
    throw new Error(`${pkg.relDir}/package.json: sideEffects patterns need mapping to dist paths`);
  }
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
  if (pkg.name === "@takten/physics3d-rapier") {
    const { module, version } = rapier3dIdentity;
    const dependency = "@dimforge/rapier3d-deterministic";
    if (dependencies?.[dependency] !== version)
      throw new Error(`${pkg.name} must pin ${dependency}@${version} for its snapshot format`);
    const wasm = Bun.resolveSync(module, pkg.dir);
    verifyWasm(wasm, readFileSync(wasm));
  }
  const peerDependencies = rewriteDeps(manifest.peerDependencies, versionByName);
  const optionalDependencies = rewriteDeps(manifest.optionalDependencies, versionByName);

  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    license: manifest.license ?? "Apache-2.0",
    type: manifest.type ?? "module",
    sideEffects: manifest.sideEffects,
    publishConfig: { access: "public" },
    repository: {
      type: "git",
      url: REPO_GIT_URL,
      directory: pkg.relDir,
    },
    homepage: REPO_HOMEPAGE,
    bugs: { url: REPO_BUGS },
    ...(pkg.runtimeEnv === "bun" && { engines: { bun: ">=1.5.0" } }),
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

const packTarball = Effect.fn("release.pack.packTarball")(function* (
  pkg: PublishablePackage,
  paths: ReleasePaths,
) {
  const res = yield* runCommandOrFail(
    ["bun", "pm", "pack", "--destination", paths.tarballsDir, "--quiet"],
    `bun pm pack failed for ${pkg.name}`,
    { cwd: pkg.stageDir },
  );
  const tgzName = res.stdout.trim().split("\n").at(-1)?.trim();
  if (!tgzName) {
    return yield* new ReleaseValidationError({
      detail: `bun pm pack returned no tarball name for ${pkg.name}`,
    });
  }
  const absTarball = resolve(pkg.stageDir, tgzName);
  const bytesBuffer = readFileSync(absTarball);
  const sha256 = createHash("sha256").update(bytesBuffer).digest("hex");
  const unpackedFiles = yield* Effect.tryPromise({
    try: () => listTarballEntries(bytesBuffer, absTarball).then((entries) => entries.length),
    catch: (cause) =>
      new ReleaseValidationError({
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
  });
  const relTarball = relative(REPO_ROOT, absTarball).replaceAll("\\", "/");

  return {
    tarball: relTarball.startsWith("..") ? absTarball : relTarball,
    sha256,
    bytes: bytesBuffer.byteLength,
    unpackedFiles,
  };
});

const runPack = Effect.fn("release.pack")(function* (argv: readonly string[]) {
  const startMs = Date.now();
  const concurrency = parseConcurrencyArg(argv, defaultConcurrency(12, 4));
  const paths = resolveReleasePaths(argv);
  const allPackages = sortTopologically(discoverPublishablePackages(paths.stageDir));
  const metadata = validateReleaseMetadataSync(allPackages);
  if (!metadata.ok) {
    return yield* new ReleaseValidationError({
      detail: metadata.errors.join("\n"),
    });
  }
  const selection = parsePackagesSelection(argv);
  const selectedPackages = selectPublishablePackages(allPackages, selection);
  if (selectedPackages.length === 0) {
    console.log("No packages selected to pack.");
    return;
  }
  const packagesToCompile = transitiveClosure(allPackages, selectedPackages);
  const versionByName = new Map(allPackages.map((p) => [p.name, p.manifest.version]));
  const licenseText = readRootLicense();
  const internalNames = new Set(allPackages.map((p) => p.name));

  rmSync(paths.stageDir, { recursive: true, force: true });
  rmSync(paths.tarballsDir, { recursive: true, force: true });
  mkdirSync(paths.stageDir, { recursive: true });
  mkdirSync(paths.tarballsDir, { recursive: true });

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
      return yield* new ReleaseValidationError({
        detail: `Deadlock in compilation waves; remaining: ${[...remaining].join(", ")}`,
      });
    }

    yield* Effect.forEach(
      ready,
      Effect.fn("release.pack.stagePackage")(function* (pkg: PublishablePackage) {
        mkdirSync(pkg.stageDir, { recursive: true });
        const pkgNodeModules = join(pkg.dir, "node_modules");
        const stageNodeModules = join(pkg.stageDir, "node_modules");
        if (existsSync(pkgNodeModules) && !lstatSync(stageNodeModules, { throwIfNoEntry: false })) {
          symlinkSync(pkgNodeModules, stageNodeModules, "dir");
        }
        if (pkg.name === "@takten/transform" && scenePkg && !compiledSet.has("@takten/scene")) {
          yield* compilePackage({
            pkg,
            allPackages,
            compiledSet,
            stageDir: paths.stageDir,
            excludePatterns: [join(pkg.dir, "src/authoring.ts")],
            tag: "bootstrap",
          });
          rewriteAllEmittedSpecifiers(join(pkg.stageDir, "dist"));
          bootstrappedTransform = true;
          return;
        }

        rmSync(join(pkg.stageDir, "dist"), { recursive: true, force: true });
        yield* compilePackage({
          pkg,
          allPackages,
          compiledSet,
          stageDir: paths.stageDir,
          tag: "full",
        });
        rewriteAllEmittedSpecifiers(join(pkg.stageDir, "dist"));
        const extraFiles = copyExtraAssets(pkg);
        const rewrittenBin = ensureExecutableBins(pkg);
        writeFileSync(join(pkg.stageDir, "LICENSE"), licenseText);
        const readmeSrc = join(pkg.dir, "README.md");
        if (!existsSync(readmeSrc)) {
          return yield* new ReleaseValidationError({ detail: `Missing README.md for ${pkg.name}` });
        }
        cpSync(readmeSrc, join(pkg.stageDir, "README.md"));
        const stagedManifest = buildStagedManifest(pkg, versionByName, extraFiles, rewrittenBin);
        writeFileSync(
          join(pkg.stageDir, "package.json"),
          `${JSON.stringify(stagedManifest, null, 2)}\n`,
        );
      }),
      { concurrency },
    );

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
  const packedPairs = yield* Effect.forEach(
    selectedPackages,
    (pkg) => packTarball(pkg, paths).pipe(Effect.map((packed) => [pkg.name, packed] as const)),
    { concurrency },
  );
  const packedResults = new Map(packedPairs);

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
  writeFileSync(paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  const sums = entries.map((e) => `${e.sha256}  ${e.tarball.split("/").at(-1)}`).join("\n");
  writeFileSync(join(paths.tarballsDir, "SHA256SUMS.txt"), `${sums}\n`);

  const totalBytes = entries.reduce((acc, e) => acc + e.bytes, 0);
  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  const displayOut = relative(REPO_ROOT, paths.tarballsDir);
  console.log(
    `Packed ${entries.length} package(s) into ${displayOut.startsWith("..") ? paths.tarballsDir : displayOut} ` +
      `(${(totalBytes / (1024 * 1024)).toFixed(2)} MB total) in ${elapsedSec}s.`,
  );
});

if (import.meta.main) {
  runPack(Bun.argv.slice(2)).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain);
}
