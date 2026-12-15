import { CommandError, defineCommand, type DataRoot, type DataSet } from "@takten/commands";
import {
  EMPTY,
  formatCell,
  packCell,
  readPattern,
  unpackCell,
  type PatternDef,
} from "@takten/tilemap";
import { Effect, Schema } from "effect";

import type { WfcDef } from "./wfcDef";
import { SYMMETRIES, type TileSymmetry } from "./wfcTilemap";

const RULES_SUFFIX = ".wfc.json";
const SYMMETRY_KEYS = Object.keys(SYMMETRIES) as [TileSymmetry, ...TileSymmetry[]];

const patternSchema = Schema.Struct({
  rows: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
});

const symmetryRecordSchema = Schema.Record(Schema.String, Schema.Literals(SYMMETRY_KEYS));

/** Unique tiles of some cells without flips and turns, as files write them. */
function tilesOf(cells: ArrayLike<number>): readonly string[] {
  return [
    ...new Set(
      Array.from(cells, (cell) =>
        formatCell(cell === EMPTY ? EMPTY : packCell({ ...unpackCell(cell), transform: 0 })),
      ),
    ),
  ];
}

/** Leaves out `undefined` and empty tables/lists, which files do not store. */
function tidy(def: WfcDef): WfcDef {
  const isEmpty = (value: unknown) =>
    value === undefined ||
    (typeof value === "object" && value !== null && Object.keys(value).length === 0);
  return Object.fromEntries(
    Object.entries(def).filter(([, value]) => !isEmpty(value)),
  ) as unknown as WfcDef;
}

/** What a file calls a tile: its name, or the tile itself. */
const refOf = (names: Readonly<Record<string, string>>, tile: string): string =>
  Object.keys(names).find((name) => names[name] === tile) ?? tile;

/** Rekeys a tile table using the rule file's tile names. */
const named = <T>(
  names: Readonly<Record<string, string>>,
  table: Readonly<Record<string, T>>,
): Readonly<Record<string, T>> =>
  Object.fromEntries(Object.entries(table).map(([tile, value]) => [refOf(names, tile), value]));

/** What other rules of the same tile set call these tiles, for those that have no name yet. */
function namesFor(
  data: DataSet,
  tileset: string,
  tiles: readonly string[],
  existing: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  const found: Record<string, string> = { ...existing };
  const taken = new Set(Object.values(existing));
  const left = new Set(tiles.filter((tile) => !taken.has(tile)));
  for (const [file, raw] of data) {
    const other = raw as unknown as WfcDef;
    if (!file.endsWith(RULES_SUFFIX) || other.tileset !== tileset) continue;
    for (const [name, tile] of Object.entries(other.names ?? {})) {
      if (!left.has(tile) || Object.hasOwn(found, name)) continue;
      found[name] = tile;
      left.delete(tile);
    }
  }
  return found;
}

function sampleTiles(samples: readonly PatternDef[]): readonly string[] {
  return tilesOf(samples.flatMap((sample) => Array.from(readPattern(sample).cells)));
}

/** Atomically creates a new pattern-based WFC rules file if it does not already exist. */
export const createWfcRules = defineCommand(
  "wfc.createRules",
  "Creates a new pattern-based WFC rules file from painted samples if it does not already exist.",
  Schema.Struct({
    file: Schema.String.annotate({ description: "Rules file, e.g. assets/maps/cave.wfc.json" }),
    tileset: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Tile set asset path",
    }),
    samples: Schema.Array(patternSchema)
      .check(Schema.isMinLength(1))
      .annotate({ description: "Painted sample patterns" }),
    turns: Schema.Boolean.annotate({
      default: false,
      description: "Whether samples use turned or mirrored tiles",
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    symmetric: symmetryRecordSchema
      .annotate({ default: {}, description: "Detected tile symmetries by cell ref" })
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  }),
  (draft, { file, tileset, samples, turns, symmetric }) => {
    const kind = draft.kindOf(file);
    if (kind?.suffix !== RULES_SUFFIX) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `wfc.createRules: ${file} is not a WFC rules file`,
      });
    }
    if (draft.data.has(file)) {
      throw new CommandError({ code: "TARGET_EXISTS", message: `${file} already exists` });
    }
    const base: WfcDef = {
      tileset,
      model: "patterns",
      ...(turns && { turn: true, mirror: true }),
      samples,
    };
    kind.normalize(base as unknown as DataRoot, file);
    const names = namesFor(draft.data, tileset, sampleTiles(samples));
    const def: WfcDef = {
      ...base,
      names,
      symmetric: named(names, symmetric),
    };
    draft.replaceData(file, tidy(def) as unknown as DataRoot);
  },
  { kinds: [RULES_SUFFIX] },
);

/** Atomically appends sample patterns to an existing pattern-based WFC rules file. */
export const addWfcSamples = defineCommand(
  "wfc.addSamples",
  "Appends sample patterns to an existing pattern-based WFC rules file, preserving earlier samples.",
  Schema.Struct({
    file: Schema.String.annotate({ description: "Rules file, e.g. assets/maps/cave.wfc.json" }),
    samples: Schema.Array(patternSchema)
      .check(Schema.isMinLength(1))
      .annotate({ description: "Sample patterns to append" }),
    symmetric: symmetryRecordSchema
      .annotate({ default: {}, description: "Detected tile symmetries by cell ref" })
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  }),
  (draft, { file, samples: added, symmetric: found }) => {
    const kind = draft.kindOf(file);
    if (kind?.suffix !== RULES_SUFFIX) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `wfc.addSamples: ${file} is not a WFC rules file`,
      });
    }
    const def = draft.dataFile(file) as unknown as WfcDef;
    if (def.model === "terrains") {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${file} uses terrains and cannot take samples`,
      });
    }
    const existingSamples = def.samples ?? [];
    const samples = [...existingSamples, ...added];
    kind.normalize({ ...def, samples } as unknown as DataRoot, file);
    const known = new Set(sampleTiles(existingSamples));
    const news = sampleTiles(added).filter((tile) => !known.has(tile));
    const names = namesFor(draft.data, def.tileset, news, def.names);
    const turns = def.turn === true || def.mirror === true;
    const others = turns ? Object.entries(found).filter(([tile]) => !known.has(tile)) : [];
    const symmetric = {
      ...def.symmetric,
      ...named(names, Object.fromEntries(others)),
    };
    draft.replaceData(file, tidy({ ...def, samples, names, symmetric }) as unknown as DataRoot);
  },
  { kinds: [RULES_SUFFIX] },
);
