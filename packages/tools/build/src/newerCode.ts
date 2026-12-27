import { SourceMap } from "node:module";
import { join, resolve } from "node:path";
import { problemFile } from "@takten/tools-host";
import { transform, type Loader } from "esbuild";

import type { BuildOutput, CheckResult } from "./build";

/**
 * The JavaScript library that the oldest clients have: iOS 15.5, Chrome 94, Firefox 93 and WeChat's base library 2.25.3.
 * "Oldest clients" in the README of `@takten/cli` says where that comes from.
 */
export const GAME_LIBRARY = "ES2022";

// What those clients lack, by MDN's compatibility data of 2026-11-26. Names that other things often have are left out,
// such as `with`, `union`, `transfer` and `toHex`; in TypeScript the compiler finds them.
const FUNCTIONS =
  "Array.fromAsync Atomics.pause Atomics.waitAsync Error.isError Intl.Segmenter Intl.supportedValuesOf Iterator.from " +
  "JSON.rawJSON Map.groupBy Math.f16round Math.sumPrecise Object.groupBy Promise.try Promise.withResolvers RegExp.escape " +
  "structuredClone Uint8Array.fromBase64 Uint8Array.fromHex";
const CLASSES = "AsyncDisposableStack DisposableStack Float16Array SuppressedError Temporal";
const METHODS =
  "findLast findLastIndex getFloat16 isDisjointFrom isSubsetOf isSupersetOf isWellFormed setFloat16 setFromBase64 " +
  "setFromHex symmetricDifference toReversed toSorted toSpliced toWellFormed transferToFixedLength";

const TYPED = /\.[cm]?tsx?$/;
const oneOf = (names: string) => names.replaceAll(".", "\\.").replaceAll(" ", "|");
const NEWER = new RegExp(
  [
    `(?<![\\w$.])(?<global>${oneOf(FUNCTIONS)})\\(`,
    `(?<![\\w$.])(?<type>${oneOf(CLASSES)})\\b(?=[.(])`,
    `\\.(?<method>${oneOf(METHODS)})\\(`,
    String.raw`(?<lookbehind>\(\?<[=!])`,
    String.raw`\b(?<block>static\s*\{)`,
  ].join("|"),
  "g",
);

/** Whether a file asks first if the client has it, or has something of its own by that name. */
async function isOwnOrAsked(file: string, name: string): Promise<boolean> {
  const loader: Loader = file.endsWith(".tsx") ? "tsx" : TYPED.test(file) ? "ts" : "jsx";
  const text = await Bun.file(file).text();
  // Without comments.
  const { code } = await transform(text, { loader, minifyWhitespace: true, charset: "utf8" });
  const last = name.split(".").at(-1) ?? name;
  // A function with that name is no method.
  const defined = new RegExp(`(?<!function |[.\\w$])${last}\\([^()]*\\)\\{`);
  const asked = new RegExp(`(?:typeof |\\.)${last}\\b(?![(.])|(["'\`])${last}\\1`);
  return defined.test(code) || asked.test(code);
}

/** Code in the scripts of a build that stops the game on the oldest clients. */
export async function newerCode({ project, dir, sourceMaps }: BuildOutput): Promise<CheckResult[]> {
  const found = new Map<string, CheckResult>();
  for (const [path, map] of Object.entries(sourceMaps)) {
    const lines = (await Bun.file(join(dir, path)).text()).split("\n");
    let positions: SourceMap | undefined;
    for (const [index, line] of lines.entries()) {
      for (const match of line.matchAll(NEWER)) {
        const { global, type, method, lookbehind } = match.groups ?? {};
        const name = global ?? type ?? method;
        // Bun's binary loader emits this feature check outside the source map.
        // Its ES fallback follows the guarded return, sometimes on the next line.
        if (
          global === "Uint8Array.fromBase64" &&
          /\bif\s*\(Uint8Array\.fromBase64\)\s*return\s+$/.test(
            (lines[index - 1] ?? "") + "\n" + line.slice(0, match.index),
          )
        )
          continue;
        positions ??= new SourceMap(JSON.parse(map));
        const at = positions.findEntry(index, match.index + match[0].length - 1);
        if (!("originalSource" in at)) {
          throw new Error(`[build] the source map of ${path} does not cover "${match[0]}"`);
        }
        // Bun writes them relative to the folder it runs in.
        const file = resolve(at.originalSource);
        const isTyped = TYPED.test(file);
        // The compiler knows whose method it is.
        if (method !== undefined && isTyped) continue;
        if (name !== undefined && (await isOwnOrAsked(file, name))) continue;
        const what =
          name ??
          (lookbehind === undefined
            ? "a static block of a class"
            : "a lookbehind in a regular expression");
        const place = { file: problemFile(project, file), line: at.originalLine + 1 };
        found.set(`${place.file}:${place.line} ${what}`, {
          severity: "error",
          ...place,
          message: `${what} is too new: games run from iOS 15.5 and Chrome 94 on`,
          fix: isTyped
            ? "write it in another way"
            : "use another version of the package, or another package",
        });
      }
    }
  }
  return [...found.values()];
}
