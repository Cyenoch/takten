// `@takten/procgen/documents`: for tools that build a project. Never part of a game.

/** The names in a file; none in one that is broken, whose errors its data kind reports. */
function namesIn(text: string): readonly string[] {
  try {
    const { names } = JSON.parse(text) as { readonly names?: unknown };
    return typeof names === "object" && names !== null ? Object.keys(names) : [];
  } catch {
    return [];
  }
}

/** Text of a `.d.ts` file that tells `WfcFiles.rules` the tile names of the project's `*.wfc.json` files, by path. */
export function wfcTypes(files: ReadonlyMap<string, string>): string {
  const members = [...files].map(([path, text]) => {
    const names = namesIn(text).map((name) => JSON.stringify(name));
    return `    ${JSON.stringify(path)}: ${names.join(" | ") || "never"};`;
  });
  return `// Generated from *.wfc.json; do not edit.
import "@takten/procgen/tilemap";

declare module "@takten/procgen/tilemap" {
  interface WfcNameMap {
${members.join("\n")}
  }
}
`;
}
