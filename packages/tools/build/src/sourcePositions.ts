import { SourceMap } from "node:module";
import { relative, resolve } from "node:path";

/** `http://localhost:1234/code/main-abc.js:12:34`. */
const POSITION = /[^\s()@]*\/([\w.-]+\.js):(\d+):(\d+)/g;
const INLINE_MAP =
  /\/\/# sourceMappingURL=data:application\/json[^,]*;base64,([A-Za-z0-9+/=]+)\s*$/;

/**
 * Replaces positions in bundled scripts, which have their source maps inside, by those in the sources, e.g.
 * `src/main.ts:12:5`. Paths in `root` are relative to it.
 */
export function sourcePositions(
  scripts: ReadonlyMap<string, Blob>,
  root: string,
): (text: string) => Promise<string> {
  const maps = new Map<string, SourceMap | undefined>();
  const load = async (name: string) => {
    const inline = INLINE_MAP.exec((await scripts.get(name)?.text()) ?? "")?.[1];
    if (inline === undefined) return undefined;
    return new SourceMap(JSON.parse(Buffer.from(inline, "base64").toString()));
  };
  return async (text) => {
    for (const [, name = ""] of text.matchAll(POSITION)) {
      if (!maps.has(name)) maps.set(name, await load(name));
    }
    return text.replace(POSITION, (position, name: string, line: string, column: string) => {
      // Engines count from 1, source maps from 0.
      const found = maps.get(name)?.findEntry(Number(line) - 1, Number(column) - 1);
      if (!found || !("originalSource" in found)) return position;
      // Bun writes them relative to the folder it runs in.
      const source = resolve(found.originalSource);
      const inside = relative(root, source);
      const file = inside.startsWith("..") ? source : inside;
      return `${file}:${found.originalLine + 1}:${found.originalColumn + 1}`;
    });
  };
}
