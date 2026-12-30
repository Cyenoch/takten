import { DataReader } from "@takten/assets";
import { hashString } from "@takten/math";
import { EMPTY, formatCell, parseCell } from "../cell";
import { canonicalJson } from "../json";
import { isCell, readTilemap, withChanges, writeTilemap, type TilemapLayer } from "../map";
import { hasTile } from "../tileset";
import type { TileSetDef } from "../tilesetDef";
import type { IssueList } from "./builder";

export type LocalCell = {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly base: string;
  readonly value: string;
};

export interface MapRevision {
  readonly source: string;
  readonly ids: readonly string[];
  readonly baseline: number;
  readonly overrides: readonly LocalCell[];
}

export function readRevision(map: DataReader): MapRevision {
  const r = map.at("imported").only("source", "ids", "baseline", "overrides");
  const source = r.at("source").string();
  const ids = r
    .at("ids")
    .list()
    .map((id) => id.string());
  if (new Set(ids).size !== ids.length || ids.length !== map.at("layers").list().length)
    r.at("ids").fail("expected a unique source identity for each layer");
  const baseline = r.at("baseline").integer(0, 0xffffffff);
  const seen = new Set<string>();
  const overrides = r
    .at("overrides")
    .list()
    .map((o) => {
      o.only("id", "x", "y", "base", "value");
      const id = o.at("id").string(),
        x = o.at("x").integer(),
        y = o.at("y").integer();
      if (!ids.includes(id) || !isCell(x, y)) o.fail("invalid layer identity or cell coordinates");
      const key = cellKey(id, x, y);
      if (seen.has(key)) o.fail("duplicate cell override");
      seen.add(key);
      return {
        id,
        x,
        y,
        base: formatCell(o.at("base").parsed(parseCell)),
        value: formatCell(o.at("value").parsed(parseCell)),
      };
    });
  return { source, ids, baseline, overrides };
}

export const cellKey = (id: string, x: number, y: number) => JSON.stringify([id, x, y]);

function baselineOf(layers: readonly TilemapLayer[]): number {
  const original = layers.map((layer) => ({ ...layer, zIndex: 0, ySort: false }));
  return hashString(canonicalJson(writeTilemap({ layers: original })));
}

/** Undo only recorded cells before comparing the accepted source with the on-disk document. */
function originalOf(
  layers: readonly TilemapLayer[],
  revision: MapRevision,
  path: string,
  lost: IssueList,
) {
  return layers.map((layer, i) => {
    const changes = revision.overrides
      .filter((o) => o.id === revision.ids[i])
      .map(({ x, y, base, value }) => {
        const before = layer.get(x, y);
        if (formatCell(before) !== value)
          lost.add(
            path + ' layer "' + layer.name + '" (' + x + "," + y + ")",
            "local value differs from its recorded override",
          );
        return { x, y, before, after: parseCell(base) };
      });
    return changes.length ? withChanges(layer, changes) : layer;
  });
}

export function mergeMap(
  path: string,
  source: string,
  ids: readonly string[],
  layers: readonly TilemapLayer[],
  previous: string | undefined,
  lost: IssueList,
  ambiguous: ReadonlySet<string>,
  tilesetOf: (path: string) => TileSetDef,
): string {
  if (new Set(ids).size !== ids.length) throw new Error(path + ": duplicate source layer identity");
  const baseline = baselineOf(layers);
  const overrides: LocalCell[] = [];
  const result = [...layers];
  if (previous !== undefined) {
    const r = new DataReader(JSON.parse(previous), path);
    const old = readTilemap(r).layers;
    const accepted = r.optional("imported", () => readRevision(r), undefined);
    const original = accepted ? originalOf(old, accepted, path, lost) : old;
    if (baselineOf(original) !== (accepted?.baseline ?? baseline)) {
      lost.add(
        path,
        "unexplained local changes to " +
          (accepted ? "the last accepted import" : "a legacy map without provenance") +
          ". Keep a native copy or review the incoming map before replacing it.",
      );
    }
    if (accepted && accepted.source !== source && accepted.overrides.length)
      lost.add(
        path,
        "source changed from " + accepted.source + " to " + source + " with local overrides",
      );
    if (accepted)
      for (const local of accepted.overrides) {
        const { id, x, y, base, value } = local;
        const index = ids.indexOf(id);
        const layer = layers[index];
        const incoming = layer ? formatCell(layer.get(x, y)) : "missing layer";
        const prior = old[accepted.ids.indexOf(id)]!;
        const replacement = parseCell(value);
        const where = path + ' layer "' + prior.name + '" [' + id + "] (" + x + "," + y + ")";
        if (
          !layer ||
          ambiguous.has(id) ||
          (replacement !== EMPTY && !hasTile(tilesetOf(layer.tileset), replacement)) ||
          prior.tileset !== layer.tileset ||
          (base !== incoming && value !== incoming)
        ) {
          lost.add(
            where,
            "base " +
              base +
              ", incoming " +
              incoming +
              ", local " +
              value +
              "; restore the layer and tile, detach the map or set the override back to its base to inherit",
          );
        } else if (value !== incoming) overrides.push(local);
      }
    for (const [index, layer] of layers.entries()) {
      const edits = overrides
        .filter((o) => o.id === ids[index])
        .map((o) => ({ ...o, before: parseCell(o.base), after: parseCell(o.value) }));
      if (edits.length) result[index] = withChanges(layer, edits);
    }
  }
  return canonicalJson({
    ...writeTilemap({ layers: result }),
    imported: { source, ids, baseline, overrides },
  });
}
