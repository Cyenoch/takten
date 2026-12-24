import { join, posix } from "node:path";
import { originalPositionFor, TraceMap } from "@jridgewell/trace-mapping";
import { Effect, FileSystem } from "effect";

import { errorMessage, ReleaseError } from "./errors";
import type { Manifest } from "./manifest";

interface Position {
  /** With the folder or URL in front. */
  readonly start: number;
  readonly end: number;
  readonly script: string;
  readonly line: number;
  readonly column: number;
}

/** A path with spaces, where what is in front of it in a stack or a JSON text says where it begins. */
const SPACED =
  /(?:^(?:\s*at (?:async )?)?|[(@"'`])((?:[a-z][a-z+.-]*:\/\/)?(?:\/|\/?[a-z]:[\\/])[^()@"'`:]*)$/i;

/** Where the folder or URL starts that ends with the slash before `end`. Other text can be right in front of it. */
function folderStart(text: string, from: number, end: number): number {
  let start = end;
  while (start > from && /[^\s()@=,;|"'`<>[\]{}]/.test(text[start - 1] as string)) start--;
  const front = text.slice(start, end);
  if (!/[\\/]$/.test(front)) return end;
  let scheme = front.lastIndexOf("://");
  if (scheme >= 0) {
    while (scheme > 0 && /[a-z]/i.test(front[scheme - 1] as string)) scheme--;
    return start + scheme;
  }
  const drive = /(?<![a-z])[a-z]:[\\/][^:]*$/i.exec(front);
  if (drive) return start + drive.index;
  const folder = start + front.lastIndexOf(":") + 1;
  if (text[folder] === "/") return folder;
  // With the last character of the position before, if that is on the same line: the line does not begin after it.
  const between = text.slice(Math.max(from - 1, 0), end);
  const spaced = SPACED.exec(between.slice(between.lastIndexOf("\n") + 1));
  return spaced ? end - (spaced[1] as string).length : folder;
}

/** Line ends that are written as `\n`, as in a log that is JSON, become real ones. All places stay the same. */
const withLineEnds = (text: string): string =>
  text.replace(
    /(?<![a-z])[a-z]:\\(?!\\)[^"\n:]*|\\([^])/gi,
    // The first is a Windows path that is not escaped.
    (found, escaped?: string) => (escaped && "nrt".includes(escaped) ? "\n\n" : found),
  );

/**
 * Finds `game.js:1:2345`, with any folder or URL in front and a query after the name. What is in front is read backwards
 * from there: one expression for all of it takes minutes for a long text without spaces.
 */
function positionsIn(text: string, scripts: readonly string[]): Position[] {
  const found: Position[] = [];
  let last = 0;
  for (const match of text.matchAll(/\.js(?:\?[^\s():?]*)?:(\d+):(\d+)/g)) {
    let name = match.index;
    while (name > last && /[\w.-]/.test(text[name - 1] as string)) name--;
    if (name === match.index) continue;
    const start = folderStart(text, last, name);
    last = match.index + match[0].length;
    const fullPath = text.slice(start, match.index + ".js".length).replace(/\\+/g, "/");
    let script = scripts.find((key) => fullPath === key || fullPath.endsWith(`/${key}`));
    if (script === undefined) {
      const basename = posix.basename(fullPath);
      const candidates = scripts.filter((key) => posix.basename(key) === basename);
      if (candidates.length !== 1) continue;
      script = candidates[0]!;
    }
    found.push({ start, end: last, script, line: Number(match[1]), column: Number(match[2]) });
  }
  return found;
}

export interface Symbolicated {
  readonly text: string;
  /** Positions that were found in a source file. */
  readonly resolved: number;
}

/**
 * Replaces positions in minified scripts by `file:line:column` of the sources, in an error message, a stack or a whole
 * log. Positions of other scripts, e.g. of the host, stay as they are.
 */
export const symbolicate: (
  archive: string,
  manifest: Manifest,
  text: string,
) => Effect.Effect<Symbolicated, ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.symbolicate",
)(function* (archive: string, manifest: Manifest, text: string) {
  const fs = yield* FileSystem.FileSystem;
  const maps = new Map<string, TraceMap>();
  // Match the most specific path before considering a bare filename shared by several packages.
  const scripts = Object.keys(manifest.maps).sort((a, b) => b.length - a.length);
  const positions = positionsIn(withLineEnds(text), scripts);
  for (const { script } of positions) {
    if (maps.has(script)) continue;
    const file = manifest.maps[script]!;
    const mapPath = join(archive, file);
    const raw = yield* fs
      .readFileString(mapPath)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({ reason: `cannot read ${mapPath}: ${errorMessage(cause)}`, cause }),
        ),
      );
    const traceMap = yield* Effect.try({
      try: () => new TraceMap(raw),
      catch: (cause) =>
        new ReleaseError({ reason: `cannot read ${mapPath}: ${errorMessage(cause)}`, cause }),
    });
    maps.set(script, traceMap);
  }
  let resolved = 0;
  let result = "";
  let done = 0;
  for (const { start, end, script, line, column } of positions) {
    const map = maps.get(script);
    if (!map) continue;
    // Engines count columns from 1, source maps from 0.
    const at = originalPositionFor(map, { line, column: column - 1 });
    if (at.source === null) continue;
    resolved++;
    const name = at.name === null ? "" : ` [${at.name}]`;
    result += `${text.slice(done, start)}${at.source}:${at.line}:${at.column + 1}${name}`;
    done = end;
  }
  return { text: result + text.slice(done), resolved };
});
