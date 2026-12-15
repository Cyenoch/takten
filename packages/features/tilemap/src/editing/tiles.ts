import type { TileRef } from "../cell";
import type { Grid } from "../grid";
import type {
  AlternativeDef,
  SourceDef,
  TerrainMatch,
  TileDef,
  TileSetDef,
  TileTerrainDef,
} from "../tilesetDef";

/** Properties a tile or one of its alternatives has of its own. */
export type TileChange = Partial<TileDef & AlternativeDef>;

type Json = Readonly<Record<string, unknown>>;

/** Without the keys that are undefined, and without empty objects. */
function compact(value: Json): Json {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, v]) =>
        v !== undefined &&
        !(typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).length === 0),
    ),
  );
}

const tileKey = ({ column, row }: TileRef): string => `${column},${row}`;

/** What the file says about a tile; `{}` if nothing. Alternatives get the rest from the tile itself. */
export function tileDefOf(def: TileSetDef, ref: TileRef): TileDef & AlternativeDef {
  const tile = def.sources[ref.source]?.tiles?.[tileKey(ref)];
  return (ref.alternative ? tile?.alternatives?.[ref.alternative] : tile) ?? {};
}

function withSource(
  def: TileSetDef,
  id: number,
  change: (source: SourceDef) => SourceDef,
): TileSetDef {
  const source = def.sources[id];
  if (!source) throw new Error(`[tilemap] the tile set has no source ${id}`);
  return { ...def, sources: { ...def.sources, [id]: change(source) } };
}

/** A tile set with properties of some tiles changed. One that becomes undefined goes back to its default. */
export function withTiles(
  def: TileSetDef,
  tiles: Iterable<TileRef>,
  change: (tile: TileDef & AlternativeDef, ref: TileRef) => TileChange,
): TileSetDef {
  let next = def;
  for (const ref of tiles) {
    next = withSource(next, ref.source, (source) => {
      const key = tileKey(ref);
      const tile = source.tiles?.[key] ?? {};
      const changed = (old: TileDef & AlternativeDef) => compact({ ...old, ...change(old, ref) });
      const { alternative } = ref;
      // An alternative without properties is still one.
      const now = alternative
        ? {
            ...tile,
            alternatives: {
              ...tile.alternatives,
              [alternative]: changed(tile.alternatives?.[alternative] ?? {}),
            },
          }
        : changed(tile);
      const others = { ...source.tiles, [key]: now } as Json;
      return compact({ ...source, tiles: compact(others) }) as unknown as SourceDef;
    });
  }
  return next;
}

/** A new alternative of a tile, and its number. Undefined once there are 31. */
export function withAlternative(
  def: TileSetDef,
  ref: TileRef,
): { readonly def: TileSetDef; readonly alternative: number } | undefined {
  const used = tileDefOf(def, { ...ref, alternative: 0 }).alternatives ?? {};
  const alternative = Array.from({ length: 31 }, (_, i) => i + 1).find((id) => !(id in used));
  if (alternative === undefined) return undefined;
  return { def: withTiles(def, [{ ...ref, alternative }], () => ({})), alternative };
}

export const withoutAlternative = (def: TileSetDef, ref: TileRef): TileSetDef =>
  withTiles(def, [{ ...ref, alternative: 0 }], ({ alternatives = {} }) => {
    const { [String(ref.alternative)]: _, ...others } = alternatives;
    return { alternatives: others };
  });

/** Another size of an atlas, without the properties of tiles that are outside now. */
export const withSourceSize = (
  def: TileSetDef,
  id: number,
  columns: number,
  rows: number,
): TileSetDef =>
  withSource(def, id, (source) => {
    const inside = ([key]: [string, unknown]) => {
      const [column, row] = key.split(",").map(Number) as [number, number];
      return column < columns && row < rows;
    };
    const tiles = Object.fromEntries(Object.entries(source.tiles ?? {}).filter(inside));
    return compact({ ...source, columns, rows, tiles }) as unknown as SourceDef;
  });

/** The lists of a tile set whose names its tiles use. */
export type TileSetPart = "collision" | "occlusion" | "areas" | "data";

function mapEveryTile(
  def: TileSetDef,
  change: (tile: TileDef & AlternativeDef) => TileChange,
): TileSetDef {
  const refs = Object.entries(def.sources).flatMap(([source, { tiles = {} }]) =>
    Object.entries(tiles).flatMap(([key, { alternatives = {} }]) => {
      const [column, row] = key.split(",").map(Number) as [number, number];
      const ref = { source: Number(source), column, row };
      return [ref, ...Object.keys(alternatives).map((id) => ({ ...ref, alternative: Number(id) }))];
    }),
  );
  return withTiles(def, refs, change);
}

const renamed = (record: Json, from: string, to: string | undefined): Json =>
  Object.fromEntries(
    Object.entries(record).flatMap(([key, value]) =>
      key !== from ? [[key, value]] : to === undefined ? [] : [[to, value]],
    ),
  );

