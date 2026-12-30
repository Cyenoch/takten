import { DataReader } from "@takten/assets";
import { parseColor, type Rect } from "@takten/math";
import { convexPieces } from "@takten/physics2d";

import {
  cellAlternative,
  cellColumn,
  cellRow,
  cellSource,
  cellTile,
  cellTransform,
  composeTransforms,
  FLIP_X,
  FLIP_Y,
  formatCell,
  packCell,
  TRANSPOSE,
} from "./cell";
import { createGrid, type Grid } from "./grid";
import { MASKS, maskBits, type NameLists } from "./names";
import { BLOCKED, readTileSet } from "./readTileset";
import { clockwise, transformPolygon } from "./shapes";
import { createTerrains, type Terrains } from "./terrains";
import type {
  AlternativeDef,
  AreaDef,
  CollisionLayerDef,
  OcclusionLayerDef,
  SourceDef,
  TileAnimationDef,
  TileDef,
  TileProps,
  TileSetDef,
  TileTerrainDef,
  TileValue,
} from "./tilesetDef";

/** One tile (or alternative of it) with every property resolved. */
export interface Tile {
  /** The cell value that shows it, without flips. */
  readonly cell: number;
  readonly source: TileSource;
  /** Built into the alternative; the cell's own flips come on top. */
  readonly transform: number;
  /** Where the picture is in the source's texture, in pixels. */
  readonly frame: Rect;
  /** 0xRRGGBBAA. */
  readonly tint: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly zIndex: number;
  readonly ySortOffset: number;
  readonly weight: number;
  /** Area number for `@takten/navigation`, 0 for blocked, undefined without one; see `TileSet.solidsOf`. */
  readonly area: number | undefined;
  /** Read it with `tileDataReader`, which knows the names and types. */
  readonly data: Readonly<Record<string, TileValue>>;
  readonly terrain: TileTerrainDef | undefined;
  readonly animation: TileAnimation | undefined;
}

export interface TileSource {
  readonly id: number;
  readonly name: string;
  /** Texture path, "" for none. */
  readonly texture: string;
  /** Texture path of the normal map, "" for none. */
  readonly normal: string;
  readonly columns: number;
  readonly rows: number;
}

export interface TileAnimation {
  readonly timing?: TileAnimationDef["timing"];
  /** First of the slots that `TileSet.animationOffsets` fills. Slot 0 stands still. */
  readonly slot: number;
  /** More than one when every cell starts somewhere else. */
  readonly slots: number;
  /** From the picture of the tile to each frame, in pixels. */
  readonly offsets: readonly (readonly [number, number])[];
  /** When each frame ends, in seconds. */
  readonly ends: readonly number[];
}

/** Sample a compiled animation, including the cell's optional random phase slot. */
function animationFrameAt(animation: TileAnimation, seconds: number, phase: number): number {
  const { ends, slots, timing } = animation;
  const total = ends[ends.length - 1]!;
  const time = seconds + (total * phase) / slots;
  if (timing === "inclusiveMilliseconds") {
    // Tiled advances on elapsed > duration. At an exact multiple the last frame is still visible.
    const milliseconds = time * 1000;
    const ms = Math.floor(milliseconds + Math.abs(milliseconds) * Number.EPSILON);
    if (ms <= 0) return 0;
    const elapsed = (((ms - 1) % Math.round(total * 1000)) + 1) / 1000;
    return ends.findIndex((end) => elapsed <= end);
  }
  const elapsed = time % total;
  return ends.findIndex((end) => elapsed < end);
}

/** A collider shape of a cell. Coordinates are relative to the cell's centre. */
export interface CellCollider {
  /** Index in `TileSet.collision`. */
  readonly layer: number;
  readonly oneWay: boolean;
  readonly oneWayMargin: number;
  /** The side that a one-way shape is solid from: up, turned with the tile. */
  readonly upX: number;
  readonly upY: number;
  /** Covers exactly the cell. */
  readonly full: boolean;
  /** Convex, clockwise on screen. */
  readonly polygon: readonly number[];
}

