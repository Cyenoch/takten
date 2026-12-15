import { join } from "node:path";
import { definePlugin, type Project } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";

import { AuditServiceKey } from "../audit";
import { compileProjectI18n } from "../i18n";

export const name = "messages";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));

export const Config = Schema.Struct({
  /** Messages whose keys are put together at runtime, e.g. `["item.*"]`. They never count as unused. */
  used: Schema.Array(nonEmpty).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

/** Whether a source has the key as a string of its own, and not only as the name of a property, as catalogs do. */
function usesKey(source: string, key: string): boolean {
  for (let at = source.indexOf(key); at !== -1; at = source.indexOf(key, at + 1)) {
    const quote = source.charAt(at - 1);
    const end = at + key.length;
    if (!/["'`]/.test(quote) || source.charAt(end) !== quote) continue;
    const isName = /^\s*:/.test(source.slice(end + 1, end + 100));
    // `open ? "menu.close" : "menu.open"` and `case "menu.open":`
    if (!isName || /(?:\?|\bcase)\s*$/.test(source.slice(Math.max(0, at - 100), at - 1))) {
      return true;
    }
  }
  return false;
}

/** Extracts all RFC 4180 CSV cell values so unquoted message keys in tables count as used. */
function csvCellsContain(source: string): ReadonlySet<string> {
  const values = new Set<string>();
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === "," || ch === "\n" || ch === "\r") {
      if (field !== "") values.add(field);
      field = "";
      if (ch === "\r" && source[i + 1] === "\n") i++;
    } else {
      field += ch;
    }
  }
  if (field !== "") values.add(field);
  return values;
}

async function unusedKeys({ root }: Project, keys: readonly string[]): Promise<string[]> {
  let unused = [...keys];
  for (const path of new Bun.Glob("**/*.{ts,tsx,js,mjs,json,csv,scene,prefab}").scanSync({
    cwd: root,
  })) {
    if (/(?:^|[/\\])(?:node_modules|dist|\.takten)[/\\]/.test(path)) continue;
    if (path.endsWith(".messages")) continue;
    const source = await Bun.file(join(root, path)).text();
    if (path.endsWith(".csv")) {
      const cells = csvCellsContain(source);
      unused = unused.filter((key) => !cells.has(key));
    } else {
      unused = unused.filter((key) => !usesKey(source, key));
    }
  }
  return unused;
}

export const messagesPlugin = definePlugin({
  name,
  Config,
  requires: [AuditServiceKey],
  layer: ({ used }) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const audit = yield* AuditServiceKey;
        yield* audit.check(
          "unused-messages",
          async ({ project }) => {
            const compiled = await compileProjectI18n(project, "dev");
            if (!compiled) {
              throw new Error(
                '[messages] configure "i18n" in takten.json to use @takten/build/messages',
              );
            }
            const keys = Object.keys(compiled.contract);
            const globs = used.map((pattern) => new Bun.Glob(pattern));
            const candidates = keys.filter((key) => !globs.some((glob) => glob.match(key)));
            return (await unusedKeys(project, candidates)).map((key) => ({
              severity: "warning" as const,
              message: `${compiled.sourceFile}: no source, scene or data file uses the message "${key}"; list keys that are put together at runtime in "used"`,
            }));
          },
          name,
        );
      }),
    ),
});

export default messagesPlugin;