/** Renames a collision, occlusion or data layer or an area, also in every tile. Undefined removes it. */
export function withPartRenamed(
  def: TileSetDef,
  part: TileSetPart,
  from: string,
  to: string | undefined,
): TileSetDef {
  const next = compact({
    ...def,
    [part]: renamed(def[part] ?? {}, from, to),
  }) as unknown as TileSetDef;
  return mapEveryTile(next, (tile) => {
    if (part === "areas") return tile.area === from ? ({ area: to } as TileChange) : {};
    const used = tile[part];
    return used && from in used ? { [part]: renamed(used, from, to) } : {};
  });
}

/** Renames a terrain of a set, also in every tile. Undefined removes it. */
export function withTerrainRenamed(
  def: TileSetDef,
  set: string,
  from: string,
  to: string | undefined,
): TileSetDef {
  const sets = def.terrains ?? {};
  const old = sets[set];
  if (!old) return def;
  const terrains = { ...sets, [set]: { ...old, terrains: renamed(old.terrains, from, to) } };
  const around = (names: Readonly<Record<string, string>> = {}) =>
    Object.fromEntries(
      Object.entries(names).flatMap(([k, v]) =>
        v !== from ? [[k, v]] : to === undefined ? [] : [[k, to]],
      ),
    );
  return mapEveryTile({ ...def, terrains } as TileSetDef, ({ terrain }) => {
    if (terrain?.set !== set) return {};
    if (terrain.terrain === from && to === undefined)
      return { terrain: undefined } as unknown as TileChange;
    return {
      terrain: terrainDef({
        ...terrain,
        terrain: terrain.terrain === from ? (to as string) : terrain.terrain,
        sides: around(terrain.sides),
        corners: around(terrain.corners),
      }),
    };
  });
}

/** Renames a terrain set, also in every tile. Undefined removes it. */
export const withTerrainSetRenamed = (
  def: TileSetDef,
  from: string,
  to: string | undefined,
): TileSetDef =>
  mapEveryTile(
    compact({ ...def, terrains: renamed(def.terrains ?? {}, from, to) }) as unknown as TileSetDef,
    ({ terrain }) =>
      terrain?.set === from
        ? ({ terrain: to === undefined ? undefined : { ...terrain, set: to } } as TileChange)
        : {},
  );

const terrainDef = (terrain: TileTerrainDef): TileTerrainDef =>
  compact(terrain as unknown as Json) as unknown as TileTerrainDef;

/** Part of a tile that says which terrain it is made for: its middle, or a side or corner by its name in the grid. */
export type TerrainZone = "middle" | { readonly side: string } | { readonly corner: string };

/** Sets one zone of a tile's terrain; null clears it, and with the middle everything around. */
export function withTerrainZone(
  def: TileSetDef,
  ref: TileRef,
  zone: TerrainZone,
  set: string,
  name: string | null,
): TileSetDef {
  return withTiles(def, [ref], ({ terrain }) => {
    const own = terrain?.set === set ? terrain : undefined;
    if (zone === "middle") {
      return { terrain: name === null ? undefined : { ...own, set, terrain: name } } as TileChange;
    }
    // The middle has to say something before its surroundings can.
    const base = own ?? (name === null ? undefined : { set, terrain: name });
    if (!base) return {};
    const [part, key] =
      "side" in zone ? (["sides", zone.side] as const) : (["corners", zone.corner] as const);
    const { [key]: _, ...others } = base[part] ?? {};
    const around = name === null ? others : { ...others, [key]: name };
    return { terrain: terrainDef({ ...base, [part]: around }) };
  });
}

const CENTRE = 0.4;

/**
 * The zones of a cell with their outlines, relative to its centre. Together they cover it: the middle, and around it
 * whatever the terrain set compares.
 */
export function terrainZones(
  { outline, sideNames, cornerNames }: Grid,
  match: TerrainMatch,
): { readonly zone: TerrainZone; readonly polygon: readonly number[] }[] {
  const n = cornerNames.length;
  type Point = readonly [x: number, y: number];
  const corner = (i: number): Point => [
    outline[((i + n) % n) * 2] as number,
    outline[((i + n) % n) * 2 + 1] as number,
  ];
  const between = (a: Point, b: Point, t: number): Point => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
  ];
  const inner = ([x, y]: Point): Point => [x * CENTRE, y * CENTRE];
  // How much of an edge belongs to the corner at its end.
  const t = { sides: 0, corners: 1 / 2, cornersAndSides: 1 / 3 }[match];
  const zones: { zone: TerrainZone; polygon: number[] }[] = [
    { zone: "middle", polygon: outline.map((v) => v * CENTRE) },
  ];
  for (let i = 0; i < n; i++) {
    const at = corner(i);
    // Side i goes from the corner before to corner i.
    const [from, to] = [between(corner(i - 1), at, t), between(corner(i - 1), at, 1 - t)];
    if (match !== "corners") {
      const polygon = [from, to, inner(to), inner(from)].flat();
      zones.push({ zone: { side: sideNames[i] as string }, polygon });
    }
    if (match !== "sides") {
      const next = between(at, corner(i + 1), t);
      const polygon = [to, at, next, inner(next), inner(at), inner(to)].flat();
      zones.push({ zone: { corner: cornerNames[i] as string }, polygon });
    }
  }
  return zones;
}
