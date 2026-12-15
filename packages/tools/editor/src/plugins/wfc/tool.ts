import { mat2d, type Rect } from "@takten/math";
import type { DebugDraw, DebugStyle } from "@takten/render";
import { cellsIn, Tilemaps, type CellPosition } from "@takten/tilemap";
import { unionBox } from "@takten/tilemap/editing";

import {
  canvasColor,
  type EditorService,
  type Gesture,
  type Viewport,
  type ViewportInteraction,
  type ViewportPointer,
} from "../../client/api";
import type { LayerTarget } from "../tilemap/model";
import { isIn } from "./cells";
import type { Generator } from "./generator";
import { PANEL, squareTarget } from "./model";

const NOTHING: Gesture = { move() {}, end() {}, cancel() {} };
const oneCell = ({ x, y }: CellPosition): Rect => ({ x, y, width: 1, height: 1 });
const isCell = (a: CellPosition) => (b: CellPosition) => a.x === b.x && a.y === b.y;

const STEP = { right: [1, 0], below: [0, 1], left: [-1, 0], above: [0, -1] } as const;
/** Corners of a side, of the four around a cell. */
const CORNERS = { right: [1, 2], below: [2, 3], left: [3, 0], above: [0, 1] } as const;
/** Side of the lock in pixels on the screen, however small the cell is. */
const LOCK = 12;

/** Chooses what to generate, which cells stay, and which cell to ask about. */
export const wfcTool =
  (editor: EditorService, generator: Generator) =>
  (viewport: Viewport): ViewportInteraction => {
    const { store } = generator;
    editor.showPanel(PANEL);
    generator.showing(true);
    let hover: CellPosition | null = null;
    /** A region that is being drawn. */
    let drawn: Rect | null = null;
    /** Cells that are being fixed, or freed. */
    let fixing: { readonly box: Rect; readonly frees: boolean } | null = null;

    const cellAt = (target: LayerTarget, { x, y }: ViewportPointer): CellPosition | null => {
      const entity = viewport.entity(target.entity);
      const layer = entity !== undefined && viewport.app.get(Tilemaps).tryLayer(entity);
      return layer ? layer.worldToCell(x, y) : null;
    };

    const regionGesture = (start: CellPosition): Gesture => {
      generator.discard();
      drawn = oneCell(start);
      return {
        move(pointer) {
          const target = squareTarget(editor);
          const cell = target && cellAt(target, pointer);
          if (cell) drawn = unionBox(oneCell(start), oneCell(cell)) ?? null;
        },
        end() {
          const box = drawn;
          drawn = null;
          // A click is for all of the map again.
          if (box) generator.change({ region: box.width * box.height === 1 ? null : box });
        },
        cancel: () => (drawn = null),
      };
    };

    /** A rectangle of cells that stay. One that starts on such a cell frees those in it instead. */
    const keepGesture = (target: LayerTarget, start: CellPosition): Gesture => {
      const { keep: before, region } = generator;
      if (!region || !isIn(region, start)) return NOTHING;
      const frees = before.some(isCell(start));
      fixing = { box: oneCell(start), frees };
      return {
        move(pointer) {
          const cell = cellAt(target, pointer);
          const box = cell && unionBox(oneCell(start), oneCell(cell));
          if (box) fixing = { box: within(box, region), frees };
        },
        end() {
          if (!fixing) return;
          const { box } = fixing;
          fixing = null;
          const others = before.filter((cell) => !isIn(box, cell));
          generator.change({ keep: frees ? others : [...others, ...cellsIn(box)] });
        },
        cancel: () => (fixing = null),
      };
    };

    return {
      draw(draw) {
        const target = squareTarget(editor);
        const matrix = target && viewport.matrix(target.entity);
        if (!target || !matrix) return;
        const marks = marksOn(draw, target, matrix, viewport.pixel);
        const { accent, danger, mark } = canvasColor;
        const { run, mode, asked, pointed } = store.state;
        const { result } = generator;
        const region = drawn ?? generator.region;
        if (region) {
          // The tiles of a result or a sample are what is to be seen.
          if (!result && store.state.sampleDraft === null) {
            marks.around(region, { color: accent, alpha: 0.12, fill: true });
          }
          marks.outline(region, accent, 2);
        }
        for (const cell of generator.keep) marks.outline(oneCell(cell), accent, 2);
        if (fixing) {
          const color = fixing.frees ? mark : accent;
          marks.around(fixing.box, { color, alpha: 0.2, fill: true });
          marks.outline(fixing.box, color, 2);
        }
        for (const { cell, side } of result?.seams ?? []) marks.seam(cell, side, danger);
        const show = (cell: CellPosition, color: number, causes: readonly CellPosition[] = []) => {
          for (const cause of causes) {
            marks.outline(oneCell(cause), mark, 1.5);
            // Next to it there is no need for a line.
            if (Math.hypot(cause.x - cell.x, cause.y - cell.y) >= 2) marks.link(cause, cell, mark);
          }
          marks.around(oneCell(cell), { color, alpha: 0.25, fill: true });
          marks.outline(oneCell(cell), color, 2);
        };
        if (run?.state === "failed" && run.failure) {
          const { block, why, cells } = run.failure;
          // A requirement is about several cells, e.g. two that cannot be connected.
          const isOne = why?.cell && block?.kind !== "constraints";
          const stuck = isOne ? [why.cell as CellPosition] : cells;
          const pins = block && "cells" in block ? block.cells : [];
          for (const cell of stuck) show(cell, danger, pins);
        }
        if (asked) show(asked.cell, accent, asked.why?.causes);
        if (pointed) {
          marks.around(oneCell(pointed), { color: mark, alpha: 0.5, fill: true });
          marks.outline(oneCell(pointed), mark, 4);
        }
        // Over the lines that lead to them.
        for (const cell of generator.keep) marks.lock(cell, accent);
        const isUsable = mode === "region" || (region && hover && isIn(region, hover));
        if (hover && isUsable) marks.outline(oneCell(hover), mark, 1);
      },
      press(pointer) {
        const target = squareTarget(editor);
        const cell = target && cellAt(target, pointer);
        if (!target || !cell) return null;
        hover = null;
        const { mode } = store.state;
        if (mode === "region") return regionGesture(cell);
        if (mode === "keep") return keepGesture(target, cell);
        generator.ask(cell);
        return NOTHING;
      },
      hover(pointer) {
        const target = squareTarget(editor);
        hover = target && cellAt(target, pointer);
        if (!hover) return null;
        const { mode } = store.state;
        const usable = mode === "why" ? generator.explainable : generator.region;
        return mode === "region" || (usable && isIn(usable, hover)) ? "crosshair" : "not-allowed";
      },
      leave: () => (hover = null),
      dispose: () => generator.showing(false),
    };
  };

