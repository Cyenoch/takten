import { DataReader } from "@takten/assets";
import { parseColor, triangulate } from "@takten/math";

import { MAX_ALTERNATIVE, MAX_ATLAS_CELLS, MAX_SOURCES } from "./cell";
import { createGrid, GRID_OFFSETS, type Grid, type GridDef } from "./grid";
import { canonicalJson } from "./json";
import { readMask } from "./names";
import {
  optionalRecord,
  parsePair,
  readBoolean,
  readNumber,
  readObject,
  readPair,
  readRecord,
  unless,
} from "./read";
import { parseRow } from "./rows";
import { parseRuleEntry } from "./ruleEntry";
import {
  RULE_CHECKERS,
  TERRAIN_MATCHES,
  type AlternativeDef,
  type AnimationFrameDef,
  type AreaDef,
  type CollisionLayerDef,
  type CollisionShapeDef,
  type OcclusionLayerDef,
  type PatternDef,
  type RuleDef,
  type RuleSetDef,
  type SourceDef,
  type StampDef,
  type TerrainSetDef,
  type TileAnimationDef,
  type TileDef,
  type TileProps,
  type TileSetDef,
  type TileTerrainDef,
  type TileValue,
} from "./tilesetDef";

export const BLOCKED = "blocked";

const size = (r: DataReader): number => {
  const v = r.number(0);
  return v > 0 ? v : r.fail("expected a size above 0");
};
const pixels = (r: DataReader): number => r.integer(0);

const readOcclusionLayer = (r: DataReader): OcclusionLayerDef =>
  readObject<OcclusionLayerDef>(
    r,
    {
      mask: readMask,
      cull: unless<"none" | "front" | "back">("front", (v) => v.oneOf(["none", "front", "back"])),
    },
    [],
  );

export function readGrid(r: DataReader): GridDef {
  const shape = r.at("shape").oneOf(["square", "isometric", "hexagonal"]);
  const offset = (o: DataReader) => o.oneOf(GRID_OFFSETS);
  const base = { width: size(r.at("width")), height: size(r.at("height")) };
  switch (shape) {
    case "square":
    case "isometric":
      r.only("shape", "width", "height", "offset");
      return { shape, ...base, ...(r.has("offset") ? { offset: offset(r.at("offset")) } : {}) };
    case "hexagonal": {
      r.only("shape", "width", "height", "offset", "side");
      const def: GridDef = { shape, ...base, offset: offset(r.at("offset")) };
      const across = def.offset.endsWith("Rows") ? def.height : def.width;
      const side = r.optional("side", size, across / 2);
      if (side >= across) r.at("side").fail(`expected less than the cell's ${across}`);
      return side === across / 2 ? def : { ...def, side };
    }
  }
}

function readPolygon(r: DataReader): readonly number[] {
  const points = r.list().map(readNumber);
  try {
    if (triangulate(points).length === 0) r.fail("the polygon has no area");
  } catch (cause) {
    r.fail(cause instanceof Error ? cause.message : String(cause));
  }
  return points;
}

const readShape = (r: DataReader): CollisionShapeDef =>
  readObject<CollisionShapeDef>(
    r,
    {
      polygon: readPolygon,
      oneWay: unless(false, readBoolean),
      oneWayMargin: unless(0, (v) => v.number(0)),
    },
    ["polygon"],
  );

/** `true`, or a list of shapes. */
const shapesOr =
  <T>(read: (r: DataReader) => T) =>
  (r: DataReader): true | readonly T[] =>
    r.value === true ? true : r.list().map(read);

const readCollisionLayer = (r: DataReader): CollisionLayerDef =>
  readObject<CollisionLayerDef>(
    r,
    {
      layer: readMask,
      mask: readMask,
      friction: (v) => v.number(0),
      restitution: (v) => v.number(0),
      sensor: unless(false, readBoolean),
      velocity: unless<readonly [number, number]>([0, 0], readPair(readNumber)),
    },
    [],
  );

