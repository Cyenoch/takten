import { dirname, join } from "node:path";
import { transformAsync } from "@babel/core";
import stylex, { type Rule } from "@stylexjs/babel-plugin";
import { Glob, type BunPlugin } from "bun";

const SRC = import.meta.dir;
const RESET = join(SRC, "ui/reset.css");

interface Compiled {
  readonly text: string;
  readonly code: string;
  readonly rules: readonly Rule[];
}

/** By path, so that a rebuild only compiles what changed. */
const compiled = new Map<string, Compiled>();

async function compile(path: string): Promise<Compiled> {
  const text = await Bun.file(path).text();
  const known = compiled.get(path);
  if (known?.text === text) return known;
  let result: Compiled = { text, code: text, rules: [] };
  if (text.includes("@stylexjs/stylex")) {
    const parserPlugins: ("typescript" | "jsx")[] =
      path.endsWith(".ts") || path.endsWith(".tsx")
        ? ["typescript", "jsx"]
        : path.endsWith(".jsx")
          ? ["jsx"]
          : [];
    const output = await transformAsync(text, {
      filename: path,
      babelrc: false,
      configFile: false,
      sourceMaps: "inline",
      parserOpts: { plugins: parserPlugins },
      plugins: [
        stylex.withOptions({
          dev: false,
          unstable_moduleResolution: { type: "commonJS", rootDir: dirname(SRC) },
        }),
      ],
    });
    const metadata = output?.metadata as { readonly stylex?: readonly Rule[] } | undefined;
    result = { text, code: output?.code ?? "", rules: metadata?.stylex ?? [] };
  }
  compiled.set(path, result);
  return result;
}

/**
 * Compile the editor UI and, when supplied, the host page that uses its components.
 */
export function editorStyles(host?: { src: string; reset: string }): {
  readonly plugin: BunPlugin;
  css(): Promise<string>;
} {
  const used = new Set<string>();
  return {
    plugin: {
      name: "editor-styles",
      setup(build) {
        build.onStart(() => used.clear());
        const roots = host ? [SRC, host.src] : [SRC];
        const pattern = roots.map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
        const inSrc = `^(${pattern})/.*\\.[jt]sx?$`;
        build.onLoad({ filter: new RegExp(inSrc) }, async ({ path }) => {
          if (path.endsWith(".d.ts")) return undefined;
          used.add(path);
          const loader = path.endsWith(".tsx")
            ? "tsx"
            : path.endsWith(".jsx")
              ? "jsx"
              : path.endsWith(".ts")
                ? "ts"
                : "js";
          const compiledFile = await compile(path);
          // Bun.build's `jsx` option overrides per-file tsconfig in Bun 1.5; keep editor sources on
          // React while game code in the same bundle continues to use @takten/ui's JSX runtime.
          const hasPragma = /@jsxImportSource\s+\S+|@jsx\s+\S+/.test(compiledFile.text);
          const contents =
            (loader === "tsx" || loader === "jsx") && !hasPragma
              ? `/** @jsxImportSource react */\n${compiledFile.code}`
              : compiledFile.code;
          return {
            contents,
            loader,
          };
        });
      },
    },
    /** Of everything in the last bundle. */
    async css() {
      // Their values end up in the styles, so the bundler drops these files before it loads them.
      for (const path of new Glob("**/*.stylex.{ts,js}").scanSync({ cwd: SRC, absolute: true })) {
        used.add(path);
      }
      const files = await Promise.all([...used].sort().map(compile));
      const rules = files.flatMap((file) => file.rules);
      return (
        (await Bun.file(host?.reset ?? RESET).text()) +
        (used.has(join(SRC, "plugins/particles/vfxGraph.tsx"))
          ? await Bun.file(import.meta.resolveSync("@xyflow/react/style.css")).text()
          : "") +
        stylex.processStylexRules(rules, { useLayers: false })
      );
    },
  };
}
