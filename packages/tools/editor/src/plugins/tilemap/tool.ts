import { mat2d, type Mat2d } from "@takten/math";
import type { DebugDraw, DebugStyle } from "@takten/render";
import { cellsIn, TileLayer, Tilemaps, type CellChange, type CellPosition } from "@takten/tilemap";
import {
  copyCells,
  createStroke,
  moveCells,
  outlinesOf,
  paintCommand,
  rectangleCells,
  type StrokeShape,
} from "@takten/tilemap/editing";

import {
  canvasColor,
  type EditorService,
  type Gesture,
  type Viewport,
  type ViewportInteraction,
  type ViewportPointer,
} from "../../client/api";
import { selectedTarget, tileLayers, type LayerTarget } from "./model";
import type { ShownMaps } from "./shown";
import { paintOf, type ToolStore } from "./state";

const DIMMED = 0.3;
/** Cells around the pointer whose grid is shown. */
const GRID_REACH = 4;
/** More outlines than this say nothing that the tiles do not. */
const MAX_OUTLINED = 4000;

/** For a press that has nothing to do: it must not select or move something instead. */
const NOTHING: Gesture = { move() {}, end() {}, cancel() {} };

type Outlines = readonly (readonly number[])[];

/** Lines around cells, relative to the layer. Kept for the list of cells, because they are drawn every frame. */
function createOutliner(): (target: LayerTarget, cells: readonly CellPosition[]) => Outlines {
  const known = new WeakMap<readonly CellPosition[], Outlines>();
  return ({ tileset: { grid } }, cells) => {
    let lines = known.get(cells);
    if (!lines) {
      lines = cells.length > MAX_OUTLINED ? [] : outlinesOf(grid, cells);
      known.set(cells, lines);
    }
    return lines;
  };
}

