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
  readonly path: string;
  readonly isRuntime: boolean;
  readonly declared: ReadonlySet<string>;
  readonly devDependencies: Readonly<Record<string, string>> | undefined;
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

  const names = new Set(packages.map(({ manifest }) => manifest.name));
  const ts = new Bun.Transpiler({ loader: "ts" });
  const tsx = new Bun.Transpiler({
    loader: "tsx",
    tsconfig: { compilerOptions: { jsx: "react" } },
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
    for (const source of [...sources.scanSync({ cwd: dir })].sort()) {
      if (
        /(?:^|\/)(?:node_modules|dist|vendor|fixtures)\//.test(source) ||
        /\.d\.[cm]?ts$/.test(source)
      ) {
        continue;
      }
      const isRuntime =
        source.startsWith("src/") && !/\.(?:test|spec|test-support|bench)\.[^.]+$/.test(source);
      tasks.push({
        file,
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
          const imports = (task.path.endsWith("x") ? tsx : ts).scanImports(text);
          const violations: string[] = [];
          for (const { path: specifier } of imports) {
            const name = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
            if (
              names.has(name) &&
              !task.declared.has(name) &&
              (task.isRuntime || !task.devDependencies?.[name])
            ) {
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
