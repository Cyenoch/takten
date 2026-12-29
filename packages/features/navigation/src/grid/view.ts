import { BLOCKS_PER_SIDE, MapBlocks, type ConnectedLink } from "../blocks";
import type { Carved } from "../surroundings";
import { gridCell, type NavGrid } from "./grid";
import { AREA_BLOCKED, MAX_AREAS } from "../areas";
import { COST_STRAIGHT, octile } from "./search";

/** A link with the cells at its ends. */
export interface GridLink extends ConnectedLink {
  readonly from: number;
  readonly to: number;
  readonly length: number;
  /** Rounded positive price for discrete steps and flow fields. */
  readonly stepCost: number;
}

/** The grid as searches see it: cells with obstacles carved out, and links. Derived, outside the Arena. */
export class GridView {
  cols = 0;
  rows = 0;
  floors = 1;
  get planeSize() {
    return this.cols * this.rows;
  }
  get cellCount() {
    return this.planeSize * this.floors;
  }
  cellSize = 1;
  originX = 0;
  originY = 0;
  readonly cells: Uint8Array;
  /** Areas that some cell has. */
  readonly present = new Uint8Array(MAX_AREAS);
  links: GridLink[] = [];
  /** Links by the cell they leave from and by the cell they lead to; undefined where there are none. */
  readonly linksFrom = new Map<number, number[]>();
  readonly linksTo = new Map<number, number[]>();
  /** Keeps the A* estimate a lower bound when a link is cheaper than walking its distance. */
  estimateScale = 1;
  /** Lower bound per world unit, including free links and ends away from cell centres. */
  leastCost = 1;

  constructor(maxCells: number) {
    this.cells = new Uint8Array(maxCells);
  }

  load(grid: NavGrid, carved: readonly Carved[]): void {
    this.cols = grid.cols;
    this.rows = grid.rows;
    this.floors = grid.floors;
    this.cellSize = grid.cellSize;
    this.originX = grid.originX;
    this.originY = grid.originY;
    this.cells.set(grid.cells);
    for (const { area, outline, floor } of carved) {
      if (floor < this.floors) this.carve(area, outline, floor);
    }
  }

  /**
   * Becomes `from` without the cells that have a blocked one, or the edge of the map, within `rings` cells around them. A
   * link stays if both of its ends do.
   */
  shrink(from: GridView, rings: number, costs: Float64Array): void {
    const { cols, rows } = from;
    this.cols = cols;
    this.rows = rows;
    this.floors = from.floors;
    this.cellSize = from.cellSize;
    this.originX = from.originX;
    this.originY = from.originY;
    const { cells } = this;
    const width = 2 * rings + 1;
    cells.fill(0);
    // Open cells above each column, for rows in which all of the width is open.
    const above = new Int32Array(cols);
    for (let row = 0; row < rows * this.floors; row++) {
      if (row % rows === 0) above.fill(0);
      for (let col = 0, open = 0; col < cols; col++) {
        const passable = (costs[from.cells[row * cols + col] as number] as number) > 0;
        open = passable ? open + 1 : 0;
        const middle = col - rings;
        if (middle < 0) continue;
        above[middle] = open >= width ? (above[middle] as number) + 1 : 0;
        if ((above[middle] as number) < width) continue;
        const cell = (row - rings) * cols + middle;
        cells[cell] = from.cells[cell] as number;
      }
    }
    this.setLinks(from.links.filter((l) => cells[l.from] !== 0 && cells[l.to] !== 0));
  }

  /** Counts cells and links in `blocks`. */
  count(blocks: MapBlocks): void {
    const { cols, rows, cells, cellSize, present } = this;
    present.fill(0);
    const side = blockCells(cols, rows, this.floors);
    blocks.size = side * cellSize;
    blocks.originX = this.originX;
    blocks.originY = this.originY;
    blocks.floorRows = Math.ceil(rows / side);
    blocks.hash.fill(0);
    blocks.open.fill(0);
    let cell = 0;
    for (let floor = 0; floor < this.floors; floor++) {
      for (let row = 0; row < rows; row++) {
        const line = blocks.index(0, Math.floor(row / side), floor);
        for (let col = 0; col < cols; col++, cell++) {
          const block = line + Math.floor(col / side);
          const area = cells[cell] as number;
          present[area] = 1;
          blocks.hash[block] = Math.imul((blocks.hash[block] as number) ^ (area + 1), 0x01000193);
        }
      }
    }
    for (const l of this.links) blocks.addLink(l, 0, 1);
  }

