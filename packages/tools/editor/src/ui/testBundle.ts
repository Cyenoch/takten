import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BunPlugin } from "bun";

import { editorStyles } from "../styles";
import { withBootTestDom } from "./testDomHarness";

export const EDITOR_TEST_BUILD_TIMEOUT_MS = 30_000;

export interface CompiledEditorTestModule<T> {
  readonly mods: T;
  readonly css: string;
}

export interface CompileEditorTestModuleOptions {
  readonly code: string;
  readonly resolveFrom: string;
  readonly tsx?: boolean;
  readonly ssrStore?: boolean;
  readonly plugins?: readonly BunPlugin[];
}

const EDITOR_TEST_EXTERNALS =
  /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*|monaco-editor(?:\/.*)?|launch-editor)$/;

const ssrStoreSupport: BunPlugin = {
  name: "editor-test-ssr-store-snapshot",
  setup(build) {
    build.onLoad({ filter: /[\\/]client[\\/]store\.ts$/ }, async ({ path }) => {
      const text = await Bun.file(path).text();
      return {
        contents: text.replace(
          "useSyncExternalStore(store.subscribe, () => select(store.state))",
          "useSyncExternalStore(store.subscribe, () => select(store.state), () => select(store.state))",
        ),
        loader: "ts",
      };
    });
  },
};

let sharedRootPromise: Promise<string> | null = null;
let buildSeq = 0;
const moduleCache = new Map<string, Promise<CompiledEditorTestModule<unknown>>>();

function getSharedTempRoot(): Promise<string> {
  if (!sharedRootPromise) {
    sharedRootPromise = mkdtemp(join(tmpdir(), "takten-editor-test-bundle-")).then((dir) => {
      process.once("exit", () => {
        rmSync(dir, { recursive: true, force: true });
      });
      return dir;
    });
  }
  return sharedRootPromise;
}

async function buildEditorTestModule<T>(
  options: CompileEditorTestModuleOptions,
): Promise<CompiledEditorTestModule<T>> {
  const rootDir = await getSharedTempRoot();
  const buildDir = await mkdtemp(join(rootDir, `mod-${++buildSeq}-`));
  const entry = join(buildDir, options.tsx ? "entry.tsx" : "entry.ts");
  await Bun.write(entry, options.code);

  const styles = editorStyles();
  const resolveExternal: BunPlugin = {
    name: "resolve-editor-test-externals",
    setup(build) {
      build.onResolve({ filter: EDITOR_TEST_EXTERNALS }, (args) => ({
        path: Bun.resolveSync(args.path, options.resolveFrom),
        external: true,
      }));
    },
  };

  const plugins: BunPlugin[] = [
    ...(options.plugins ?? []),
    ...(options.ssrStore ? [ssrStoreSupport] : []),
    resolveExternal,
    styles.plugin,
  ];

  const built = await Bun.build({
    entrypoints: [entry],
    outdir: buildDir,
    naming: "bundle.mjs",
    target: "bun",
    plugins,
  });
  if (!built.success) {
    throw new Error(built.logs.map((l) => l.message).join("\n"));
  }
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) {
    throw new Error("missing compiled editor test bundle entry");
  }
  const mods = (await withBootTestDom(() => import(outFile))) as T;
  return { mods, css: await styles.css() };
}

/**
 * Compiles an editor test entry module with StyleX + workspace externals,
 * caching deduplicated builds per entry code/options for the test process lifetime.
 */
export function compileEditorTestModule<T>(
  options: CompileEditorTestModuleOptions,
): Promise<CompiledEditorTestModule<T>> {
  if (options.plugins && options.plugins.length > 0) {
    return buildEditorTestModule<T>(options);
  }
  const key = `${options.resolveFrom}\0${options.tsx ? "1" : "0"}\0${options.ssrStore ? "1" : "0"}\0${options.code}`;
  let cached = moduleCache.get(key);
  if (!cached) {
    cached = buildEditorTestModule<T>(options).catch((error) => {
      moduleCache.delete(key);
      throw error;
    });
    moduleCache.set(key, cached);
  }
  return cached as Promise<CompiledEditorTestModule<T>>;
}
