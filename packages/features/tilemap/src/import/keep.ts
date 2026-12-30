import { DataError, DataReader } from "@takten/assets";

import { hashString } from "@takten/math";
import { canonicalJson } from "../json";
import { EMPTY, formatCell, parseCell } from "../cell";
import { readPattern } from "../edit";
import { readTileSet } from "../readTileset";
import { hasTile } from "../tileset";
import type { PatternDef, RuleSetDef, TileDef, TileSetDef, TileSetImport } from "../tilesetDef";
import type { IssueList } from "./builder";

/** What somebody sets in the editor, and the import therefore never does. */
interface EditorOwned {
  readonly parts: readonly (keyof TileSetDef)[];
  readonly tile: readonly (keyof TileDef)[];
}

/** Neither Tiled nor LDtk knows these. */
const ALWAYS_OWNED: EditorOwned = {
  parts: ["occlusion", "areas", "patterns"],
  tile: ["tint", "zIndex", "ySortOffset", "occlusion", "area"],
};

export const ownership: Record<TileSetImport["format"], EditorOwned> = {
  tiled: {
    parts: [...ALWAYS_OWNED.parts, "rules"],
    tile: [...ALWAYS_OWNED.tile, "size", "alternatives"],
  },
  ldtk: {
    parts: [...ALWAYS_OWNED.parts, "terrains"],
    tile: [...ALWAYS_OWNED.tile, "size", "collision", "weight", "animation", "terrain"],
  },
};
type Json = Record<string, unknown>;

/** Fingerprint precisely the part of the normalized document that reimport will rebuild. */
export function sourceFingerprint(
  def: TileSetDef,
  origin: Omit<TileSetImport, "baseline">,
): number {
  const { imported: _, collision: _layers, ...rest } = def;
  const out = structuredClone(rest) as unknown as Json;
  const owned = ownership[origin.format];
  for (const part of owned.parts) delete out[part];
  for (const { path } of editsOf(def, owned, (id) =>
    origin.markers.includes(id) ? "solid" : undefined,
  )) {
    if (path[0] !== "sources") continue;
    removeAt(out, path);
    if (path.length === 6 && Object.keys(objectAt(out, path.slice(0, 5))).length === 0)
      removeAt(out, path.slice(0, 5));
  }
  for (const [id, source] of Object.entries(out.sources as Record<string, Json>)) {
    if (origin.localTextures.includes(Number(id))) delete source.texture;
    for (const key of Object.keys(source.tiles ?? {}))
      dropEmpty(out, ["sources", id, "tiles", key]);
  }
  return hashString(canonicalJson(out));
}

/** Something that was set in the editor: where, and what to call the place. */
interface Edit {
  readonly path: readonly string[];
  readonly value: unknown;
  readonly where: string;
}

/** The object that `path` leads to. Missing ones on the way are made if `make` is set. */
const objectAt = (root: Json, path: readonly string[], make = false): Json =>
  path.reduce<Json>((at, key) => (make ? (at[key] ??= {}) : at[key]) as Json, root);

function removeAt(root: Json, path: readonly string[]): void {
  delete objectAt(root, path.slice(0, -1))[path.at(-1) as string];
}

/** The tiles that a pattern or rule puts down. */
const cellsOfPattern = (pattern: PatternDef): number[] => Array.from(readPattern(pattern).cells);
const cellsOfRules = ({ rules }: RuleSetDef): number[] =>
  rules.flatMap(({ tiles }) =>
    tiles.flatMap((t) => (typeof t === "string" ? [parseCell(t)] : cellsOfPattern(t))),
  );

type SolidOf = (source: number) => string | undefined;

function editsOf(previous: TileSetDef, owned: EditorOwned, solidOf: SolidOf): Edit[] {
  const edits: Edit[] = owned.parts.flatMap((part) =>
    Object.entries(previous[part] ?? {}).map(([name, value]) => ({
      path: [part, name],
      value,
      where: `${part} "${name}"`,
    })),
  );
  for (const [id, { name = id, normal, tiles = {} }] of Object.entries(previous.sources)) {
    if (normal !== undefined) {
      edits.push({ path: ["sources", id, "normal"], value: normal, where: `source "${name}"` });
    }
    const solid = solidOf(Number(id));
    for (const [key, tile] of Object.entries(tiles)) {
      const at = { path: ["sources", id, "tiles", key], where: `source "${name}" tile ${key}` };
      for (const property of owned.tile) {
        const value = tile[property];
        if (value === undefined) continue;
        if (property !== "collision") {
          edits.push({ ...at, path: [...at.path, property], value });
          continue;
        }
        for (const [layer, shapes] of Object.entries(value)) {
          if (layer !== solid) {
            edits.push({ ...at, path: [...at.path, property, layer], value: shapes });
          }
        }
      }
    }
  }
  return edits;
}

