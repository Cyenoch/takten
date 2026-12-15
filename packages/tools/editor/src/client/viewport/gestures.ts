import { planDuplicateIds, type CommandCall } from "@takten/commands";
import type { Rect, Vec2 } from "@takten/math";
import type { Drag } from "@takten/session/client";

import { Store } from "../store";
import { commandTargets } from "../tree";
import { align, moved, type Box, type Guide } from "./align";
import { canvasColor } from "./colors";
import { moveCommands, transformStarts, type TransformStart } from "./transform";
import type { Gesture, Viewport, ViewportPointer } from "./types";

export type DragHudInfo =
  | { readonly kind: "move"; readonly dx: number; readonly dy: number; readonly at?: Vec2 }
  | { readonly kind: "rotate"; readonly degrees: number; readonly at?: Vec2 }
  | { readonly kind: "resize"; readonly width: number; readonly height: number; readonly at?: Vec2 }
  | {
      readonly kind: "scale";
      readonly scaleX: number;
      readonly scaleY: number;
      readonly at?: Vec2;
    };

export interface ViewportCursorState {
  readonly world: Vec2 | null;
  readonly screen: Vec2 | null;
}

export interface DragHudState {
  readonly info: DragHudInfo | null;
}

export const EMPTY_DRAG_HUD: DragHudState = { info: null };

const dragHudStores = new WeakMap<Viewport, Store<DragHudState>>();

/** Returns the per-viewport Drag HUD store (created lazily). */
export function dragHudStoreFor(viewport: Viewport): Store<DragHudState> {
  let store = dragHudStores.get(viewport);
  if (!store) {
    store = new Store<DragHudState>(EMPTY_DRAG_HUD);
    dragHudStores.set(viewport, store);
  }
  return store;
}

/** Publishes live transform drag metrics for the viewport Drag HUD pill. */
export function setDragHud(viewport: Viewport, info: DragHudInfo): void {
  dragHudStoreFor(viewport).set({ info });
}

/** Clears the viewport Drag HUD pill on drag end or cancel. */
export function clearDragHud(viewport: Viewport): void {
  dragHudStores.get(viewport)?.set(EMPTY_DRAG_HUD);
}

/** Reads the currently published drag HUD payload synchronously, or null when idle. */
export function readDragHud(viewport: Viewport): DragHudInfo | null {
  return dragHudStores.get(viewport)?.state.info ?? null;
}

/** Pixels from a line of another entity within which something that is moved goes there. */
const ALIGN_REACH = 5;

export type ViewportGesture = Gesture & { readonly cursor?: string };

/**
 * Sends the commands of every pointer move as one undo step. Nothing is sent before the first move; for a tool
 * where a click alone does something, such as a brush, call `move` with the press as well.
 */
export function commandGesture(
  viewport: Viewport,
  label: string,
  commandsAt: (pointer: ViewportPointer) => readonly CommandCall[],
  onCommitFailed?: () => void,
): Gesture {
  const { editor } = viewport;
  const startFile = editor.ui?.state?.file ?? null;
  let drag: Drag | null = null;
  const bail = () => {
    if (!drag) return;
    const pending = drag;
    drag = null;
    void editor.attempt(pending.bail());
  };
  return {
    move(pointer) {
      if ((editor.ui?.state?.file ?? null) !== startFile) {
        bail();
        onCommitFailed?.();
        return;
      }
      let commands: readonly CommandCall[];
      try {
        commands = commandsAt(pointer);
      } catch (error) {
        bail();
        clearDragHud(viewport);
        onCommitFailed?.();
        throw error;
      }
      drag ??= editor.drag(label);
      drag.update(commands);
    },
    end() {
      if (!drag) return;
      if ((editor.ui?.state?.file ?? null) !== startFile) {
        bail();
        onCommitFailed?.();
        return;
      }
      const pending = drag;
      drag = null;
      void editor.commit(pending).then((ok) => {
        if (!ok) onCommitFailed?.();
      });
    },
    cancel: bail,
  };
}

/** Around everything that is moved. Its origin is that of the first entity. */
function boxAround(boxes: readonly Box[]): Box | null {
  const [first] = boxes;
  if (!first) return null;
  const union = (a: Rect, b: Rect): Rect => {
    const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)];
    const right = Math.max(a.x + a.width, b.x + b.width);
    const bottom = Math.max(a.y + a.height, b.y + b.height);
    return { x, y, width: right - x, height: bottom - y };
  };
  return { origin: first.origin, rect: boxes.map(({ rect }) => rect).reduce(union) };
}