export interface CellOccluder {
  /** Index in `TileSet.occlusion`. */
  readonly layer: number;
  /** Clockwise on screen, convex or not. */
  readonly polygon: readonly number[];
}

export const MAX_ANIMATION_SLOTS = 256;
const RANDOM_PHASES = 8;

/** A layer or area of a tile set with its name, and its masks as bits. */
type Resolved<T, M extends keyof T> = Omit<T, M> & { readonly name: string } & {
  readonly [K in M]?: number;
};

const samePoints = (a: readonly number[], b: readonly number[]): boolean => {
  // The same loop may start at another corner.
  for (let shift = 0; shift < b.length; shift += 2) {
    if (a.length === b.length && a.every((v, i) => v === b[(i + shift) % b.length])) return true;
  }
  return false;
};

/** Whether a checked definition has the tile of a cell. */
export function hasTile({ sources }: TileSetDef, cell: number): boolean {
  const source = sources[cellSource(cell)];
  const [column, row, alternative] = [cellColumn(cell), cellRow(cell), cellAlternative(cell)];
  if (!source || column >= source.columns || row >= source.rows) return false;
  const alternatives = source.tiles?.[`${column},${row}`]?.alternatives;
  return alternative === 0 || alternatives?.[alternative] !== undefined;
}

/** The number for a new source, higher than any that the tile set ever had: a map may still use one that is gone. */
export const nextSourceOf = ({
  sources,
  nextSource = 1,
}: Pick<TileSetDef, "sources" | "nextSource">): number =>
  Math.max(nextSource, ...Object.keys(sources).map((id) => Number(id) + 1));

/** The tile set with other sources. It remembers the next number where they do not tell. */
export function withSources(def: TileSetDef, sources: TileSetDef["sources"]): TileSetDef {
  const nextSource = nextSourceOf(def);
  const { nextSource: _, ...rest } = { ...def, sources };
  return nextSourceOf(rest) < nextSource ? { ...rest, nextSource } : rest;
}

/** A checked tile set, ready for lookups. Make one with `createTileSet`. */
export class TileSet {
  readonly grid: Grid;
  readonly sources: ReadonlyMap<number, TileSource>;
  /** Physics layers, by name. `CellCollider.layer` is the index. */
  readonly collision: readonly Resolved<CollisionLayerDef, "layer" | "mask">[];
  readonly occlusion: readonly Resolved<OcclusionLayerDef, "mask">[];
  readonly areas: readonly Resolved<AreaDef, "layers">[];
  readonly terrains: Terrains;
  readonly animations: readonly TileAnimation[];
  /** How far a picture may reach from the centre of its cell. */
  readonly reach: number;
  private readonly tiles = new Map<number, Tile>();
  private readonly transposed = new Map<number, Tile>();
  private readonly colliders = new Map<number, readonly CellCollider[]>();
  private readonly solids = new Map<number, readonly CellCollider[]>();
  private readonly occluders = new Map<number, readonly CellOccluder[]>();

