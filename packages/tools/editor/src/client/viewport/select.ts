import type { Clipboard, ClipboardEntity } from "@takten/commands";
import { mat2d, type Mat2d, type Vec2 } from "@takten/math";
import { isObject, own, prefabFile, type JsonObject } from "@takten/scene";

import { outermost } from "../tree";
import type { EditorService } from "../editor";
import { parseEntityClipboard, selectCreatedTopEntities } from "../entityActions";
import type { EditView } from "./editView";
import type { EntityShapes } from "./entityShapes";
import { canvasColor } from "./colors";
import { moveGesture, type ViewportGesture } from "./gestures";
import type { Gesture, ViewportPointer } from "./types";

/** Pixels the pointer may wander during a click. */
export const CLICK_RANGE = 3;

const tidy = (value: number) => Number(value.toFixed(3)) + 0;

export { parseEntityClipboard };

interface PositionedEntry {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly prefabRoot?: string;
}

function topPositionOf(
  editor: EditorService,
  entity: ClipboardEntity,
  index: number,
): PositionedEntry | null {
  if (entity.parent !== undefined) return null;
  if (typeof entity.source["prefab"] === "string") {
    const path = prefabFile(entity.source["prefab"]);
    if (!editor.connection.state.documents.has(path)) return null;
    const prefab = editor.sourceDocument(path);
    const root = prefab.root;
    if (root === null) return null;
    const base = prefab.entities.get(root)?.components["Transform2D"];
    if (!base) return null;
    const overrides = own(entity.source, "overrides");
    const rootOverrides = isObject(overrides) ? own(overrides, root) : undefined;
    const transform = isObject(rootOverrides) ? own(rootOverrides, "Transform2D") : undefined;
    const tx = isObject(transform) ? transform["x"] : undefined;
    const ty = isObject(transform) ? transform["y"] : undefined;
    return {
      index,
      x: typeof tx === "number" ? tx : typeof base["x"] === "number" ? base["x"] : 0,
      y: typeof ty === "number" ? ty : typeof base["y"] === "number" ? base["y"] : 0,
      prefabRoot: root,
    };
  }
  const transform = own(entity.source, "Transform2D");
  if (!isObject(transform)) return null;
  return {
    index,
    x: typeof transform["x"] === "number" ? transform["x"] : 0,
    y: typeof transform["y"] === "number" ? transform["y"] : 0,
  };
}

/** Shifts top-level entities in `clipboard` so their centroid lands at `at` (in world space). */
export function offsetClipboardToPoint(
  editor: EditorService,
  clipboard: Clipboard,
  at: Vec2,
  parent: string | null = null,
  parentMatrix: Readonly<Mat2d> | null = null,
): Clipboard {
  let localAt: Vec2 | null = at;
  if (parent !== null) {
    if (!parentMatrix || mat2d.isFlat(parentMatrix)) return clipboard;
    localAt = mat2d.transformPoint(
      { x: 0, y: 0 },
      mat2d.invert(mat2d.identity(), parentMatrix),
      at.x,
      at.y,
    );
  }
  const positioned = clipboard.entities
    .map((entity, index) => topPositionOf(editor, entity, index))
    .filter((entry): entry is PositionedEntry => entry !== null);
  if (positioned.length === 0) return clipboard;
  const sum = positioned.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y }), { x: 0, y: 0 });
  const dx = localAt.x - sum.x / positioned.length;
  const dy = localAt.y - sum.y / positioned.length;
  const byIndex = new Map(positioned.map((entry) => [entry.index, entry]));
  return {
    ...clipboard,
    entities: clipboard.entities.map((entity, index) => {
      const entry = byIndex.get(index);
      if (!entry) return entity;
      const nextPos = { x: tidy(entry.x + dx), y: tidy(entry.y + dy) };
      if (entry.prefabRoot !== undefined) {
        const prevOverrides = isObject(entity.source["overrides"])
          ? entity.source["overrides"]
          : {};
        const prevRoot = isObject(prevOverrides[entry.prefabRoot])
          ? (prevOverrides[entry.prefabRoot] as JsonObject)
          : {};
        const prevTransform = isObject(prevRoot["Transform2D"])
          ? (prevRoot["Transform2D"] as JsonObject)
          : {};
        return {
          ...entity,
          source: {
            ...entity.source,
            overrides: {
              ...prevOverrides,
              [entry.prefabRoot]: {
                ...prevRoot,
                Transform2D: { ...prevTransform, ...nextPos },
              },
            },
          },
        };
      }
      const prevTransform = isObject(entity.source["Transform2D"])
        ? (entity.source["Transform2D"] as JsonObject)
        : {};
      return {
        ...entity,
        source: {
          ...entity.source,
          Transform2D: { ...prevTransform, ...nextPos },
        },
      };
    }),
  };
}

/** Pastes `clipboard` entities centered at `at` (world space) in one undoable command and selects them. */
export async function pasteEntitiesAt(
  editor: EditorService,
  clipboard: Clipboard,
  options: {
    readonly at: Vec2;
    readonly parent?: string | null;
    readonly parentMatrix?: Readonly<Mat2d> | null;
  },
): Promise<void> {
  const before = editor.document;
  if (before.kind !== "ok" || before.live) return;
  const parent = options.parent === undefined ? before.resolved.root : options.parent;
  const parentMatrix =
    options.parentMatrix !== undefined
      ? options.parentMatrix
      : parent !== null
        ? (editor.view.state.current?.matrix(before.resolved.instances.get(parent) ?? parent) ??
          null)
        : null;
  const shifted = offsetClipboardToPoint(editor, clipboard, options.at, parent, parentMatrix);
  const input = { file: before.file, clipboard: shifted, ...(parent !== null && { parent }) };
  if (!(await editor.run("entity.paste", input))) return;
  selectCreatedTopEntities(editor, before);
}

