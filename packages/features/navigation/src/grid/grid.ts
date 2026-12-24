import { defineBinaryResource, f64, u32, type World } from "@takten/ecs";

import { AREA_BLOCKED, AREA_GROUND, checkArea } from "../areas";

/** Shape of the grid. Lives in the Arena together with the cells, so edits roll back. */
export const NavGridInfo = defineBinaryResource("NavGridInfo", {
  cols: u32(0),
  rows: u32(0),
  cellSize: f64(1),
  originX: f64(0),
  originY: f64(0),
});

export interface NavGridShape {
  readonly cols: number;
  readonly rows: number;
  readonly cellSize: number;
  /** World position of the top-left corner; defaults to (0, 0). */
  readonly originX?: number;
  readonly originY?: number;
}

/**
 * Area of every cell, row by row: cell = row * cols + col. Cells are world-space squares and everything outside
 * the grid is blocked. Carving obstacles are not written here: they only affect queries.
 */
export class NavGrid {
  private readonly info;

  constructor(
    private readonly world: World,
    /** Area by cell. Read it freely; write it through the methods. */
    readonly cells: Uint8Array,
    private readonly onEdit: () => void,
  ) {
    this.info = world.resource(NavGridInfo);
  }

  get cols(): number {
    return this.info.cols;
  }
  get rows(): number {
    return this.info.rows;
  }
  get cellSize(): number {
    return this.info.cellSize;
  }
  get originX(): number {
    return this.info.originX;
  }
  get originY(): number {
    return this.info.originY;
  }

  /** Cell containing a world position, or -1 outside the grid. */
  cellAt(x: number, y: number): number {
    const { cols, rows, cellSize, originX, originY } = this.info;
    const col = Math.floor((x - originX) / cellSize);
    const row = Math.floor((y - originY) / cellSize);
    return col >= 0 && row >= 0 && col < cols && row < rows ? row * cols + col : -1;
  }

  /** World x of a cell's centre. */
  centerX(cell: number): number {
    return this.info.originX + ((cell % this.info.cols) + 0.5) * this.info.cellSize;
  }

  /** World y of a cell's centre. */
  centerY(cell: number): number {
    return this.info.originY + (Math.floor(cell / this.info.cols) + 0.5) * this.info.cellSize;
  }

  /** Whether a number is the index of a cell of the current grid. */
  isCell(cell: number): boolean {
    return Number.isInteger(cell) && cell >= 0 && cell < this.info.cols * this.info.rows;
  }

  /** Area of a cell; blocked outside the grid. */
  areaAt(col: number, row: number): number {
    const { cols, rows } = this.info;
    if (!(col >= 0 && row >= 0 && col < cols && row < rows)) return AREA_BLOCKED;
    return this.cells[row * cols + col] as number;
  }

  isWalkable(col: number, row: number): boolean {
    return this.areaAt(col, row) !== AREA_BLOCKED;
  }

  setArea(col: number, row: number, area: number): void {
    const { cols, rows } = this.info;
    const inside = col >= 0 && row >= 0 && col < cols && row < rows;
    if (!inside || !Number.isInteger(col) || !Number.isInteger(row)) {
      throw new Error(`[navigation] (${col}, ${row}) is not a cell of the ${cols}x${rows} grid`);
    }
    checkArea(area);
    const cell = row * cols + col;
    if (this.cells[cell] === area) return;
    this.world.markMutated();
    this.cells[cell] = area;
    this.onEdit();
  }

  /** Blocks a cell, or makes it normal ground. */
  setWalkable(col: number, row: number, walkable: boolean): void {
    this.setArea(col, row, walkable ? AREA_GROUND : AREA_BLOCKED);
  }

  /** Sets every cell from a callback that returns an area, or whether the cell is walkable. */
  fill(areaOf: (col: number, row: number) => number | boolean): void {
    const { cols, rows } = this.info;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const area = Number(areaOf(col, row));
        checkArea(area);
        const cell = row * cols + col;
        if (this.cells[cell] === area) continue;
        this.world.markMutated();
        this.cells[cell] = area;
      }
    }
    this.onEdit();
  }

  /** Gives the grid a new shape with every cell walkable, e.g. when a level loads. */
  reset(shape: NavGridShape): void {
    const { cols, rows, cellSize, originX = 0, originY = 0 } = shape;
    const valid = Number.isInteger(cols) && Number.isInteger(rows) && cols > 0 && rows > 0;
    if (!valid || !(cellSize > 0)) {
      throw new Error(`[navigation] invalid grid: ${cols}x${rows} cells of size ${cellSize}`);
    }
    if (cols * rows > this.cells.length) {
      throw new Error(
        `[navigation] a ${cols}x${rows} grid needs ${cols * rows} cells, but maxCells is ${this.cells.length}`,
      );
    }
    Object.assign(this.info, { cols, rows, cellSize, originX, originY });
    this.world.markMutated();
    this.cells.fill(AREA_GROUND, 0, cols * rows);
    this.cells.fill(AREA_BLOCKED, cols * rows);
    this.onEdit();
  }
}