const readArea = (r: DataReader, name: string): AreaDef => {
  if (name === BLOCKED) r.fail(`"${BLOCKED}" is built in`);
  return readObject<AreaDef>(
    r,
    {
      area: (v) => v.integer(1, 63),
      cost: unless(1, (v) => v.number(1)),
      layers: readMask,
    },
    ["area"],
  );
};

const readTerrainSet = (r: DataReader): TerrainSetDef =>
  readObject<TerrainSetDef>(
    r,
    {
      match: (v) => v.oneOf(TERRAIN_MATCHES),
      terrains: (v) =>
        readRecord(v, (t) => readObject<{ color?: string }>(t, { color: readColor }, [])),
    },
    ["match", "terrains"],
  );

function readColor(r: DataReader): string {
  r.parsed(parseColor);
  return r.string().toLowerCase();
}

const readValue = (r: DataReader): TileValue => {
  const v = r.value;
  if (typeof v === "string" || typeof v === "boolean") return v;
  return typeof v === "number" ? r.number() : r.fail("expected a number, a string, true or false");
};

const readRows = (r: DataReader): readonly string[] =>
  r.list().map((row) => row.parsed((text) => (parseRow(text, {}, 0, Infinity), text)));

const readPattern = (r: DataReader): PatternDef =>
  readObject<PatternDef>(r, { rows: readRows }, ["rows"]);

const readInteger = (r: DataReader): number => r.integer(-0x8000, 0x7fff);

const readStamp = (r: DataReader): string | StampDef =>
  typeof r.value === "string"
    ? r.parsed((text) => (parseRow(text, {}, 0, 1), text))
    : readObject<StampDef>(
        r,
        { rows: readRows, at: unless<readonly [number, number]>([0, 0], readPair(readInteger)) },
        ["rows"],
      );

function readRulePattern(r: DataReader): readonly string[] {
  const rows = r.list();
  if (![1, 3, 5, 7].includes(rows.length)) r.fail(`expected 1, 3, 5 or 7 rows, got ${rows.length}`);
  return rows.map((row) => {
    const entries = row.string().split(" ").filter(Boolean);
    if (entries.length !== rows.length) {
      row.fail(`expected ${rows.length} entries, got ${entries.length}`);
    }
    for (const entry of entries) row.parsed(() => parseRuleEntry(entry));
    return entries.join(" ");
  });
}

const readRule = (r: DataReader): RuleDef =>
  readObject<RuleDef>(
    r,
    {
      pattern: readRulePattern,
      tiles: (v) => {
        const tiles = v.list().map(readStamp);
        return tiles.length === 0 ? v.fail("expected at least one tile") : tiles;
      },
      chance: unless(1, (v) => v.number(0, 1)),
      breakOnMatch: unless(true, readBoolean),
      flipX: unless(false, readBoolean),
      flipY: unless(false, readBoolean),
      modulo: unless<readonly [number, number]>(
        [1, 1],
        readPair((v) => v.integer(1, 1024)),
      ),
      offset: unless<readonly [number, number]>([0, 0], readPair(readInteger)),
      checker: (v) => v.oneOf(RULE_CHECKERS),
      outside: readNumber,
    },
    ["pattern", "tiles"],
  );

const readRuleSet = (r: DataReader): RuleSetDef =>
  readObject<RuleSetDef>(r, { value: (v) => v.string(), rules: (v) => v.list().map(readRule) }, [
    "value",
    "rules",
  ]);

/** Reads the tiles of one set, checking them against what the rest of the set declares. */
class TileReader {
  constructor(
    private readonly set: TileSetDef,
    private readonly grid: Grid,
  ) {}

