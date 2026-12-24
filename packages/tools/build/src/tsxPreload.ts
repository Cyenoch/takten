import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

type TsxAutoReactiveTransformFn = (
  source: string,
  filename: string,
  options?: { readonly assumeTaktenJsxRuntime?: boolean },
) => { readonly code: string; readonly changed: boolean };

const PRELOAD_GUARD = Symbol.for("@takten/build/tsx-preload");
const TSX_FILE_RE = /\.[jt]sx$/i;
const JSX_FILE_RE = /\.jsx$/i;
const SKIP_DIR_RE = /(?:^|[/\\])(?:node_modules|\.takten)[/\\]/;

// Non-literal module URL so consuming-project `tsc` does not pull `@babel/*` or `@takten/tools-host`.
const TRANSFORM_MODULE_URL = new URL(
  existsSync(new URL("./tsxAutoReactiveTransform.ts", import.meta.url))
    ? "./tsxAutoReactiveTransform.ts"
    : "./tsxAutoReactiveTransform.js",
  import.meta.url,
).href;

let cachedTransform: Promise<TsxAutoReactiveTransformFn> | undefined;

function loadTransform(): Promise<TsxAutoReactiveTransformFn> {
  cachedTransform ??= import(TRANSFORM_MODULE_URL).then(
    (mod) =>
      (mod as { readonly transformTsxAutoReactive: TsxAutoReactiveTransformFn })
        .transformTsxAutoReactive,
  );
  return cachedTransform;
}

function safeRealpath(path: string): string {
  try {
    return existsSync(path) ? realpathSync(path) : resolve(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Registers the Bun runtime/test plugin that applies Takten's compile-time TSX auto-reactive
 * transform to `.tsx` and `.jsx` modules. Idempotent across repeated imports and calls.
 */
export function registerTsxPreload(): boolean {
  const registry = globalThis as Record<symbol, unknown>;
  if (registry[PRELOAD_GUARD] === true) {
    return false;
  }
  registry[PRELOAD_GUARD] = true;

  Bun.plugin({
    name: "takten-tsx-auto-reactive-preload",
    setup(build) {
      build.onLoad({ filter: TSX_FILE_RE }, async ({ path, loader }) => {
        const targetLoader = loader ?? (JSX_FILE_RE.test(path) ? "jsx" : "tsx");
        const rawBytes = await Bun.file(path).bytes();
        const realPath = safeRealpath(path);
        if (SKIP_DIR_RE.test(path) || SKIP_DIR_RE.test(realPath)) {
          return { contents: rawBytes, loader: targetLoader };
        }

        const sourceText = new TextDecoder().decode(rawBytes);
        if (!sourceText.includes("<") && !sourceText.includes("iconPath")) {
          return { contents: rawBytes, loader: targetLoader };
        }

        const transformTsxAutoReactive = await loadTransform();
        const result = transformTsxAutoReactive(sourceText, realPath, {
          assumeTaktenJsxRuntime: true,
        });
        return {
          contents: result.changed ? result.code : rawBytes,
          loader: targetLoader,
        };
      });
    },
  });

  return true;
}

registerTsxPreload();