  constructor(
    readonly def: TileSetDef,
    private readonly fail: (message: string) => never,
    names: NameLists = {},
  ) {
    this.grid = createGrid(def.grid);
    /** By name, with the masks in `fields` as bits. */
    const resolved = <T extends object, M extends keyof T & string>(
      part: "collision" | "occlusion" | "areas",
      record: Readonly<Record<string, T>> = {},
      { list, fields }: { readonly list: string; readonly fields: readonly M[] },
    ): Resolved<T, M>[] =>
      Object.entries(record)
        .map(([name, value]) => {
          const out: Record<string, unknown> = { ...value, name };
          for (const field of fields) {
            if (value[field] === undefined) continue;
            out[field] = maskBits(value[field] as string, list, names, (message) =>
              fail(`${part}.${name}.${field} ${message}`),
            );
          }
          return out as Resolved<T, M>;
        })
        .sort((a, b) => (a.name < b.name ? -1 : 1));
    this.collision = resolved("collision", def.collision, MASKS.collision);
    this.occlusion = resolved("occlusion", def.occlusion, MASKS.occlusion);
    this.areas = resolved("areas", def.areas, MASKS.areas);
    this.sources = new Map(
      Object.entries(def.sources).map(([id, s]) => [
        Number(id),
        {
          id: Number(id),
          name: s.name ?? id,
          texture: s.texture ?? "",
          normal: s.normal ?? "",
          columns: s.columns,
          rows: s.rows,
        },
      ]),
    );
    const animations: TileAnimation[] = [];
    let slot = 1;
    let reach = 0;
    for (const source of this.sources.values()) {
      const s = def.sources[source.id] as SourceDef;
      const [width, height] = s.tileSize ?? [this.grid.width, this.grid.height];
      reach = Math.max(reach, width, height);
      for (const [key, tile] of Object.entries(s.tiles ?? {})) {
        const [column, row] = key.split(",").map(Number) as [number, number];
        const animation =
          tile.animation && readAnimation(tile.animation, s, this, column, row, slot);
        if (animation) {
          slot += animation.slots;
          animations.push(animation);
        }
        const base = this.resolve(source, s, tile, column, row, 0, animation);
        const all = [base];
        for (const [id, alternative] of Object.entries(tile.alternatives ?? {})) {
          const { terrain: _, ...inherited } = tile;
          const merged = { ...inherited, ...alternative };
          all.push(this.resolve(source, s, merged, column, row, Number(id), animation));
        }
        for (const t of all) {
          this.tiles.set(t.cell, t);
          const far = Math.max(Math.abs(t.offsetX), Math.abs(t.offsetY));
          reach = Math.max(reach, far + Math.max(t.frame.width, t.frame.height));
        }
      }
    }
    if (slot > MAX_ANIMATION_SLOTS) {
      fail(
        `${animations.length} animated tiles need ${slot - 1} slots, the limit is ${MAX_ANIMATION_SLOTS - 1}; one with random phase takes ${RANDOM_PHASES}`,
      );
    }
    this.animations = animations;
    this.reach = reach;
    this.terrains = createTerrains(this.grid, def.terrains ?? {}, [...this.tiles.values()]);
  }

  /** The tile a cell shows. Throws for an empty cell and for a tile that is not in the set. */
  tile(cell: number): Tile {
    const tile = this.baseTile(cell);
    if (
      !((cellTransform(cell) ^ tile.transform) & TRANSPOSE) ||
      this.def.sources[tile.source.id]?.transposeAnchor !== "bottomLeft"
    )
      return tile;
    let shifted = this.transposed.get(tile.cell);
    if (!shifted) {
      const delta = (tile.frame.height - tile.frame.width) / 2;
      shifted = { ...tile, offsetX: tile.offsetX + delta, offsetY: tile.offsetY + delta };
      this.transposed.set(tile.cell, shifted);
    }
    return shifted;
  }

  private baseTile(cell: number): Tile {
    const key = cellTile(cell);
    const known = this.tiles.get(key);
    if (known) return known;
    const source = this.sources.get(cellSource(cell));
    const [column, row] = [cellColumn(cell), cellRow(cell)];
    if (!source || column >= source.columns || row >= source.rows || cellAlternative(cell) !== 0) {
      return this.fail(`there is no tile ${formatCell(cell)}`);
    }
    const s = this.def.sources[source.id] as SourceDef;
    const tile = this.resolve(source, s, {}, column, row, 0, undefined);
    this.tiles.set(key, tile);
    return tile;
  }

  has(cell: number): boolean {
    return hasTile(this.def, cell);
  }