  source(r: DataReader, id: string): SourceDef {
    const n = Number(id);
    if (!(Number.isInteger(n) && n >= 1 && n <= MAX_SOURCES && String(n) === id)) {
      r.fail(`a source id is a whole number from 1 to ${MAX_SOURCES}`);
    }
    const columns = r.at("columns").integer(1, MAX_ATLAS_CELLS);
    const rows = r.at("rows").integer(1, MAX_ATLAS_CELLS);
    const { width, height } = this.set.grid;
    return readObject<SourceDef>(
      r,
      {
        name: (v) => v.string(),
        texture: unless("", (v) => v.string()),
        normal: unless("", (v) => {
          const path = v.string();
          if (path !== "" && r.optional("texture", (t) => t.string(), "") === "") {
            v.fail("a normal map needs a `texture` that it belongs to");
          }
          return path;
        }),
        columns: () => columns,
        rows: () => rows,
        tileSize: unless<readonly [number, number]>([width, height], readPair(size)),
        transposeAnchor: unless<"center" | "bottomLeft">("center", (v) =>
          v.oneOf(["center", "bottomLeft"]),
        ),
        margin: unless<readonly [number, number]>([0, 0], readPair(pixels)),
        spacing: unless<readonly [number, number]>([0, 0], readPair(pixels)),
        tiles: optionalRecord((v, key) => {
          const at = parsePair(key);
          if (!at) return v.fail('expected a key like "3,1" (column, row)');
          return this.tile(v, at, columns, rows);
        }),
      },
      ["columns", "rows"],
    );
  }

  private tile(
    r: DataReader,
    [column, row]: readonly [number, number],
    columns: number,
    rows: number,
  ): TileDef {
    let [w, h]: readonly [number, number] = [1, 1];
    const check = (v: DataReader, x: number, y: number) => {
      if (x < 0 || y < 0 || x + w > columns || y + h > rows) {
        v.fail(`reaches outside the atlas of ${columns}x${rows} tiles`);
      }
    };
    if (r.has("size")) [w, h] = readPair((v) => v.integer(1))(r.at("size"));
    check(r, column, row);
    const readFrame = (v: DataReader): AnimationFrameDef =>
      readObject<AnimationFrameDef>(
        v,
        {
          tile: (t) => {
            const at = readPair((n) => n.integer(0))(t);
            check(t, at[0], at[1]);
            return at;
          },
          seconds: size,
        },
        ["tile", "seconds"],
      );
    const readAnimation = (v: DataReader): TileAnimationDef =>
      readObject<TileAnimationDef>(
        v,
        {
          timing: unless<"continuous" | "inclusiveMilliseconds">("continuous", (t) =>
            t.oneOf(["continuous", "inclusiveMilliseconds"]),
          ),
          frames: (f) => {
            const frames = f.list().map(readFrame);
            if (v.at("timing").value === "inclusiveMilliseconds") {
              for (const [i, { seconds }] of frames.entries()) {
                if (Math.round(seconds * 1000) / 1000 !== seconds)
                  f.item(i).at("seconds").fail("expected whole milliseconds");
              }
            }
            return frames.length === 0 ? f.fail("expected at least one frame") : frames;
          },
          phase: unless<"same" | "random">("same", (p) => p.oneOf(["same", "random"])),
        },
        ["frames"],
      );
    return readObject<TileDef>(
      r,
      {
        ...this.props(),
        size: unless<readonly [number, number]>([1, 1], () => [w, h]),
        animation: readAnimation,
        alternatives: optionalRecord((v, id) => this.alternative(v, id)),
      },
      [],
    );
  }

  private alternative(r: DataReader, id: string): AlternativeDef {
    const n = Number(id);
    if (!(Number.isInteger(n) && n >= 1 && n <= MAX_ALTERNATIVE && String(n) === id)) {
      r.fail(`an alternative's id is a whole number from 1 to ${MAX_ALTERNATIVE}`);
    }
    // Properties equal to the general default stay: they may override the tile's own.
    return readObject<AlternativeDef>(
      r,
      {
        ...this.props(true),
        flipX: unless(false, readBoolean),
        flipY: unless(false, readBoolean),
        transpose: unless(false, readBoolean),
      },
      [],
    );
  }

