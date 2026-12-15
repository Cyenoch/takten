import { dirname, join } from "node:path";

interface Manifest {
  readonly name: string;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

const { workspaces }: { workspaces: string[] } = await Bun.file("package.json").json();
const manifests = new Set(
  workspaces.flatMap((pattern) => [...new Bun.Glob(`${pattern}/package.json`).scanSync()]),
);
const packages = await Promise.all(
  [...manifests].sort().map(async (file) => ({
    file,
    manifest: (await Bun.file(file).json()) as Manifest,
  })),
);
const names = new Set(packages.map(({ manifest }) => manifest.name));
const ts = new Bun.Transpiler({ loader: "ts" });
const tsx = new Bun.Transpiler({ loader: "tsx", tsconfig: { compilerOptions: { jsx: "react" } } });
const sources = new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");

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
    )
      continue;
    const isRuntime =
      source.startsWith("src/") && !/\.(?:test|spec|test-support|bench)\.[^.]+$/.test(source);
    const path = join(dir, source);
    const text = (await Bun.file(path).text()).replace(/^#![^\n]*/, "");
    const imports = (path.endsWith("x") ? tsx : ts).scanImports(text);
    for (const { path: specifier } of imports) {
      const name = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
      if (
        names.has(name) &&
        !declared.has(name) &&
        (isRuntime || !manifest.devDependencies?.[name])
      ) {
        const at = text.indexOf(specifier);
        const line = at === -1 ? "" : `:${text.slice(0, at).split("\n").length}`;
        const section = isRuntime ? "dependencies" : "devDependencies";
        process.stderr.write(
          `${path}${line} imports ${specifier}. Add ${name} to ${section} of ${file}.\n`,
        );
        process.exitCode = 1;
      }
    }
  }
}