  /** All flips of a cell together, its own and those of its alternative. */
  transformOf(cell: number): number {
    return composeTransforms(cellTransform(cell), this.baseTile(cell).transform);
  }

  collidersOf(cell: number): readonly CellCollider[] {
    return this.shapesOf(this.colliders, cell, (props) =>
      this.collision.flatMap(({ name }, layer) => {
        const shapes = props.collision?.[name];
        if (shapes === undefined) return [];
        const up = { upX: 0, upY: -1 };
        if (shapes === true) {
          const polygon = this.grid.outline;
          return [{ layer, oneWay: false, oneWayMargin: 0, ...up, full: true, polygon }];
        }
        const [upX = 0, upY = 0] = transformPolygon([0, -1], this.transformOf(cell), 0, 0);
        return shapes.flatMap(({ polygon, oneWay = false, oneWayMargin = 0 }) => {
          const turned = this.turn(cell, polygon);
          const full = samePoints(turned, this.grid.outline);
          const pieces = full
            ? [this.grid.outline]
            : convexPieces(turned).map((piece) => piece.vertices as readonly number[]);
          return pieces.map((piece) => ({
            layer,
            oneWay,
            oneWayMargin,
            ...(oneWay ? { upX: upX + 0, upY: upY + 0 } : up),
            full,
            polygon: piece,
          }));
        });
      }),
    );
  }

  /**
   * What is in the way for navigation: the colliders that are neither one-way nor sensors. None if the tile has an area,
   * which is about the whole cell.
   */
  solidsOf(cell: number): readonly CellCollider[] {
    return this.shapesOf(this.solids, cell, () =>
      this.tile(cell).area === undefined
        ? this.collidersOf(cell).filter((c) => !c.oneWay && !this.collision[c.layer]?.sensor)
        : [],
    );
  }

  occludersOf(cell: number): readonly CellOccluder[] {
    return this.shapesOf(this.occluders, cell, (props) =>
      this.occlusion.flatMap(({ name }, layer) => {
        const shapes = props.occlusion?.[name];
        if (shapes === undefined) return [];
        if (shapes === true) return [{ layer, polygon: this.grid.outline }];
        return shapes.map((polygon) => ({ layer, polygon: this.turn(cell, polygon) }));
      }),
    );
  }

  /**
   * Fills x and y for every animation slot: how far its picture is from the tile's own, in texture pixels.
   * Presentation only.
   */
  animationOffsets(seconds: number, out: Float32Array): void {
    for (const animation of this.animations) {
      const { slot, slots, offsets } = animation;
      for (let i = 0; i < slots; i++) {
        const at = animationFrameAt(animation, seconds, i);
        const [x, y] = offsets[at < 0 ? offsets.length - 1 : at]!;
        out[2 * (slot + i)] = x;
        out[2 * (slot + i) + 1] = y;
      }
    }
  }

  private propsOf(cell: number): TileProps {
    const tile =
      this.def.sources[cellSource(cell)]?.tiles?.[`${cellColumn(cell)},${cellRow(cell)}`];
    const alternative = tile?.alternatives?.[cellAlternative(cell)];
    return { ...tile, ...alternative };
  }

  private shapesOf<T>(
    cache: Map<number, readonly T[]>,
    cell: number,
    make: (props: TileProps) => readonly T[],
  ): readonly T[] {
    let shapes = cache.get(cell);
    if (!shapes) {
      this.tile(cell);
      shapes = make(this.propsOf(cell));
      cache.set(cell, shapes);
    }
    return shapes;
  }

  private turn(cell: number, polygon: readonly number[]): readonly number[] {
    const { offsetX, offsetY } = this.baseTile(cell);
    const target = this.tile(cell);
    return transformPolygon(
      clockwise(polygon),
      this.transformOf(cell),
      offsetX,
      offsetY,
      target.offsetX,
      target.offsetY,
    );
  }