/** Whether anything was set in the editor. */
export const hasEdits = (def: TileSetDef, owned: EditorOwned, solidOf: SolidOf): boolean =>
  Object.values(def.collision ?? {}).some((layer) => Object.keys(layer).length > 0) ||
  editsOf(def, owned, solidOf).length > 0;

/** Sources with the same name can get the edits of each other. Says so where that would make a difference. */
function reportMixUps(
  imported: TileSetDef,
  previous: TileSetDef,
  edits: readonly Edit[],
  lost: IssueList,
): void {
  const report = (name: string) =>
    lost.add(
      `source "${name}"`,
      "several have this name, so it is not clear which one the edits belong to; give them different names",
    );
  const of = (id: string) => edits.filter(({ path }) => path[0] === "sources" && path[1] === id);
  const before = new Map<string, string>();
  for (const [id, { name = id, texture = "" }] of Object.entries(previous.sources)) {
    const look = JSON.stringify([name, texture]);
    const own = JSON.stringify(of(id).map(({ path, value }) => [path.slice(2), value]));
    if ((before.get(look) ?? own) !== own) report(name);
    before.set(look, own);
  }
  const hasStamps = edits.some(({ path: [part] }) => part === "patterns" || part === "rules");
  const sources = Object.entries(imported.sources);
  for (const [id, { name = id, texture }] of sources) {
    const old = previous.sources[id];
    if (!old || old.texture === texture) continue;
    if (sources.filter(([, s]) => s.name === name).length === 1) continue;
    if (hasStamps || of(id).length > 0) report(name);
  }
}

/**
 * The imported tile set with what the editor owns taken from the previous one, which has the same grid. Sources are the same if they have the
 * same number, which the import gives them by name. `solidOf` names the physics layer of a source that is the import's
 * although colliders are the editor's.
 */
export function keepEdits(
  def: TileSetDef,
  previous: TileSetDef,
  owned: EditorOwned,
  solidOf: SolidOf,
  lost: IssueList,
): TileSetDef {
  // The import only names physics layers.
  const collision = { ...def.collision, ...previous.collision };
  const imported = readTileSet(new DataReader({ ...def, collision }, "the imported tile set"));
  const edits = editsOf(previous, owned, solidOf);
  reportMixUps(imported, previous, edits, lost);
  const out = structuredClone(imported) as unknown as Json;
  const kept = edits.filter(({ path, value, where }) => {
    if (path[0] === "sources" && !imported.sources[path[1] as string]) {
      lost.add(where, "the source is gone");
      return false;
    }
    objectAt(out, path.slice(0, -1), true)[path.at(-1) as string] = value;
    return true;
  });
  return dropInvalid(out, kept, lost);
}

/** Takes out what does not fit any more, such as shapes on a tile beyond the edge of an atlas that became smaller. */
function dropInvalid(out: Json, kept: readonly Edit[], lost: IssueList): TileSetDef {
  const left = new Set(kept);
  for (;;) {
    let def: TileSetDef;
    try {
      def = readTileSet(new DataReader(out, "the tile set"));
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      const at = error.path.map(String);
      // The key of a tile can be what is wrong, and not only one of its properties.
      const wrong = [...left].filter(({ path }) =>
        path.slice(0, at.length).every((key, i) => key === at[i]),
      );
      if (wrong.length === 0) throw error;
      for (const entry of wrong) {
        left.delete(entry);
        removeAt(out, entry.path);
        lost.add(entry.where, `"${entry.path.at(-1)}" was left out: ${error.reason}`);
        dropEmpty(out, entry.path.slice(0, -1));
      }
      continue;
    }
    const missing = [...left].filter(({ path: [part, name] }) => {
      if (part !== "patterns" && part !== "rules") return false;
      const cells =
        part === "patterns"
          ? cellsOfPattern(def.patterns?.[name as string] as PatternDef)
          : cellsOfRules(def.rules?.[name as string] as RuleSetDef);
      const gone = cells.find((cell) => cell !== EMPTY && !hasTile(def, cell));
      if (gone === undefined) return false;
      lost.add(`${part} "${name}"`, `it was left out: there is no tile ${formatCell(gone)} now`);
      return true;
    });
    if (missing.length === 0) return def;
    for (const entry of missing) {
      left.delete(entry);
      removeAt(out, entry.path);
    }
  }
}

/** A tile whose only edit was taken out may not exist in the atlas either. */
function dropEmpty(out: Json, path: readonly string[]): void {
  if (path[0] !== "sources" || path.length < 3) return;
  if (Object.keys(objectAt(out, path)).length > 0) return;
  removeAt(out, path);
  dropEmpty(out, path.slice(0, -1));
}
