import { v2, type Rect, type Vec2 } from "@takten/math";

/**
 * Which rows or columns are shifted by half a cell. Rows give pointy-top hexagons and columns flat-top ones.
 */
export const GRID_OFFSETS = ["oddRows", "evenRows", "oddColumns", "evenColumns"] as const;
export type GridOffset = (typeof GRID_OFFSETS)[number];

/** Sizes are those of one cell's bounding box, in pixels. */
export type GridDef =
  | {
      readonly shape: "square";
      readonly width: number;
      readonly height: number;
      /** With it every other row or column is moved by half a cell, like bricks: a cell then has six sides. */
      readonly offset?: GridOffset;
    }
  | {
      readonly shape: "isometric";
      readonly width: number;
      readonly height: number;
      /** Without it x runs down-right and y down-left (a diamond map). With it the map is a staggered rectangle. */
      readonly offset?: GridOffset;
    }
  | {
      readonly shape: "hexagonal";
      readonly width: number;
      readonly height: number;
      readonly offset: GridOffset;
      /** Length of the two upright sides (level ones, when columns are shifted). Default: half the cell. */
      readonly side?: number;
    };

/** One side of a cell and the cell on the other side of it. */
interface Side {
  readonly name: string;
  readonly dx: number;
  readonly dy: number;
  /** The same from a cell in a shifted row or column. */
  readonly shiftedDx: number;
  readonly shiftedDy: number;
}

/**
 * Cells and positions on one grid. Positions are relative to the layer, y down. Cell (0, 0) of a square, staggered or
 * hexagonal grid has its bounding box at (0, 0); on a diamond map its top corner is at (0, 0).
 * Plain arithmetic, so every result is bit-exact across engines.
 */
export interface Grid {
  readonly def: GridDef;
  readonly width: number;
  readonly height: number;
  /** Centre of a cell. */
  cellToLocal(out: Vec2, x: number, y: number): Vec2;
  /** The cell that covers a position. A border belongs to the cell below or right of it. */
  localToCell(out: Vec2, x: number, y: number): Vec2;
  /** Corners of a cell relative to its centre, clockwise on screen. Side `i` ends at corner `i`. */
  readonly outline: readonly number[];
  /** Clockwise on screen. Corner `i` is between side `i` and the next one. */
  readonly sideNames: readonly string[];
  readonly cornerNames: readonly string[];
  /** The cell across side `side`. */
  neighbor(out: Vec2, x: number, y: number, side: number): Vec2;
  /** The cells that meet at corner `corner`, besides (x, y) itself: two on a hexagonal grid, three otherwise. */
  aroundCorner(x: number, y: number, corner: number): Vec2[];
  /** Bounding box of a block of cells. */
  boundsOf(x: number, y: number, columns: number, rows: number): Rect;
}

const side = (name: string, dx: number, dy: number, shiftedDx = dx, shiftedDy = dy): Side => ({
  name,
  dx,
  dy,
  shiftedDx,
  shiftedDy,
});

const SQUARE_SIDES = [
  side("right", 1, 0),
  side("bottom", 0, 1),
  side("left", -1, 0),
  side("top", 0, -1),
];
const SQUARE_CORNERS = ["bottomRight", "bottomLeft", "topLeft", "topRight"];

const DIAMOND_SIDES = [
  side("bottomRight", 1, 0),
  side("bottomLeft", 0, 1),
  side("topLeft", -1, 0),
  side("topRight", 0, -1),
];
const DIAMOND_CORNERS = ["bottom", "left", "top", "right"];

const ROW_DIAGONALS = {
  bottomRight: side("bottomRight", 0, 1, 1, 1),
  bottomLeft: side("bottomLeft", -1, 1, 0, 1),
  topLeft: side("topLeft", -1, -1, 0, -1),
  topRight: side("topRight", 0, -1, 1, -1),
};
const COLUMN_DIAGONALS = {
  bottomRight: side("bottomRight", 1, 0, 1, 1),
  bottomLeft: side("bottomLeft", -1, 0, -1, 1),
  topLeft: side("topLeft", -1, -1, -1, 0),
  topRight: side("topRight", 1, -1, 1, 0),
};

