import { defineBinaryResource, f64, u32, type World } from "@takten/ecs";

import { AREA_BLOCKED, AREA_GROUND, checkArea } from "../areas";

/** Shape of the grid. Lives in the Arena together with the cells, so edits roll back. */
export const NavGridInfo = defineBinaryResource("NavGridInfo", {
  cols: u32(0),
  rows: u32(0),
  floors: u32(1),
  cellSize: f64(1),
  originX: f64(0),
  originY: f64(0),
});

export interface NavGridShape {
  readonly cols: number;
  readonly rows: number;
  /** Floors share the same horizontal origin, dimensions and cell size. Default: 1. */
  readonly floors?: number;
  readonly cellSize: number;
  /** World position of the top-left corner; defaults to (0, 0). */
  readonly originX?: number;
  readonly originY?: number;
}

/**
 * Area of every cell, row by row within each floor. Cells are world-space squares and everything outside
 * the grid is blocked. Carving obstacles are not written here: they only affect queries.
 */
export class NavGrid {
  private readonly info;

  constructor(
    /** ECS owner of this map and its NavLink and NavObstacle entities. */
    readonly world: World,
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
  get floors(): number {
    return this.info.floors;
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
  cellAt(x: number, y: number, floor = 0): number {
    return gridCell(this.info, x, y, floor);
  }

  /** Floor of a cell, or -1 outside the grid. */
  floorOf(cell: number): number {
    return this.isCell(cell) ? Math.floor(cell / (this.info.cols * this.info.rows)) : -1;
  }

  /** World x of a cell's centre. */
  centerX(cell: number): number {
    return this.info.originX + ((cell % this.info.cols) + 0.5) * this.info.cellSize;
  }

  /** World y of a cell's centre. */
  centerY(cell: number): number {
    return (
      this.info.originY +
      ((Math.floor(cell / this.info.cols) % this.info.rows) + 0.5) * this.info.cellSize
    );
  }

  /** Whether a number is the index of a cell of the current grid. */
  isCell(cell: number): boolean {
    return (
      Number.isInteger(cell) &&
      cell >= 0 &&
      cell < this.info.cols * this.info.rows * this.info.floors
    );
  }

  /** Area of a cell; blocked outside the grid. */
  areaAt(col: number, row: number, floor = 0): number {
    return this.cells[indexOf(this.info, col, row, floor)] ?? AREA_BLOCKED;
  }

  isWalkable(col: number, row: number, floor = 0): boolean {
    return this.areaAt(col, row, floor) !== AREA_BLOCKED;
  }

  setArea(col: number, row: number, area: number, floor = 0): void {
    const cell = indexOf(this.info, col, row, floor);
    if (cell < 0) {
      throw new Error(
        `[navigation] (${col}, ${row}) on floor ${floor} is not a cell of the ${this.cols}x${this.rows}x${this.floors} grid`,
      );
    }
    checkArea(area);
    if (this.cells[cell] === area) return;
    this.world.markMutated();
    this.cells[cell] = area;
    this.onEdit();
  }

  /** Blocks a cell, or makes it normal ground. */
  setWalkable(col: number, row: number, walkable: boolean, floor = 0): void {
    this.setArea(col, row, walkable ? AREA_GROUND : AREA_BLOCKED, floor);
  }

  /** Sets every cell from a callback that returns an area, or whether the cell is walkable. */
  fill(areaOf: (col: number, row: number, floor: number) => number | boolean): void {
    const { cols, rows, floors } = this.info;
    const next = new Uint8Array(cols * rows * floors);
    let cell = 0;
    for (let floor = 0; floor < floors; floor++) {
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
          const area = Number(areaOf(col, row, floor));
          checkArea(area);
          next[cell++] = area;
        }
      }
    }
    this.world.markMutated();
    this.cells.set(next);
    this.onEdit();
  }

  /** Gives the grid a new shape with every cell walkable, e.g. when a level loads. */
  reset(shape: NavGridShape): void {
    const { cols, rows, floors = 1, cellSize, originX = 0, originY = 0 } = shape;
    const count = gridCapacity(shape);
    if (count > this.cells.length) {
      throw new Error(
        `[navigation] a ${cols}x${rows}x${floors} grid needs ${count} cells, but maxCells is ${this.cells.length}`,
      );
    }
    Object.assign(this.info, { cols, rows, floors, cellSize, originX, originY });
    this.world.markMutated();
    this.cells.fill(AREA_GROUND, 0, count);
    this.cells.fill(AREA_BLOCKED, count);
    this.onEdit();
  }
}

export function gridCapacity({
  cols,
  rows,
  floors = 1,
  cellSize,
  originX = 0,
  originY = 0,
}: NavGridShape) {
  const count = cols * rows * floors;
  if (
    ![cols, rows, floors].every((n) => Number.isInteger(n) && n > 0) ||
    floors > 65536 ||
    count > 0x7fffffff ||
    !(cellSize > 0) ||
    ![cellSize, originX, originY].every(Number.isFinite)
  ) {
    throw new Error(
      `[navigation] invalid grid: ${cols}x${rows}x${floors} cells of size ${cellSize} at (${originX}, ${originY})`,
    );
  }
  return count;
}

function indexOf(grid: Required<NavGridShape>, col: number, row: number, floor: number) {
  return Number.isInteger(col) &&
    col >= 0 &&
    col < grid.cols &&
    Number.isInteger(row) &&
    row >= 0 &&
    row < grid.rows &&
    Number.isInteger(floor) &&
    floor >= 0 &&
    floor < grid.floors
    ? (floor * grid.rows + row) * grid.cols + col
    : -1;
}

export function gridCell(grid: Required<NavGridShape>, x: number, y: number, floor: number) {
  return indexOf(
    grid,
    Math.floor((x - grid.originX) / grid.cellSize),
    Math.floor((y - grid.originY) / grid.cellSize),
    floor,
  );
}
