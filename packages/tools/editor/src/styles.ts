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
    const output = await transformAsync(text, {
      filename: path,
      babelrc: false,
      configFile: false,
      sourceMaps: "inline",
      parserOpts: { plugins: ["typescript", "jsx"] },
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
 * Compiles the StyleX styles of the editor. Nothing outside of `src` is touched: neither the engine nor the
 * project may use them.
 */
export function editorStyles(): { readonly plugin: BunPlugin; css(): Promise<string> } {
  const used = new Set<string>();
  return {
    plugin: {
      name: "editor-styles",
      setup(build) {
        build.onStart(() => used.clear());
        const inSrc = `^${SRC.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/.*\\.tsx?$`;
        build.onLoad({ filter: new RegExp(inSrc) }, async ({ path }) => {
          used.add(path);
          return {
            contents: (await compile(path)).code,
            loader: path.endsWith("x") ? "tsx" : "ts",
          };
        });
      },
    },
    /** Of everything in the last bundle. */
    async css() {
      // Their values end up in the styles, so the bundler drops these files before it loads them.
      for (const path of new Glob("**/*.stylex.ts").scanSync({ cwd: SRC, absolute: true })) {
        used.add(path);
      }
      const files = await Promise.all([...used].sort().map(compile));
      const rules = files.flatMap((file) => file.rules);
      return (
        (await Bun.file(RESET).text()) + stylex.processStylexRules(rules, { useLayers: false })
      );
    },
  };
}