/** The part of `box` that is in `region`; `box` touches it. */
function within(box: Rect, region: Rect): Rect {
  const x = Math.max(box.x, region.x);
  const y = Math.max(box.y, region.y);
  const right = Math.min(box.x + box.width, region.x + region.width);
  const bottom = Math.min(box.y + box.height, region.y + region.height);
  return { x, y, width: right - x, height: bottom - y };
}

/** Marks on cells. Dark lines below the colored ones make them readable on any tile. */
function marksOn(
  draw: DebugDraw,
  { tileset, layer }: LayerTarget,
  matrix: Parameters<typeof mat2d.transformPoint>[1],
  pixel: number,
) {
  const cornersOf = (cells: Rect): number[] => {
    const box = tileset.grid.boundsOf(cells.x, cells.y, cells.width, cells.height);
    const [x, y] = [box.x + layer.offsetX, box.y + layer.offsetY];
    const corners = [
      [x, y],
      [x + box.width, y],
      [x + box.width, y + box.height],
      [x, y + box.height],
    ] as const;
    return corners.flatMap(([cx, cy]) => {
      const p = mat2d.transformPoint({ x: 0, y: 0 }, matrix, cx, cy);
      return [p.x, p.y];
    });
  };
  const middleOf = (cell: CellPosition): readonly [number, number] => {
    const [x0, y0, , , x1, y1] = cornersOf(oneCell(cell)) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    return [(x0 + x1) / 2, (y0 + y1) / 2];
  };
  const line = (points: readonly number[], closed: boolean, color: number, width: number) => {
    draw.path(points, closed, { color: 0x000000, alpha: 0.6, width: width + 2 });
    draw.path(points, closed, { color, width });
  };
  return {
    around: (cells: Rect, style: DebugStyle) => draw.path(cornersOf(cells), true, style),
    outline: (cells: Rect, color: number, width: number) =>
      line(cornersOf(cells), true, color, width),
    link: (from: CellPosition, to: CellPosition, color: number) =>
      line([...middleOf(from), ...middleOf(to)], false, color, 1),
    /** The side on which a tile does not fit, and the two tiles. */
    seam(cell: CellPosition, side: keyof typeof STEP, color: number) {
      const corners = cornersOf(oneCell(cell));
      const [dx, dy] = STEP[side];
      const style = { color, alpha: 0.3, fill: true };
      draw.path(corners, true, style);
      draw.path(cornersOf(oneCell({ x: cell.x + dx, y: cell.y + dy })), true, style);
      const [a, b] = CORNERS[side];
      const end = (i: number) => [corners[2 * i] as number, corners[2 * i + 1] as number];
      line([...end(a), ...end(b)], false, color, 4);
    },
    /** On a cell that stays. */
    lock(cell: CellPosition, color: number) {
      const [x0, y0, x1, y1] = cornersOf(oneCell(cell)) as [number, number, number, number];
      // Over the middle of a cell that is smaller than the lock.
      const out = Math.min(0, (Math.hypot(x1 - x0, y1 - y0) - LOCK * pixel) / 2);
      const [x, y] = [x0 + out, y0 + out];
      const at = (px: number, py: number) => [x + px * pixel, y + py * pixel] as const;
      draw.rect(x, y, LOCK * pixel, LOCK * pixel, { color, fill: true });
      const white = { color: 0xffffff, width: 1.3 };
      draw.rect(...at(3, 5.5), 6 * pixel, 4 * pixel, { ...white, fill: true });
      draw.path([...at(4.2, 5.5), ...at(4.2, 2.8), ...at(7.8, 2.8), ...at(7.8, 5.5)], false, white);
    },
  };
}
