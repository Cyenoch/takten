import { EMPTY } from "./cell";
import { Changes, positionKey, type CellChange, type CellPosition, type CellReader } from "./edit";
import type { Grid } from "./grid";
import type { TerrainNeed, TerrainSet } from "./terrains";
import type { TileSet } from "./tileset";

export interface TerrainPaint {
  readonly set: string;
  /** Null erases. */
  readonly terrain: string | null;
  /** Decides between tiles that fit equally well. */
  readonly seed: number;
}

const SIZE_BITS = 5;
const BLOCK = 1 << SIZE_BITS;
const LISTED = 0x8000;

/** Terrains of cells as their numbers in the set, read when they are first asked for. */
class TerrainField {
  /** Number + 1, 0 where it has not been read, with `LISTED` for cells whose tile has to be chosen. */
  private readonly blocks = new Map<number, Uint16Array>();
  private block: Uint16Array = new Uint16Array(0);
  private cx = NaN;
  private cy = NaN;

  constructor(
    private readonly cells: CellReader,
    private readonly set: TerrainSet,
  ) {}

  at(x: number, y: number): number {
    const i = this.find(x, y);
    const known = (this.block[i] as number) & ~LISTED;
    if (known !== 0) return known - 1;
    const number = this.set.numberOf(this.cells.get(x, y));
    (this.block[i] as number) |= number + 1;
    return number;
  }

  paint(x: number, y: number, number: number): void {
    const i = this.find(x, y);
    this.block[i] = ((this.block[i] as number) & LISTED) | (number + 1);
  }

  /** False if the cell was listed before. */
  list(x: number, y: number): boolean {
    const i = this.find(x, y);
    if ((this.block[i] as number) & LISTED) return false;
    (this.block[i] as number) |= LISTED;
    return true;
  }

  private find(x: number, y: number): number {
    const cx = x >> SIZE_BITS;
    const cy = y >> SIZE_BITS;
    if (cx !== this.cx || cy !== this.cy) {
      const key = positionKey(cx, cy);
      let block = this.blocks.get(key);
      if (!block) {
        block = new Uint16Array(BLOCK * BLOCK);
        this.blocks.set(key, block);
      }
      this.block = block;
      this.cx = cx;
      this.cy = cy;
    }
    return ((y & (BLOCK - 1)) << SIZE_BITS) | (x & (BLOCK - 1));
  }
}

/**
 * Gives cells a terrain and picks tiles so that they connect to each other and to their neighbours, whose tiles change
 * along. Neighbours that still fit stay as they are.
 */
export function paintTerrain(
  cells: CellReader,
  tileset: TileSet,
  positions: Iterable<CellPosition>,
  { set: setName, terrain, seed }: TerrainPaint,
): CellChange[] {
  const set = tileset.terrains.set(setName);
  const { around } = set;
  const field = new TerrainField(cells, set);
  const number = terrain === null ? 0 : set.numberOfName(terrain);
  // Cells whose tile has to be chosen, as x, y, x, y.
  const listed: number[] = [];
  for (const { x, y } of positions) {
    field.paint(x, y, number);
    if (field.list(x, y)) listed.push(x, y);
  }
  const painted = listed.length;
  for (let i = 0; i < painted; i += 2) {
    const x = listed[i] as number;
    const y = listed[i + 1] as number;
    const offsets = around.all[((y & 1) << 1) | (x & 1)] as Int8Array;
    for (let n = 0; n < offsets.length; n += 2) {
      const nx = x + (offsets[n] as number);
      const ny = y + (offsets[n + 1] as number);
      if (field.list(nx, ny)) listed.push(nx, ny);
    }
  }

  const changes: CellChange[] = [];
  const pattern: number[] = [];
  for (let i = 0; i < listed.length; i += 2) {
    const x = listed[i] as number;
    const y = listed[i + 1] as number;
    const own = field.at(x, y);
    // Empty neighbours and those of other sets stay as they are.
    if (own === 0 && i >= painted) continue;
    const before = cells.get(x, y);
    let after = EMPTY;
    if (own !== 0) {
      const offsets = around.compared[((y & 1) << 1) | (x & 1)] as Int8Array;
      pattern[0] = own;
      for (let n = 0; n < offsets.length; n += 2) {
        const near = field.at(x + (offsets[n] as number), y + (offsets[n + 1] as number));
        pattern[(n >> 1) + 1] = near;
      }
      after = set.pick(set.fittingPattern(pattern), before, x, y, seed);
    }
    if (after !== before) changes.push({ x, y, before, after });
  }
  return changes;
}

/**
 * Draws a road, river or fence: each cell connects to the one before and after it on the path and to what it was
 * connected to already, but not to other cells of the terrain that happen to be next to it.
 */
export function paintTerrainPath(
  cells: CellReader,
  tileset: TileSet,
  path: readonly CellPosition[],
  { set: setName, terrain, seed }: TerrainPaint & { readonly terrain: string },
): CellChange[] {
  const { grid } = tileset;
  const set = tileset.terrains.set(setName);
  const open = new Map<number, { readonly at: CellPosition; readonly sides: Set<number> }>();
  path.forEach((at, i) => {
    const key = positionKey(at.x, at.y);
    const entry = open.get(key) ?? { at, sides: connectedSides(cells, set, grid, at, terrain) };
    open.set(key, entry);
    for (const other of [path[i - 1], path[i + 1]]) {
      if (!other || (other.x === at.x && other.y === at.y)) continue;
      const side = grid.sideNames.findIndex((_, s) => {
        const p = grid.neighbor({ x: 0, y: 0 }, at.x, at.y, s);
        return p.x === other.x && p.y === other.y;
      });
      if (side < 0) {
        throw new Error(
          `[tilemap] a terrain path must go from side to side, but (${at.x}, ${at.y}) and (${other.x}, ${other.y}) share none`,
        );
      }
      entry.sides.add(side);
    }
  });
  const changes = new Changes(cells);
  for (const { at, sides } of open.values()) {
    const need: TerrainNeed = {
      terrain,
      sides: grid.sideNames.map((_, i) => (sides.has(i) ? terrain : "")),
      corners: grid.cornerNames.map(() => ""),
    };
    changes.set(at.x, at.y, set.pick(set.fitting(need), cells.get(at.x, at.y), at.x, at.y, seed));
  }
  return changes.done();
}

function connectedSides(
  cells: CellReader,
  set: TerrainSet,
  grid: Grid,
  { x, y }: CellPosition,
  terrain: string,
): Set<number> {
  const cell = cells.get(x, y);
  const sides = new Set<number>();
  if (set.terrainOf(cell) !== terrain) return sides;
  grid.sideNames.forEach((_, i) => {
    const p = grid.neighbor({ x: 0, y: 0 }, x, y, i);
    if (set.connects(cell, i) && set.terrainOf(cells.get(p.x, p.y)) === terrain) sides.add(i);
  });
  return sides;
}