const HEX_ROW_SIDES = [
  side("right", 1, 0),
  ROW_DIAGONALS.bottomRight,
  ROW_DIAGONALS.bottomLeft,
  side("left", -1, 0),
  ROW_DIAGONALS.topLeft,
  ROW_DIAGONALS.topRight,
];
const HEX_ROW_CORNERS = ["bottomRight", "bottom", "bottomLeft", "topLeft", "top", "topRight"];
const HEX_COLUMN_SIDES = [
  COLUMN_DIAGONALS.bottomRight,
  side("bottom", 0, 1),
  COLUMN_DIAGONALS.bottomLeft,
  COLUMN_DIAGONALS.topLeft,
  side("top", 0, -1),
  COLUMN_DIAGONALS.topRight,
];
const HEX_COLUMN_CORNERS = ["bottomRight", "bottomLeft", "left", "topLeft", "topRight", "right"];

type Place = (out: Vec2, x: number, y: number) => Vec2;

function makeGrid(
  def: GridDef,
  outline: readonly number[],
  sides: readonly Side[],
  cornerNames: readonly string[],
  isShifted: (x: number, y: number) => boolean,
  cellToLocal: Place,
  localToCell: Place,
): Grid {
  const { width, height } = def;
  const neighbor: Grid["neighbor"] = (out, x, y, i) => {
    const s = sides[i] as Side;
    const shifted = isShifted(x, y);
    out.x = x + (shifted ? s.shiftedDx : s.dx);
    out.y = y + (shifted ? s.shiftedDy : s.dy);
    return out;
  };
  return {
    def,
    width,
    height,
    cellToLocal,
    localToCell,
    outline,
    sideNames: sides.map((s) => s.name),
    cornerNames,
    neighbor,
    aroundCorner(x, y, i) {
      const next = (i + 1) % sides.length;
      const a = neighbor({ x: 0, y: 0 }, x, y, i);
      const b = neighbor({ x: 0, y: 0 }, x, y, next);
      return sides.length === 6 ? [a, b] : [a, neighbor({ x: 0, y: 0 }, a.x, a.y, next), b];
    },
    boundsOf(x, y, columns, rows) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const p = { x: 0, y: 0 };
      // The extremes are on the rim, in the outermost two columns and rows: one of each pair may be shifted.
      for (const i of [0, 1, columns - 2, columns - 1]) {
        for (const j of [0, 1, rows - 2, rows - 1]) {
          cellToLocal(p, x + v2.clamp(i, 0, columns - 1), y + v2.clamp(j, 0, rows - 1));
          minX = Math.min(minX, p.x - width / 2);
          minY = Math.min(minY, p.y - height / 2);
          maxX = Math.max(maxX, p.x + width / 2);
          maxY = Math.max(maxY, p.y + height / 2);
        }
      }
      return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    },
  };
}

function squareGrid(def: GridDef): Grid {
  const { width: w, height: h } = def;
  return makeGrid(
    def,
    [w / 2, h / 2, -w / 2, h / 2, -w / 2, -h / 2, w / 2, -h / 2],
    SQUARE_SIDES,
    SQUARE_CORNERS,
    () => false,
    (out, x, y) => {
      out.x = x * w + w / 2;
      out.y = y * h + h / 2;
      return out;
    },
    (out, x, y) => {
      out.x = Math.floor(x / w);
      out.y = Math.floor(y / h);
      return out;
    },
  );
}

function diamondGrid(def: GridDef): Grid {
  const { width: w, height: h } = def;
  return makeGrid(
    def,
    [0, h / 2, -w / 2, 0, 0, -h / 2, w / 2, 0],
    DIAMOND_SIDES,
    DIAMOND_CORNERS,
    () => false,
    (out, x, y) => {
      const px = ((x - y) * w) / 2;
      out.y = ((x + y + 1) * h) / 2;
      out.x = px;
      return out;
    },
    (out, x, y) => {
      const cx = Math.floor((x * h + y * w) / (w * h));
      out.y = Math.floor((y * w - x * h) / (w * h));
      out.x = cx;
      return out;
    },
  );
}

/**
 * Rows (or columns, with everything swapped) of hexagons whose upper and lower thirds interlock. A staggered
 * isometric grid is the same with `flat` = 0: hexagons without vertical sides.
 */
