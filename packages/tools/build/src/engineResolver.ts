import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { enginePackages, resolveThree, toolPackageFolders, type Project } from "@takten/tools-host";

import type { BundleTarget } from "./bundle";
import { resolveBuildSibling } from "./sibling";

/** What games import the compiled scenes and prefabs from. */
export const DOCUMENTS = "@project/documents";

export const DOC_STUBS: {
  readonly documents: string;
  readonly prefabs: string;
  readonly presentation: string;
} = {
  presentation: "export const prepareVariants = undefined;",
  documents: `export const documents = {}; export const collisionInputs = {}; export const navigation3D = {}; export const names = {}; export const playedByCode = []; export * from "@project/prefabs";`,
  prefabs: `export const prefabFiles = {}; export const sceneEntities = {};`,
};

/** The file behind `@project/<name>`, which `BuildService.generate` writes. */
export const generatedModule = (project: Project, name: string): string =>
  join(project.root, ".takten", `${name}.ts`);

/** Bun AOT resolves virtual entrypoints relative to the physical package. */
export const generatedEntry = (project: Project, target?: BundleTarget): string =>
  join(target === "native" ? realpathSync(project.root) : project.root, ".takten", "main.ts");

export interface EngineResolverOptions {
  /** Keep `@takten/*` external so the imported bundle shares this process's module instances. */
  readonly external?: boolean;
  /** Collects resolved engine entry files when `external` is enabled. */
  readonly resolvedEngine?: Set<string>;
  /**
   * When true, `modules` is the sole authoritative source for `@project/*` and relative `.takten/*` imports;
   * missing modules fail immediately instead of falling back to stale files in `.takten/` on disk.
   */
  readonly strictModules?: boolean;
  /** Names in `modules` that are code of the tools, like the entry; every other `@project/*` module is the game's. */
  readonly toolModules?: ReadonlySet<string>;
  /** Additional tool-generated entry files (e.g. mini-game code subpackage entry wrappers). */
  readonly toolEntries?: ReadonlySet<string>;
  /** Whether `@takten/server` imports are permitted (true only for headless/tool bundles, false for client targets). */
  readonly allowServer?: boolean;
}

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

export interface EngineInputs {
  /** Real paths of the reachable engine TypeScript/TSX modules. */
  readonly sources: readonly string[];
  /** Real paths of any `.wasm` files imported by those engine modules. */
  readonly wasm: readonly string[];
}

const WASM_PATH = /\.wasm$/i;
const ENGINE_CODE_PATH = /\.[cm]?[jt]sx?$/;

/**
 * The engine's source files and `.wasm` assets that `roots` reach, with `roots`; not those of `import type`.
 * Read anew on every call: they are the engine of the bundle that imports them, see `loadAuthoring`.
 */
export function engineInputs(roots: Iterable<string>): EngineInputs {
  const packages = enginePackages("plugin");
  const seen = new Set<string>();
  const wasm = new Set<string>();
  const queue = [...roots].map((root) => realpathSync(root));
  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const transpiler = file.endsWith("x") ? transpilers.tsx : transpilers.ts;
    for (const imp of transpiler.scanImports(readFileSync(file, "utf8"))) {
      const isWasm = WASM_PATH.test(imp.path);
      const resolved = imp.path.startsWith("@takten/")
        ? (packages.get(imp.path) ??
          (isWasm ? Bun.resolveSync(imp.path, dirname(file)) : undefined))
        : /^\.\.?\//.test(imp.path) || isWasm
          ? Bun.resolveSync(imp.path, dirname(file))
          : undefined;
      if (resolved === undefined) continue;
      if (ENGINE_CODE_PATH.test(resolved) && !/\.d\.[cm]?ts$/.test(resolved)) {
        const real = realpathSync(resolved);
        if (!seen.has(real)) queue.push(real);
      } else if (isWasm || WASM_PATH.test(resolved)) {
        wasm.add(realpathSync(resolved));
      }
    }
  }
  return { sources: [...seen], wasm: [...wasm] };
}

/**
 * The engine's source files that `roots` reach, with them; not those of `import type`. Read anew on every call: they
 * are the engine of the bundle that imports them, see `loadAuthoring`.
 */
export function engineSourceInputs(roots: Iterable<string>): readonly string[] {
  return engineInputs(roots).sources;
}