/** Paints on the selected tile layer. Everything a stroke does comes from `@takten/tilemap/editing`. */
export const tileTool =
  (editor: EditorService, state: ToolStore, shown: ShownMaps) =>
  (viewport: Viewport): ViewportInteraction => {
    editor.showPanel("tilemap");
    const outlined = createOutliner();
    let hover: CellPosition | null = null;
    /** The stroke whose result the service has not confirmed. */
    let pending: object | null = null;
    /** What the pointer is about to do, or does: drawn around, in the colour of what happens. */
    let marked: { readonly cells: readonly CellPosition[]; readonly color: number } | null = null;

    const cellAt = (target: LayerTarget, { x, y }: ViewportPointer): CellPosition | null => {
      const entity = viewport.entity(target.entity);
      const layer = entity !== undefined && viewport.app.get(Tilemaps).tryLayer(entity);
      return layer ? layer.worldToCell(x, y) : null;
    };
    const shapeFor = ({ shift, mod }: ViewportPointer): StrokeShape | "select" | "pick" => {
      const { mode } = state.state;
      if (mode !== "pencil" || !shift) return mode;
      return mod ? "rectangle" : "line";
    };

    const paintGesture = (target: LayerTarget, shape: StrokeShape, start: CellPosition) => {
      const paint = paintOf(state.state, target.tileset, shape);
      if (!paint) return NOTHING;
      const layer = shown.layerOf(target);
      const { file, tileset } = target;
      const stroke = createStroke({ layer, tileset, shape, paint }, start);
      const drag = editor.connection.drag("tilemap.paint");
      const update = () => {
        const { changes } = stroke;
        shown.show(viewport.app, target, layer, changes);
        marked = {
          cells: changes,
          color: state.state.erase ? canvasColor.danger : canvasColor.accent,
        };
        const command = paintCommand(file, layer.name, changes, !!target.imported);
        drag.update(command ? [command] : []);
      };
      shown.hold();
      update();
      return finishing(target, start, drag, {
        to(cell) {
          stroke.to(cell);
          update();
        },
        done: () => state.set({ seed: state.state.seed + 1 }),
      });
    };

    /** A drag that goes from cell to cell. The preview stays until the service has answered. */
    const finishing = (
      target: LayerTarget,
      start: CellPosition,
      drag: ReturnType<EditorService["connection"]["drag"]>,
      { to, done }: { to(cell: CellPosition): void; done?(): void },
    ): Gesture => {
      let last = start;
      const mine = {};
      pending = mine;
      const release = () => {
        // A stroke that began meanwhile goes on from this one.
        if (pending !== mine) return;
        pending = null;
        shown.reset();
      };
      return {
        move(pointer) {
          const cell = cellAt(target, pointer);
          if (!cell || (cell.x === last.x && cell.y === last.y)) return;
          last = hover = cell;
          to(cell);
        },
        end() {
          marked = null;
          done?.();
          void editor.commit(drag).then(release);
        },
        cancel() {
          marked = null;
          void editor.attempt(drag.bail()).then(release);
        },
      };
    };
    const pickGesture = (target: LayerTarget, start: CellPosition): Gesture => {
      const mark = (to: CellPosition) =>
        (marked = { cells: rectangleCells(start, to), color: canvasColor.accent });
      mark(start);
      return {
        move(pointer) {
          const cell = cellAt(target, pointer);
          if (cell) mark(cell);
        },
        end() {
          const brush = copyCells(shown.layerOf(target), target.tileset.grid, marked?.cells ?? []);
          marked = null;
          if (!brush) return;
          const { mode } = state.state;
          state.set({
            brush,
            transform: 0,
            paints: "tiles",
            erase: false,
            mode: mode === "pick" ? "pencil" : mode,
          });
        },
        cancel: () => (marked = null),
      };
    };

    const selectGesture = (
      target: LayerTarget,
      start: CellPosition,
      pointer: ViewportPointer,
    ): Gesture => {
      const { entity } = target;
      const before = state.state.selection?.entity === entity ? state.state.selection.cells : [];
      const isSelected = before.some(({ x, y }) => x === start.x && y === start.y);
      if (isSelected && !pointer.shift && !pointer.mod) {
        const layer = shown.layerOf(target);
        const drag = editor.connection.drag("tilemap.move");
        shown.hold();
        const gesture = finishing(target, start, drag, {
          to(cell) {
            const moved = moveCells(layer, target.tileset.grid, before, start, cell);
            shown.show(viewport.app, target, layer, moved.changes);
            state.set({ selection: { entity, cells: moved.cells } });
            const command = paintCommand(target.file, layer.name, moved.changes, !!target.imported);
            drag.update(command ? [command] : []);
          },
        });
        return {
          ...gesture,
          cancel() {
            state.set({ selection: { entity, cells: before } });
            gesture.cancel();
          },
        };
      }
      const select = (to: CellPosition) => {
        const cells = rectangleCells(start, to);
        const inside = new Set(cells.map(({ x, y }) => `${x},${y}`));
        const others = before.filter(({ x, y }) => !inside.has(`${x},${y}`));
        const next = pointer.mod ? others : pointer.shift ? [...others, ...cells] : cells;
        state.set({ selection: next.length > 0 ? { entity, cells: next } : null });
      };
      select(start);
      return {
        move(to) {
          const cell = cellAt(target, to);
          if (cell) select(cell);
        },
        end() {},
        cancel: () =>
          state.set({ selection: before.length > 0 ? { entity, cells: before } : null }),
      };
    };

    /** The tiles that a press would put there. Filling can be a lot, so it only shows where it would begin. */
    const preview = (target: LayerTarget, cell: CellPosition, shape: StrokeShape): void => {
      const paint = shape === "fill" ? null : paintOf(state.state, target.tileset, shape);
      let changes: readonly CellChange[] = [];
      if (paint) {
        const layer = shown.layerOf(target);
        changes = createStroke({ layer, tileset: target.tileset, shape, paint }, cell).changes;
        if (!state.state.erase) shown.show(viewport.app, target, layer, changes);
      }
      const color = state.state.erase ? canvasColor.danger : canvasColor.accent;
      marked = { cells: changes.length > 0 ? changes : [cell], color };
    };
    const forget = () => {
      hover = null;
      marked = null;
      if (!pending) shown.reset();
    };

    const dimOthers = (selected: string | null) => {
      const { world } = viewport.app;
      for (const { id, components } of tileLayers(editor)) {
        const entity = viewport.entity(id);
        if (entity === undefined || !world.has(entity, TileLayer)) continue;
        const own = (components.TileLayer?.alpha as number | undefined) ?? 1;
        const dim = selected !== null && id !== selected && state.state.dim;
        const alpha = Math.fround(dim ? own * DIMMED : own);
        if (world.getField(entity, TileLayer, "alpha") !== alpha)
          world.set(entity, TileLayer, { alpha });
      }
    };

    const drawLines = (
      draw: DebugDraw,
      target: LayerTarget,
      lines: Outlines,
      style: DebugStyle,
    ) => {
      const matrix = viewport.matrix(target.entity);
      if (!matrix) return;
      const { offsetX, offsetY } = target.layer;
      for (const line of lines) draw.path(toWorld(matrix, line, offsetX, offsetY), true, style);
    };

    return {
      draw(draw) {
        const target = selectedTarget(editor);
        dimOthers(target?.entity ?? null);
        if (!target) return;
        if (hover) {
          const { x, y } = hover;
          const size = 2 * GRID_REACH + 1;
          const around = cellsIn({
            x: x - GRID_REACH,
            y: y - GRID_REACH,
            width: size,
            height: size,
          });
          for (const cell of around) {
            const distance = Math.hypot(cell.x - x, cell.y - y);
            const alpha = 0.3 * (1 - distance / (GRID_REACH + 1));
            if (alpha > 0)
              drawLines(draw, target, outlinesOf(target.tileset.grid, [cell]), {
                color: 0xffffff,
                alpha,
              });
          }
        }
        const { selection } = state.state;
        if (selection?.entity === target.entity) {
          const lines = outlined(target, selection.cells);
          drawLines(draw, target, lines, { color: canvasColor.accent, alpha: 0.15, fill: true });
          drawLines(draw, target, lines, { color: canvasColor.accent, width: 2 });
        }
        if (marked)
          drawLines(draw, target, outlined(target, marked.cells), {
            color: marked.color,
            width: 2,
          });
      },
      press(pointer) {
        const target = selectedTarget(editor);
        const cell =
          target &&
          (!target.imported || state.state.overrideFile === target.file) &&
          cellAt(target, pointer);
        if (!target || !cell) return null;
        hover = cell;
        const shape = pointer.alt ? "pick" : shapeFor(pointer);
        if (shape === "pick") return pickGesture(target, cell);
        if (shape === "select") return selectGesture(target, cell, pointer);
        return paintGesture(target, shape, cell);
      },
      hover(pointer) {
        const target = selectedTarget(editor);
        const cell =
          target &&
          (!target.imported || state.state.overrideFile === target.file) &&
          cellAt(target, pointer);
        if (!target || !cell) {
          forget();
          return null;
        }
        hover = cell;
        const shape = pointer.alt ? "pick" : shapeFor(pointer);
        if (shape === "pick" || shape === "select" || pending) {
          if (!pending) shown.reset();
          marked = { cells: [cell], color: canvasColor.accent };
          return shape === "pick" ? "copy" : "crosshair";
        }
        preview(target, cell, shape);
        return "crosshair";
      },
      leave: forget,
      dispose() {
        forget();
        dimOthers(null);
      },
    };
  };

function toWorld(
  matrix: Readonly<Mat2d>,
  points: readonly number[],
  dx: number,
  dy: number,
): number[] {
  const out: number[] = [];
  const p = { x: 0, y: 0 };
  for (let i = 0; i < points.length; i += 2) {
    mat2d.transformPoint(p, matrix, (points[i] as number) + dx, (points[i + 1] as number) + dy);
    out.push(p.x, p.y);
  }
  return out;
}