/** What a click on `under`, the frontmost first, selects. Another one in the same place takes the next below. */
export function nextBelow(
  under: readonly string[],
  selected: readonly string[],
  isSamePlace: boolean,
): string | null {
  const [only, ...others] = selected;
  const at = only === undefined || others.length > 0 ? -1 : under.indexOf(only);
  return (isSamePlace && at >= 0 ? under[at + 1] : undefined) ?? under[0] ?? null;
}

/** Something on the screen whose entities can be selected. */
interface Selectable {
  readonly editor: EditorService;
  readonly shapes: EntityShapes;
}

/** What a click there can mean. */
export function entitiesAt({ editor, shapes }: Selectable, { x, y }: Vec2) {
  const open = editor.document;
  const hits = shapes.pickAll(x, y);
  const wholes = open.kind === "ok" ? hits.map((id) => outermost(open.resolved, id)) : hits;
  return {
    /** Single entities, the frontmost first. */
    hits,
    /** Prefab instances as a whole, in front-to-back draw order. */
    under: [...new Set(wholes)],
  };
}

/** Whether something of the selection can be dragged there, also below others. */
export function holds(shown: Selectable, at: Vec2, selection: readonly string[]): boolean {
  const { hits, under } = entitiesAt(shown, at);
  /** Entities in the same place have one marker. */
  const marked = shown.shapes.markerAt(at.x, at.y)?.ids ?? [];
  return [...hits, ...under, ...marked].some(
    (id) => selection.includes(id) && !shown.shapes.isBackground(id),
  );
}

/**
 * A click where `before` was selected. It takes the whole instance, a double click the part, and another one in the same
 * place the next below.
 */
export function selectAt(
  shown: Selectable,
  click: Vec2 & { readonly add: boolean; readonly clicks: number; readonly isSamePlace: boolean },
  before: readonly string[],
): void {
  const { editor } = shown;
  const { hits, under } = entitiesAt(shown, click);
  const [front] = under;
  const [part] = hits;
  if (front === undefined) {
    if (!click.add) editor.select([]);
  } else if (click.add) {
    const others = before.filter((id) => id !== front);
    editor.select(before.includes(front) ? others : [...before, front]);
  } else if (click.clicks > 1 && part !== undefined && part !== front) {
    editor.select([part]);
  } else {
    const next = nextBelow(under, before, click.isSamePlace);
    if (next !== null) editor.select([next]);
  }
}

/**
 * Clicking selects, dragging an entity moves it, dragging the background selects with a rectangle. A click on a
 * part of a prefab instance takes the whole instance, a double click the part. What is selected can be dragged also
 * where something else covers it.
 */
export function selectGesture(view: EditView, start: ViewportPointer): ViewportGesture {
  const { editor } = view;
  const before = editor.ui.state.selection;
  const marker = view.shapes.markerAt(start.x, start.y);
  const shared = marker && marker.ids.length > 1 ? marker : null;
  const open = editor.document;
  const [front] = entitiesAt(view, start).under;
  const add = start.shift || start.mod;
  const isHeld = holds(view, start, before);
  // It is under everything, so a drag on it is meant for a rectangle. The move tool moves it.
  const isEmpty = front === undefined || view.isBackground(front);
  if (!isHeld && !isEmpty) editor.select(add ? [...before, front] : [front]);

  // What is drawn for the selection looks as if one could drag it. Missing it must not take the selection away.
  const missed =
    isEmpty &&
    before.some(
      (id) => view.shapes.isEligible(id) && view.shapes.isOnOutline(id, start.x, start.y),
    );
  let hasMoved = false;
  let inner: ViewportGesture | null = null;
  const marquee = (): Gesture => {
    let to = start;
    const area = () => ({
      x: Math.min(start.x, to.x),
      y: Math.min(start.y, to.y),
      width: Math.abs(to.x - start.x),
      height: Math.abs(to.y - start.y),
    });
    view.overlay = (debug) => {
      const { x, y, width, height } = area();
      debug.rect(x, y, width, height, { color: canvasColor.accent, alpha: 0.12, fill: true });
      debug.rect(x, y, width, height, { color: canvasColor.accent });
    };
    const finish = () => (view.overlay = null);
    return {
      move(pointer) {
        to = pointer;
        const found = view.shapes
          .within(area())
          .map((id) => (open.kind === "ok" ? outermost(open.resolved, id) : id));
        editor.select(add ? [...before, ...found] : found);
      },
      end: finish,
      cancel() {
        finish();
        editor.select(before);
      },
    };
  };
  const click = () => {
    if (shared) return view.choice.set({ at: { x: shared.x, y: shared.y }, ids: shared.ids });
    const place = view.onCanvas(start);
    const last = view.lastClick;
    const isSamePlace =
      last !== null && Math.hypot(place.x - last.x, place.y - last.y) <= CLICK_RANGE;
    view.lastClick = place;
    selectAt(view, { x: start.x, y: start.y, clicks: start.clicks, add, isSamePlace }, before);
  };
  return {
    get cursor() {
      return inner?.cursor;
    },
    move(pointer) {
      const distance = Math.hypot(pointer.x - start.x, pointer.y - start.y);
      if (!hasMoved && distance < CLICK_RANGE * view.pixel) return;
      hasMoved = true;
      if (missed && !isHeld) return;
      inner ??=
        isEmpty && !isHeld
          ? marquee()
          : moveGesture(view, { ...start, alt: start.alt || pointer.alt });
      inner?.move(pointer);
    },
    end(pointer) {
      if (inner) return inner.end(pointer);
      if (!hasMoved) click();
    },
    cancel: () => inner?.cancel(),
  };
}