/** `modules` has the text of `@project/<name>` that is used instead of the file; see `BundleOptions`. */
export function engineResolver(
  project: Project,
  modules: ReadonlyMap<string, string> = new Map(),
  {
    external = false,
    resolvedEngine,
    strictModules = false,
    toolModules = new Set(),
    toolEntries = new Set(),
    allowServer = false,
  }: EngineResolverOptions = {},
): Bun.BunPlugin {
  return {
    name: "engine-packages",
    setup(build) {
      const game = enginePackages("game");
      const tools = enginePackages("plugin");
      const runtimeEntry = realpathSync(resolveBuildSibling(import.meta.dir, "runtime/index.ts"));
      const ofTools = new Set([
        generatedEntry(project),
        ...toolEntries,
        ...[...toolModules].map((name) => generatedModule(project, name)),
      ]);
      const toolDirs = toolPackageFolders();
      const inToolPackage = (realPath: string): boolean =>
        !realPath.startsWith(`${realpathSync(join(import.meta.dir, "runtime"))}/`) &&
        toolDirs.some((dir) => realPath === dir || realPath.startsWith(`${dir}/`));
      const isToolsImporter = (importer: string): boolean => {
        if (ofTools.has(importer)) return true;
        if (!importer) return false;
        const real = existsSync(importer) ? realpathSync(importer) : importer;
        return inToolPackage(real);
      };
      build.onResolve({ filter: /^@takten\// }, ({ path, importer }) => {
        // The editor's page is code of the tools; games never import files from there, except `@takten/build/runtime`.
        const isTools = isToolsImporter(importer);
        if (
          !allowServer &&
          !external &&
          !isTools &&
          (path === "@takten/server" || path.startsWith("@takten/server/"))
        ) {
          throw new Error(
            `${importer}: "${path}" belongs to the server and cannot be part of a client game`,
          );
        }
        const file =
          path === "@takten/build/runtime" ? runtimeEntry : (isTools ? tools : game).get(path);
        if (file) {
          if (!external) return { path: file };
          const real = realpathSync(file);
          resolvedEngine?.add(real);
          return { path: real, external: true };
        }
        throw new Error(
          tools.has(path)
            ? `${importer}: "${path}" belongs to the tools and cannot be part of a game`
            : `${importer}: the engine has no package "${path}"`,
        );
      });
      build.onResolve({ filter: /^@project\// }, ({ path, importer }) => {
        const name = path.slice("@project/".length);
        const file = generatedModule(project, name);
        if (modules.has(name) || (!strictModules && existsSync(file))) return { path: file };
        throw new Error(`${importer}: no plugin in takten.json generates "${path}"`);
      });
      const engineDir = resolve(project.root, ".takten");
      const realEngineDir = join(realpathSync(project.root), ".takten");
      const engineStat = existsSync(realEngineDir) ? statSync(realEngineDir) : undefined;
      const isEngineDir = (dir: string): boolean => {
        if (dir === engineDir || dir === realEngineDir) return true;
        if (!engineStat || !existsSync(dir)) return false;
        const targetStat = statSync(dir);
        return targetStat.dev === engineStat.dev && targetStat.ino === engineStat.ino;
      };
      const resolveEngineRelative = (path: string, importer: string) => {
        if (!importer) return undefined;
        const resolved = resolve(dirname(importer), path);
        const dir = dirname(resolved);
        if (!isEngineDir(dir)) return undefined;
        const base = resolved.slice(dir.length + 1);
        if (base.endsWith(".d.ts")) return undefined;
        const name = base.replace(/\.[cm]?[jt]s$/i, "");
        if (modules.has(name)) return { path: generatedModule(project, name) };
        if (strictModules) {
          throw new Error(`${importer}: no plugin in takten.json generates "@project/${name}"`);
        }
        return undefined;
      };
      // Catch any relative path targeting `.takten/` or any module basename present in `modules` or `.takten/*.ts`
      // (including `././messages.js`, `../.takten/messages.ts`, etc.) without matching `node_modules/effect/dist/*.js`.
      const relativeNames = new Set<string>(modules.keys());
      if (strictModules && existsSync(engineDir)) {
        for (const entry of readdirSync(engineDir)) {
          if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
            relativeNames.add(entry.slice(0, -".ts".length));
          }
        }
      }
      build.onResolve({ filter: /^\.\.?\/(?:.*\/)?\.takten\//i }, ({ path, importer }) =>
        resolveEngineRelative(path, importer),
      );
      if (relativeNames.size > 0) {
        const escaped = [...relativeNames].map((name) =>
          name.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        );
        const relativeFilter = new RegExp(
          `^\\.\\.?\\/(?:.*\\/)?(?:${escaped.join("|")})(?:\\.[cm]?[jt]s)?$`,
          "i",
        );
        build.onResolve({ filter: relativeFilter }, ({ path, importer }) =>
          resolveEngineRelative(path, importer),
        );
      }
    },
  };
}

/**
 * Engine-owned singleton packages (`effect`, `pixi.js`, `three`) always resolve to the engine's canonical copy
 * so external projects can use them without installing them and never load or bundle a second instance.
 */
const ENGINE_SINGLETONS = /^(?:effect|pixi\.js|three)(?:\/.*)?$/;

let cachedCanonicalPixiPrefix: string | undefined;

function canonicalPixiPrefix(): string {
  if (cachedCanonicalPixiPrefix !== undefined) return cachedCanonicalPixiPrefix;
  cachedCanonicalPixiPrefix = `${realpathSync(dirname(Bun.resolveSync("pixi.js/package.json", import.meta.dir)))}/`;
  return cachedCanonicalPixiPrefix;
}

export interface ToolsEffectOptions {
  /** Whether Pixi and Three may be resolved (false for `native` desktop builds). Defaults to true. */
  readonly allowPixi?: boolean;
}

export function toolsEffect(
  external = false,
  { allowPixi = true }: ToolsEffectOptions = {},
): Bun.BunPlugin {
  return {
    name: "tools-effect",
    setup(build) {
      build.onResolve(
        { filter: allowPixi ? ENGINE_SINGLETONS : /^effect(?:\/.*)?$/ },
        ({ path }) => ({
          path: path.startsWith("three")
            ? resolveThree(path)
            : realpathSync(Bun.resolveSync(path, import.meta.dir)),
          ...(external && { external: true }),
        }),
      );
      if (!external && allowPixi) {
        const pixiPrefix = canonicalPixiPrefix();
        // `pixi.js/<subpath>` (`init.mjs`) can also be reached via relative imports inside `pixi.js` (e.g. `browserAll.mjs`);
        // routing `init.mjs` uniformly through `onResolve` keeps Bun's module header path deterministic across rebuilds.
        build.onResolve({ filter: /^\.\.?\/.*\/init\.mjs$/ }, ({ path, importer }) => {
          if (!importer || !importer.startsWith(pixiPrefix)) return undefined;
          return { path: realpathSync(Bun.resolveSync(path, dirname(importer))) };
        });
      }
    },
  };
}
