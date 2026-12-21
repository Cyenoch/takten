import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { BunRuntime } from "@effect/platform-bun";
import { Effect } from "effect";

interface Manifest {
  readonly name: string;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

interface WorkspaceSourceTask {
  readonly file: string;
  readonly packageName: string;
  readonly path: string;
  readonly isRuntime: boolean;
  readonly declared: ReadonlySet<string>;
  readonly devDependencies: Readonly<Record<string, string>> | undefined;
}

/**
 * Toolchain-injected external modules that are provided by a host runtime rather than installed
 * via package.json (strictly scoped by package name).
 */
const ALLOWED_INJECTED_EXTERNALS: Readonly<Record<string, ReadonlySet<string>>> = {
  "@takten/desktop": new Set(["electrobun"]),
};

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function packageNameFromSpecifier(specifier: string): string | undefined {
  if (
    specifier === "" ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#") ||
    specifier === "bun" ||
    specifier.startsWith("bun:") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("@project/") ||
    URL_SCHEME.test(specifier) ||
    isBuiltin(specifier)
  ) {
    return undefined;
  }
  const parts = specifier.split("/");
  if (specifier.startsWith("@")) {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : undefined;
  }
  return parts[0];
}

const FILE_CONCURRENCY = 32;

const checkWorkspaceImports = Effect.fn("scripts.checkWorkspaceImports")(function* () {
  const { workspaces } = yield* Effect.promise(
    () => Bun.file("package.json").json() as Promise<{ readonly workspaces: readonly string[] }>,
  );
  const manifestPaths = [
    ...new Set(
      workspaces.flatMap((pattern) => [...new Bun.Glob(`${pattern}/package.json`).scanSync()]),
    ),
  ].sort();

  const packages = yield* Effect.forEach(
    manifestPaths,
    (file) =>
      Effect.promise(() => Bun.file(file).json() as Promise<Manifest>).pipe(
        Effect.map((manifest) => ({ file, manifest })),
      ),
    { concurrency: FILE_CONCURRENCY },
  );

  const ts = new Bun.Transpiler({ loader: "ts" });
  const tsxTakten = new Bun.Transpiler({
    loader: "tsx",
    tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "@takten/ui" } },
  });
  const tsxReact = new Bun.Transpiler({
    loader: "tsx",
    tsconfig: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "react" } },
  });
  const sources = new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");

  const tasks: WorkspaceSourceTask[] = [];
  for (const { file, manifest } of packages) {
    const declared = new Set([
      manifest.name,
      ...Object.keys({
        ...manifest.dependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      }),
    ]);
    const dir = dirname(file);
    const hasNestedPackageJson = (source: string): boolean => {
      let cur = dirname(source);
      while (cur !== "." && cur !== "") {
        if (existsSync(join(dir, cur, "package.json"))) return true;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      return false;
    };
    for (const source of [...sources.scanSync({ cwd: dir })].sort()) {
      if (
        /(?:^|\/)(?:node_modules|dist|vendor|fixtures)\//.test(source) ||
        /\.d\.[cm]?ts$/.test(source) ||
        hasNestedPackageJson(source)
      ) {
        continue;
      }
      const isRuntime =
        source.startsWith("src/") && !/\.(?:test|spec|test-support|bench)\.[^.]+$/.test(source);
      tasks.push({
        file,
        packageName: manifest.name,
        path: join(dir, source),
        isRuntime,
        declared,
        devDependencies: manifest.devDependencies,
      });
    }
  }

  // Scan files concurrently while preserving deterministic diagnostic ordering.
  const nestedViolations = yield* Effect.forEach(
    tasks,
    (task) =>
      Effect.promise(() => Bun.file(task.path).text()).pipe(
        Effect.map((rawText) => {
          const text = rawText.replace(/^#![^\n]*/, "");
          const usesReactJsx = task.declared.has("react") || Boolean(task.devDependencies?.react);
          const transpiler = task.path.endsWith("x") ? (usesReactJsx ? tsxReact : tsxTakten) : ts;
          const imports = transpiler.scanImports(text);
          const violations: string[] = [];
          for (const { kind, path: specifier } of imports) {
            // Bun's TSX scanner always synthesizes a `require-call` to `"react"` for JSX even when
            // `jsxImportSource` is `@takten/ui`; skip that synthetic entry unless source calls `require("react")`.
            if (
              task.path.endsWith("x") &&
              !usesReactJsx &&
              kind === "require-call" &&
              specifier === "react" &&
              !/\brequire\s*\(\s*["']react["']\s*\)/.test(text)
            ) {
              continue;
            }
            const name = packageNameFromSpecifier(specifier);
            if (name === undefined) continue;
            if (ALLOWED_INJECTED_EXTERNALS[task.packageName]?.has(name)) continue;
            if (!task.declared.has(name) && (task.isRuntime || !task.devDependencies?.[name])) {
              const at = text.indexOf(specifier);
              const line = at === -1 ? "" : `:${text.slice(0, at).split("\n").length}`;
              const section = task.isRuntime ? "dependencies" : "devDependencies";
              violations.push(
                `${task.path}${line} imports ${specifier}. Add ${name} to ${section} of ${task.file}.\n`,
              );
            }
          }
          return violations;
        }),
      ),
    { concurrency: FILE_CONCURRENCY },
  );

  let failed = false;
  for (const list of nestedViolations) {
    for (const msg of list) {
      process.stderr.write(msg);
      failed = true;
    }
  }
  if (failed) {
    process.exitCode = 1;
  }
});

BunRuntime.runMain(checkWorkspaceImports());
