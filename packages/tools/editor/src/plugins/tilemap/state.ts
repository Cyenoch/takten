import {
  EMPTY,
  scatterBrush,
  transformCell,
  transformPattern,
  type CellPosition,
  type Pattern,
  type TileSet,
} from "@takten/tilemap";
import type { StrokePaint, StrokeShape } from "@takten/tilemap/editing";

import { Store } from "../../client/api";

export type TileMode = StrokeShape | "select" | "pick";

export interface TileToolState {
  readonly overrideFile: string | null;
  readonly mode: TileMode;
  readonly erase: boolean;
  readonly paints: "tiles" | "terrain";
  /** Before `transform`; null until something has been chosen. */
  readonly brush: Pattern | null;
  /** Flips and turns of the brush, as in a cell. */
  readonly transform: number;
  /** Picks one of the brush's tiles for every cell. */
  readonly random: boolean;
  /** With `random`: the share of cells to leave alone, 0 to 1. */
  readonly gaps: number;
  readonly terrain: { readonly set: string; readonly terrain: string } | null;
  /** Terrains connect along the stroke only. */
  readonly path: boolean;
  readonly seed: number;
  /** Shows the other layers faintly. */
  readonly dim: boolean;
  /** Selected cells of one layer. */
  readonly selection: { readonly entity: string; readonly cells: readonly CellPosition[] } | null;
  readonly clipboard: Pattern | null;
}

export const createToolState = () =>
  new Store<TileToolState>({
    overrideFile: null,
    mode: "pencil",
    erase: false,
    paints: "tiles",
    brush: null,
    transform: 0,
    random: false,
    gaps: 0,
    terrain: null,
    path: false,
    seed: 1,
    dim: true,
    selection: null,
    clipboard: null,
  });

export type ToolStore = ReturnType<typeof createToolState>;

/** The brush as it is stamped. Only square tiles can be turned as a block. */
export function turnedBrush({ brush, transform }: TileToolState, tileset: TileSet): Pattern | null {
  if (!brush || transform === 0) return brush;
  if (tileset.grid.def.shape === "square") return transformPattern(brush, transform);
  return { ...brush, cells: Array.from(brush.cells, (cell) => transformCell(cell, transform)) };
}

/** What a stroke with this state paints; null if there is nothing that this tile set has. */
export function paintOf(
  state: TileToolState,
  tileset: TileSet,
  shape: StrokeShape,
): StrokePaint | null {
  const { erase, seed } = state;
  if (state.paints === "terrain") {
    const { terrain } = state;
    if (!terrain || !tileset.def.terrains?.[terrain.set]?.terrains[terrain.terrain]) return null;
    if (erase) return { kind: "terrain", set: terrain.set, terrain: null, seed };
    const kind = state.path && (shape === "pencil" || shape === "line") ? "terrainPath" : "terrain";
    return { kind, ...terrain, seed };
  }
  if (erase) return { kind: "tiles", brush: EMPTY };
  const pattern = turnedBrush(state, tileset);
  if (!pattern) return null;
  const cells = Array.from(pattern.cells).filter((cell) => cell !== EMPTY);
  if (!cells.every((cell) => tileset.has(cell))) return null;
  if (state.random) {
    const weight = cells.reduce((sum, cell) => sum + tileset.tile(cell).weight, 0);
    const skipWeight = (weight * state.gaps) / (1 - state.gaps);
    return { kind: "tiles", brush: scatterBrush(tileset, cells, { seed, skipWeight }) };
  }
  if (pattern.cells.length === 1) return { kind: "tiles", brush: pattern.cells[0] as number };
  return { kind: "pattern", pattern };
}