  private props(keepDefaults = false): {
    readonly [K in keyof TileProps]-?: (r: DataReader) => TileProps[K];
  } {
    const { set } = this;
    const or = <T>(fallback: T, read: (r: DataReader) => T) =>
      keepDefaults ? read : unless(fallback, read);
    const names = (record: object | undefined) => Object.keys(record ?? {});
    return {
      tint: or("#ffffff", readColor),
      offset: or<readonly [number, number]>([0, 0], readPair(readNumber)),
      zIndex: or(0, (r) => r.integer(-1000, 1000)),
      ySortOffset: or(0, readNumber),
      weight: or(1, (r) => r.number(0)),
      collision: or({}, (r) => readRecord(r.only(...names(set.collision)), shapesOr(readShape))),
      occlusion: or({}, (r) => readRecord(r.only(...names(set.occlusion)), shapesOr(readPolygon))),
      area: (r) => r.oneOf([BLOCKED, ...names(set.areas)]),
      data: or({}, (r) =>
        readRecord(r.only(...names(set.data)), (v, name) => {
          const value = readValue(v);
          const type = typeof set.data?.[name];
          return typeof value === type ? value : v.fail(`expected a ${type}`);
        }),
      ),
      terrain: (r) => this.terrain(r),
    };
  }

  private terrain(r: DataReader): TileTerrainDef {
    const sets = this.set.terrains ?? {};
    const set = r.at("set").oneOf(Object.keys(sets));
    const { match, terrains } = sets[set] as TerrainSetDef;
    const terrain = (v: DataReader) => v.oneOf(Object.keys(terrains));
    const around = (names: readonly string[]) => (v: DataReader) =>
      optionalRecord(terrain)(v.only(...names));
    return readObject<TileTerrainDef>(
      r,
      {
        set: () => set,
        terrain,
        sides: around(match === "corners" ? [] : this.grid.sideNames),
        corners: around(match === "sides" ? [] : this.grid.cornerNames),
      },
      ["set", "terrain"],
    );
  }
}

/** Checks a tile set and leaves out everything that equals its default. */
export function readTileSet(r: DataReader): TileSetDef {
  const grid = readGrid(r.at("grid"));
  const head = readObject<TileSetDef>(
    r,
    {
      imported: (v) => {
        v.only("format", "sources", "markers", "localTextures", "baseline");
        const ids = (key: string) =>
          v
            .at(key)
            .list()
            .map((id) => id.integer(1, MAX_SOURCES));
        return {
          format: v.at("format").oneOf(["tiled", "ldtk"]),
          sources: v
            .at("sources")
            .list()
            .map((s) => s.string()),
          markers: ids("markers"),
          localTextures: ids("localTextures"),
          baseline: v.at("baseline").integer(0, 0xffffffff),
        };
      },
      grid: () => grid,
      sources: () => ({}),
      nextSource: (v) => v.integer(1, MAX_SOURCES + 1),
      collision: optionalRecord(readCollisionLayer),
      occlusion: optionalRecord(readOcclusionLayer),
      areas: optionalRecord(readArea),
      data: optionalRecord(readValue),
      terrains: optionalRecord(readTerrainSet),
      patterns: optionalRecord(readPattern),
      rules: optionalRecord(readRuleSet),
    },
    ["grid", "sources"],
  );
  const tiles = new TileReader(head, createGrid(grid));
  return { ...head, sources: readRecord(r.at("sources"), (v, id) => tiles.source(v, id)) };
}

/** Checks the text of a `*.tileset.json` file. Errors name the file and the field. */
export const parseTileSet = (text: string, file: string): TileSetDef =>
  readTileSet(new DataReader(JSON.parse(text), `"${file}"`));

/** Canonical text: equal tile sets give equal bytes. */
export const serializeTileSet = (def: TileSetDef): string =>
  canonicalJson(readTileSet(new DataReader(def, "tile set")));