  private resolve(
    source: TileSource,
    s: SourceDef,
    props: TileDef & AlternativeDef,
    column: number,
    row: number,
    alternative: number,
    animation: TileAnimation | undefined,
  ): Tile {
    const at = frameAt(s, this, column, row);
    const [columns, rows] = props.size ?? [1, 1];
    const end = frameAt(s, this, column + columns - 1, row + rows - 1);
    const [offsetX, offsetY] = props.offset ?? [0, 0];
    const area = props.area;
    return {
      cell: packCell({ source: source.id, column, row, alternative }),
      source,
      transform:
        (props.flipX ? FLIP_X : 0) | (props.flipY ? FLIP_Y : 0) | (props.transpose ? TRANSPOSE : 0),
      frame: {
        x: at.x,
        y: at.y,
        width: end.x + end.width - at.x,
        height: end.y + end.height - at.y,
      },
      tint: parseColor(props.tint ?? "#ffffff"),
      offsetX,
      offsetY,
      zIndex: props.zIndex ?? 0,
      ySortOffset: props.ySortOffset ?? 0,
      weight: props.weight ?? 1,
      area: area === undefined ? undefined : area === BLOCKED ? 0 : this.def.areas?.[area]?.area,
      data: { ...this.def.data, ...props.data },
      terrain: props.terrain,
      animation,
    };
  }
}

function frameAt(s: SourceDef, set: TileSet, column: number, row: number): Rect {
  const [width, height] = s.tileSize ?? [set.grid.width, set.grid.height];
  const [marginX, marginY] = s.margin ?? [0, 0];
  const [spacingX, spacingY] = s.spacing ?? [0, 0];
  return {
    x: marginX + column * (width + spacingX),
    y: marginY + row * (height + spacingY),
    width,
    height,
  };
}

function readAnimation(
  def: TileAnimationDef,
  s: SourceDef,
  set: TileSet,
  column: number,
  row: number,
  slot: number,
): TileAnimation {
  const own = frameAt(s, set, column, row);
  let end = 0;
  return {
    slot,
    timing: def.timing,
    slots: def.phase === "random" ? RANDOM_PHASES : 1,
    offsets: def.frames.map(({ tile }) => {
      const frame = frameAt(s, set, tile[0], tile[1]);
      return [frame.x - own.x, frame.y - own.y];
    }),
    ends: def.frames.map(({ seconds }) =>
      def.timing === "inclusiveMilliseconds"
        ? (end += Math.round(seconds * 1000)) / 1000
        : (end += seconds),
    ),
  };
}

type DataOf<T> = T extends { readonly data: infer D } ? D : never;
/** Literal types of a definition in code (`damage: 0`) stand for the whole type. */
type Widen<T> = T extends number
  ? number
  : T extends string
    ? string
    : T extends boolean
      ? boolean
      : never;

/**
 * Typed access to the custom data of one tile set. The names and types come from where the layers are declared,
 * either the JSON file or a definition in code, so a wrong name does not compile:
 *
 * ```ts
 * import type caves from "../assets/caves.tileset.json";
 * const dataOf = tileDataReader<typeof caves>();
 * const damage = dataOf(tile, "damage"); // number
 * ```
 */
export function tileDataReader<TDef extends { readonly data: object }>() {
  return <K extends keyof DataOf<TDef> & string>(tile: Tile, name: K): Widen<DataOf<TDef>[K]> => {
    const value = tile.data[name];
    if (value === undefined) {
      throw new Error(
        `[tilemap] tile ${formatCell(tile.cell)} belongs to a set without data layer "${name}"`,
      );
    }
    return value as Widen<DataOf<TDef>[K]>;
  };
}

/** Checks a definition and prepares it for lookups. `file` is for error messages. */
export function createTileSet(def: TileSetDef, file = "the tile set", names?: NameLists): TileSet {
  const r = new DataReader(def, file);
  return new TileSet(readTileSet(r), (message) => r.fail(message), names);
}