  cellAt(x: number, y: number, floor = 0): number {
    return gridCell(this, x, y, floor);
  }

  centerX(cell: number): number {
    return this.originX + ((cell % this.cols) + 0.5) * this.cellSize;
  }

  centerY(cell: number): number {
    return this.originY + ((Math.floor(cell / this.cols) % this.rows) + 0.5) * this.cellSize;
  }

  setLinks(links: readonly GridLink[]): void {
    this.links = [...links];
    this.linksFrom.clear();
    this.linksTo.clear();
    this.estimateScale = 1;
    this.leastCost = 1;
    links.forEach((l, i) => {
      append(this.linksFrom, l.from, i);
      append(this.linksTo, l.to, i);
      const walk = octile(this, l.from, l.to);
      if (walk > 0) this.estimateScale = Math.min(this.estimateScale, l.stepCost / walk);
      if (l.length > 0) this.leastCost = Math.min(this.leastCost, l.cost / l.length);
    });
  }

  /** At least a tenth of a step, so that no way is free. */
  stepCost(worldCost: number): number {
    const cost = (COST_STRAIGHT * worldCost) / this.cellSize;
    return Math.max(Math.round(cost * 16) / 16, COST_STRAIGHT / 10);
  }

  /** Every open cell that an outline touches becomes this area. */
  private carve(area: number, outline: readonly number[], floor: number): void {
    const { cols, rows, cellSize, cells } = this;
    const px: number[] = [];
    const py: number[] = [];
    for (let i = 0; i < outline.length; i += 2) {
      px.push(((outline[i] as number) - this.originX) / cellSize);
      py.push(((outline[i + 1] as number) - this.originY) / cellSize);
    }
    const minCol = Math.max(0, Math.floor(Math.min(...px)));
    const maxCol = Math.min(cols - 1, Math.floor(Math.max(...px)));
    const minRow = Math.max(0, Math.floor(Math.min(...py)));
    const maxRow = Math.min(rows - 1, Math.floor(Math.max(...py)));
    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        const cell = (floor * rows + row) * cols + col;
        if (cells[cell] !== AREA_BLOCKED && touchesCell(px, py, col, row)) cells[cell] = area;
      }
    }
  }
}

/** Cells along a side of a block: so few that every block has a number of its own. */
export function blockCells(cols: number, rows: number, floors: number): number {
  // Give each floor its own block rows whenever the fixed change table has room.
  const perFloor = Math.max(1, Math.floor(BLOCKS_PER_SIDE / floors));
  return Math.ceil(Math.max(cols / BLOCKS_PER_SIDE, rows / perFloor));
}

function append(map: Map<number, number[]>, key: number, value: number): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** Whether a polygon overlaps the unit square at (col, row): one of its edges crosses it, or it is around it. */
function touchesCell(
  px: readonly number[],
  py: readonly number[],
  col: number,
  row: number,
): boolean {
  let around = false;
  for (let i = 0, j = px.length - 1; i < px.length; j = i++) {
    const ax = (px[j] as number) - col;
    const ay = (py[j] as number) - row;
    const bx = (px[i] as number) - col;
    const by = (py[i] as number) - row;
    let t0 = 0;
    let t1 = 1;
    for (const [a, d] of [
      [ax, bx - ax],
      [ay, by - ay],
    ] as const) {
      if (d === 0) {
        if (a <= 0 || a >= 1) t1 = -1;
        continue;
      }
      t0 = Math.max(t0, Math.min(-a / d, (1 - a) / d));
      t1 = Math.min(t1, Math.max(-a / d, (1 - a) / d));
    }
    if (t0 < t1) return true;
    if (ay > 0.5 !== by > 0.5 && 0.5 < ax + ((0.5 - ay) * (bx - ax)) / (by - ay)) around = !around;
  }
  return around;
}
