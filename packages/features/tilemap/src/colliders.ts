import { box, chain, polygon, type Shape2D } from "@takten/physics2d";

import { EMPTY } from "./cell";
import type { Grid } from "./grid";
import { CHUNK_CELLS, CHUNK_SIZE } from "./map";
import { mergeOutlines } from "./shapes";
import type { CellCollider, TileSet } from "./tileset";

/** A collider of a chunk, in the space of the layer. */
export interface ChunkCollider {
  /** Index in `TileSet.collision`. */
  readonly layer: number;
  readonly oneWay: boolean;
  readonly oneWayMargin: number;
  /** The side that it is solid from if it is one-way. */
  readonly upX: number;
  readonly upY: number;
  readonly shape: Shape2D;
  readonly x: number;
  readonly y: number;
}

/** A rectangle inside a cell, as edges relative to the cell's centre. */
interface Edges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

function asRectangle(points: readonly number[]): Edges | undefined {
  if (points.length !== 8) return undefined;
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  const r: Edges = {
    left: Math.min(...xs),
    top: Math.min(...ys),
    right: Math.max(...xs),
    bottom: Math.max(...ys),
  };
  const atCorners = xs.every(
    (x, i) => (x === r.left || x === r.right) && (ys[i] === r.top || ys[i] === r.bottom),
  );
  return atCorners ? r : undefined;
}

/** Cells that can be joined with equal ones next to them. */
interface Mask {
  readonly collider: CellCollider;
  readonly edges: Edges | undefined;
  readonly growsRight: boolean;
  readonly growsDown: boolean;
  readonly cells: Uint8Array;
}

/**
 * As few colliders as greedy merging finds for a chunk of cells. Together they cover exactly the solid parts.
 *
 * - Square and diamond grids: whole cells become rectangles (on diamond grids: parallelograms) of cells; slabs that
 *   reach from one side of the cell to the other join in that direction; everything else stays one collider per cell.
 *   Where rows (or columns) of squares are shifted, they join along these only.
 * - Hexagonal and staggered grids: lines around connected cells, because their blocks are not convex.
 * - Whole one-way cells join along their top only: each row has its own to stand on.
 */
export function chunkColliders(
  tileset: TileSet,
  chunk: { readonly cx: number; readonly cy: number; readonly cells: Uint32Array },
): ChunkCollider[] {
  const { grid } = tileset;
  if (tileset.collision.length === 0) return [];
  const originX = chunk.cx * CHUNK_SIZE;
  const originY = chunk.cy * CHUNK_SIZE;
  const { def } = grid;
  const square = def.shape === "square";
  const lattice = square || (def.shape === "isometric" && def.offset === undefined);
  const joinsRight = lattice && !def.offset?.endsWith("Columns");
  const joinsDown = lattice && !def.offset?.endsWith("Rows");
  const wholeCell: Edges = {
    left: -def.width / 2,
    top: -def.height / 2,
    right: def.width / 2,
    bottom: def.height / 2,
  };
  const out: ChunkCollider[] = [];
  const masks = new Map<string, Mask>();
  /** Of cells that are in masks only: there are many of the same kind. */
  const masksOf = new Map<number, readonly Mask[]>();
  const outlines = new Map<number, (readonly number[])[]>();
  const p = { x: 0, y: 0 };

  for (let i = 0; i < CHUNK_CELLS; i++) {
    const cell = chunk.cells[i] as number;
    if (cell === EMPTY) continue;
    const known = masksOf.get(cell);
    if (known) {
      for (const { cells } of known) cells[i] = 1;
      continue;
    }
    const colliders = tileset.collidersOf(cell);
    const joined: Mask[] = [];
    for (const collider of colliders) {
      const { layer, oneWay, oneWayMargin, upX, upY, full } = collider;
      grid.cellToLocal(p, originX + (i & 31), originY + (i >> 5));
      if (!lattice && !oneWay) {
        const moved = collider.polygon.map((v, k) => v + (k % 2 === 0 ? p.x : p.y));
        const list = outlines.get(layer);
        if (list) list.push(moved);
        else outlines.set(layer, [moved]);
        continue;
      }
      const edges = !square ? undefined : full ? wholeCell : asRectangle(collider.polygon);
      const wide = edges && edges.left === -def.width / 2 && edges.right === def.width / 2;
      const tall = edges && edges.top === -def.height / 2 && edges.bottom === def.height / 2;
      const growsRight = joinsRight && !(oneWay && upX !== 0) && (full || wide === true);
      const growsDown = joinsDown && !(oneWay && upY !== 0) && (full || tall === true);
      if (!growsRight && !growsDown) {
        const shape = shapeOf(collider.polygon, edges);
        out.push({ layer, oneWay, oneWayMargin, upX, upY, shape, ...centreOf(p, edges) });
        continue;
      }
      const key = `${layer}/${oneWay}/${oneWayMargin}/${upX}/${upY}/${full ? "full" : JSON.stringify(edges)}`;
      let mask = masks.get(key);
      if (!mask) {
        mask = { collider, edges, growsRight, growsDown, cells: new Uint8Array(CHUNK_CELLS) };
        masks.set(key, mask);
      }
      mask.cells[i] = 1;
      joined.push(mask);
    }
    if (joined.length === colliders.length) masksOf.set(cell, joined);
  }

  for (const mask of masks.values()) {
    eachBlock(mask, (x, y, columns, rows) => {
      out.push({
        layer: mask.collider.layer,
        oneWay: mask.collider.oneWay,
        oneWayMargin: mask.collider.oneWayMargin,
        upX: mask.collider.upX,
        upY: mask.collider.upY,
        ...blockShape(grid, mask.edges, originX + x, originY + y, columns, rows),
      });
    });
  }
  for (const [layer, polygons] of outlines) {
    // Around the middle of the chunk: vertices have single precision.
    grid.cellToLocal(p, originX + CHUNK_SIZE / 2, originY + CHUNK_SIZE / 2);
    const { x, y } = p;
    for (const loop of mergeOutlines(polygons)) {
      const points = loop.map((v, k) => v - (k % 2 === 0 ? x : y));
      for (const shape of chain(points, { closed: true })) {
        out.push({ layer, oneWay: false, oneWayMargin: 0, upX: 0, upY: -1, shape, x, y });
      }
    }
  }
  return out;
}