/** Shows fields of the entity below it, if it is the only one that changes. */
export function showTransform(
  viewport: Viewport,
  starts: readonly TransformStart[],
  ...fields: readonly [string] | readonly [string, string]
): void {
  const [only, ...others] = starts;
  if (!only || others.length > 0) return;
  const { id } = only;
  viewport.showValues({
    entity: id,
    component: "Transform2D",
    fields,
    at() {
      const box = viewport.box(id);
      return box && { x: box.rect.x + box.rect.width / 2, y: box.rect.y + box.rect.height };
    },
  });
}

/** Moves the selection along with the pointer, or along one axis. It lines up with what it comes near to. */
export function moveGesture(
  viewport: Viewport,
  from: Vec2 & { readonly alt?: boolean },
  axis: "x" | "y" | "both" = "both",
): ViewportGesture | null {
  const starts = transformStarts(viewport, ["x", "y"]);
  const [first] = starts;
  if (!first) return null;
  const ids = starts.map(({ id }) => id);
  const open = viewport.editor.document;
  const entitiesToDuplicate =
    Boolean(from.alt) && open.kind === "ok" && !open.live && "source" in open && open.source
      ? commandTargets(open.resolved, ids)
      : [];
  const wantsDuplicate = entitiesToDuplicate.length > 0 && open.kind === "ok" && !open.live;
  const beforeSelection = viewport.editor.ui?.state.selection ?? ids;
  const predicted = wantsDuplicate
    ? planDuplicateIds(open.source, open.resolved, entitiesToDuplicate)
    : null;
  const targets = predicted
    ? starts.map((start) => ({ ...start, id: predicted.get(start.id) ?? start.id }))
    : starts;
  const targetIds = targets.map(({ id }) => id);
  const duplicateCommand: CommandCall | null = wantsDuplicate
    ? { name: "entity.duplicate", input: { file: open.file, entities: entitiesToDuplicate } }
    : null;
  const box = boxAround(ids.flatMap((id) => viewport.box(id) ?? []));
  const others = viewport.boxesBeside(wantsDuplicate ? targetIds : ids);
  let guides: readonly Guide[] = [];
  let lastDelta: Vec2 = { x: 0, y: 0 };
  let appliedSelection = false;
  const restoreSelection = () => {
    clearDragHud(viewport);
    if (wantsDuplicate && appliedSelection) {
      viewport.editor.select(beforeSelection);
    }
  };
  const gesture = commandGesture(
    viewport,
    wantsDuplicate ? "viewport.duplicate" : "viewport.move",
    (pointer) => {
      let [dx, dy] = [pointer.x - from.x, pointer.y - from.y];
      const only =
        axis !== "both" ? axis : !pointer.shift ? null : Math.abs(dx) > Math.abs(dy) ? "x" : "y";
      if (only === "y") dx = 0;
      if (only === "x") dy = 0;
      const near =
        box && !pointer.mod
          ? align(moved(box, dx, dy), others, ALIGN_REACH * viewport.pixel)
          : { x: null, y: null, guides: [] };
      // The first entity lands on the grid; the others keep their distance to it.
      const { tx, ty } = first.world;
      const onStep = (at: number) => Math.round(at / viewport.step) * viewport.step;
      const x = near.x === null ? onStep(tx + dx) - tx : dx + near.x;
      const y = near.y === null ? onStep(ty + dy) - ty : dy + near.y;
      // A line along which it may not move says nothing.
      guides = near.guides.filter(({ from: a, to: b }) => only !== (a.x === b.x ? "y" : "x"));
      lastDelta = {
        x: only === "y" ? 0 : x,
        y: only === "x" ? 0 : y,
      };
      const moveCmds = moveCommands(viewport.editor, targets, lastDelta);
      return duplicateCommand ? [duplicateCommand, ...moveCmds] : moveCmds;
    },
    restoreSelection,
  );
  const done = () => {
    viewport.overlay = null;
    clearDragHud(viewport);
  };
  return {
    ...(wantsDuplicate ? { cursor: "copy" } : {}),
    move(pointer) {
      if (wantsDuplicate && !appliedSelection) {
        appliedSelection = true;
        viewport.editor.select(targetIds);
      }
      gesture.move(pointer);
      showTransform(viewport, targets, "x", "y");
      setDragHud(viewport, { kind: "move", dx: lastDelta.x, dy: lastDelta.y, at: pointer });
      viewport.overlay = (draw) => {
        for (const { from: a, to: b } of guides) {
          draw.line(a.x, a.y, b.x, b.y, { color: canvasColor.mark, width: 1.5 });
        }
      };
    },
    end(pointer) {
      done();
      gesture.end(pointer);
    },
    cancel() {
      done();
      gesture.cancel();
      restoreSelection();
    },
  };
}