function offsetGrid(def: GridDef, offset: GridOffset, flat: number): Grid {
  const byRows = offset === "oddRows" || offset === "evenRows";
  const shiftedParity = offset === "oddRows" || offset === "oddColumns" ? 1 : 0;
  // Along a row, and across rows.
  const w = byRows ? def.width : def.height;
  const h = byRows ? def.height : def.width;
  const pitch = (h + flat) / 2;
  const slope = (h - flat) / 2;
  // Works for negative rows as well: -1 & 1 is 1.
  const isShiftedLine = (line: number) => (line & 1) === shiftedParity;

  const toLocal: Place = (out, along, line) => {
    out.x = along * w + (isShiftedLine(line) ? w : w / 2);
    out.y = line * pitch + h / 2;
    return out;
  };
  const toCell: Place = (out, x, y) => {
    let line = Math.floor(y / pitch);
    const shifted = isShiftedLine(line);
    const left = shifted ? w / 2 : 0;
    let along = Math.floor((x - left) / w);
    const ry = y - line * pitch;
    const rx = x - left - along * w;
    if (ry < slope) {
      // In the zigzag between two lines: above the slopes it is the line before.
      if (ry * w < slope * (w - 2 * rx)) {
        line--;
        along += shifted ? 0 : -1;
      } else if (ry * w < slope * (2 * rx - w)) {
        line--;
        along += shifted ? 1 : 0;
      }
    }
    out.x = along;
    out.y = line;
    return out;
  };

  const swapped =
    (place: Place): Place =>
    (out, x, y) => {
      place(out, y, x);
      const { x: along } = out;
      out.x = out.y;
      out.y = along;
      return out;
    };

  const a = w / 2;
  const b = h / 2;
  const f = flat / 2;
  const rows = [
    [a, f],
    [0, b],
    [-a, f],
    [-a, -f],
    [0, -b],
    [a, -f],
  ];
  // Reflected, and in the order that is clockwise again: bottomRight, bottomLeft, left, topLeft, topRight, right.
  const columns = [
    [f, a],
    [-f, a],
    [-b, 0],
    [-f, -a],
    [f, -a],
    [b, 0],
  ];
  if (def.shape !== "isometric") {
    return makeGrid(
      def,
      (byRows ? rows : columns).flat(),
      byRows ? HEX_ROW_SIDES : HEX_COLUMN_SIDES,
      byRows ? HEX_ROW_CORNERS : HEX_COLUMN_CORNERS,
      (x, y) => isShiftedLine(byRows ? y : x),
      byRows ? toLocal : swapped(toLocal),
      byRows ? toCell : swapped(toCell),
    );
  }
  const d = byRows ? ROW_DIAGONALS : COLUMN_DIAGONALS;
  const [hw, hh] = [def.width / 2, def.height / 2];
  return makeGrid(
    def,
    [0, hh, -hw, 0, 0, -hh, hw, 0],
    [d.bottomRight, d.bottomLeft, d.topLeft, d.topRight],
    DIAMOND_CORNERS,
    (x, y) => isShiftedLine(byRows ? y : x),
    byRows ? toLocal : swapped(toLocal),
    byRows ? toCell : swapped(toCell),
  );
}

export function createGrid(def: GridDef): Grid {
  if (!(def.width > 0 && def.height > 0)) {
    throw new Error(`[tilemap] a grid cell must have a size, got ${def.width}x${def.height}`);
  }
  switch (def.shape) {
    case "square":
      if (def.offset === undefined) return squareGrid(def);
      // A hexagon whose upright sides are as long as the cell.
      return offsetGrid(def, def.offset, def.offset.endsWith("Rows") ? def.height : def.width);
    case "isometric":
      return def.offset === undefined ? diamondGrid(def) : offsetGrid(def, def.offset, 0);
    case "hexagonal": {
      const across = def.offset.endsWith("Rows") ? def.height : def.width;
      const flat = def.side ?? across / 2;
      if (!(flat > 0 && flat < across)) {
        throw new Error(`[tilemap] a hexagon's side must be between 0 and ${across}, got ${flat}`);
      }
      return offsetGrid(def, def.offset, flat);
    }
  }
}