const shapeOf = (points: readonly number[], edges: Edges | undefined): Shape2D =>
  edges ? box((edges.right - edges.left) / 2, (edges.bottom - edges.top) / 2) : polygon(points);

const centreOf = (cell: { x: number; y: number }, edges: Edges | undefined) => ({
  x: cell.x + (edges ? (edges.left + edges.right) / 2 : 0),
  y: cell.y + (edges ? (edges.top + edges.bottom) / 2 : 0),
});

/** Cuts the marked cells into blocks, each as wide and then as high as it can be. */
function eachBlock(
  { cells, growsRight, growsDown }: Mask,
  visit: (x: number, y: number, columns: number, rows: number) => void,
): void {
  const isFree = (x: number, y: number, columns: number): boolean => {
    for (let i = 0; i < columns; i++) if (cells[y * CHUNK_SIZE + x + i] !== 1) return false;
    return true;
  };
  for (let y = 0; y < CHUNK_SIZE; y++) {
    for (let x = 0; x < CHUNK_SIZE; x++) {
      if (!isFree(x, y, 1)) continue;
      let columns = 1;
      while (growsRight && x + columns < CHUNK_SIZE && isFree(x + columns, y, 1)) columns++;
      let rows = 1;
      while (growsDown && y + rows < CHUNK_SIZE && isFree(x, y + rows, columns)) rows++;
      for (let row = y; row < y + rows; row++) {
        cells.fill(2, row * CHUNK_SIZE + x, row * CHUNK_SIZE + x + columns);
      }
      visit(x, y, columns, rows);
    }
  }
}

function blockShape(
  grid: Grid,
  edges: Edges | undefined,
  x: number,
  y: number,
  columns: number,
  rows: number,
): Pick<ChunkCollider, "shape" | "x" | "y"> {
  const { def, width, height } = grid;
  if (def.shape === "square") {
    const e = edges as Edges;
    const { x: cx, y: cy } = grid.cellToLocal({ x: 0, y: 0 }, x, y);
    const left = cx + e.left;
    const right = cx + (columns - 1) * width + e.right;
    const top = cy + e.top;
    const bottom = cy + (rows - 1) * height + e.bottom;
    return {
      shape: box((right - left) / 2, (bottom - top) / 2),
      x: (left + right) / 2,
      y: (top + bottom) / 2,
    };
  }
  // Half the block along each axis of the diamond grid.
  const [ax, ay] = [(columns * width) / 4, (columns * height) / 4];
  const [bx, by] = [(-rows * width) / 4, (rows * height) / 4];
  return {
    shape: polygon([-ax - bx, -ay - by, ax - bx, ay - by, ax + bx, ay + by, bx - ax, by - ay]),
    x: ((2 * x + columns - 2 * y - rows) * width) / 4,
    y: ((2 * x + columns + 2 * y + rows) * height) / 4,
  };
}
