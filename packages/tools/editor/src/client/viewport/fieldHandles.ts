import type { EntityId } from "@takten/ecs";
import type { CommandCall } from "@takten/commands";
import { rectContains, type Vec2 } from "@takten/math";
import { fieldWriteError, own, type JsonValue } from "@takten/scene";

import { countedLength, withoutItems } from "../componentFields";
import { isViewportEditable } from "../tree";
import { fieldValue } from "../values";
import { canvasColor } from "./colors";
import { distanceTo } from "./entityShapes";
import { distanceToFrame } from "./frameHandles";
import { commandGesture } from "./gestures";
import type {
  FieldTag,
  Outline,
  TagContent,
  Viewport,
  ViewportHandles,
  ViewportPointer,
} from "./types";

/** Pixels. */
const REACH = 8;
const RADIUS = 4.5;
const RADIUS_OVER = RADIUS + 1;
/** On a picture smaller than this they would leave no place to take it by. */
const LEAST = 32;

type Fields = Readonly<Record<string, JsonValue>>;

interface HandleLook {
  /** In world coordinates, like everything here. */
  readonly at: Vec2;
  readonly cursor: string;
  /** Dragging or clicking it makes something new, like a corner in the middle of an edge. */
  readonly adds?: boolean;
  /** It can also be dragged anywhere here, unless there is an entity below the pointer. */
  readonly line?: Outline;
  /** A thin line goes there, e.g. from the handle of a curve to its point. */
  readonly tether?: Vec2;
}

/** Something on the canvas that can be dragged. What it changes is up to its commands, e.g. a value of a data file. */
export interface Handle extends HandleLook {
  /** Of the undo step. */
  readonly label: string;
  /** Beside it from the moment it is dragged. */
  readonly tag: TagContent;
  /** What to do with the pointer there. Asked of the handle that was pressed, as it was then. */
  commandsAt(pointer: ViewportPointer): readonly CommandCall[];
  /** What a click with Alt does. */
  remove?(): readonly CommandCall[];
}

/** One that changes fields of a component. */
export interface FieldHandle extends HandleLook {
  /** What is shown beside it. */
  readonly shows: Pick<FieldTag, "fields" | "items" | "removable">;
  /** The fields with the pointer there. Asked of the handle that was pressed, as it was then. */
  fieldsAt(pointer: ViewportPointer): Fields;
}

export interface HandlePlace {
  readonly viewport: Viewport;
  readonly id: string;
  readonly entity: EntityId;
  /** As it is in the document, also where it has the default. */
  value(field: string): JsonValue;
  number(field: string): number;
}

const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);

/** Handles that change fields of the component, and show them. */
export const fieldHandles = (
  component: string,
  handlesOf: (place: HandlePlace) => readonly FieldHandle[],
): ViewportHandles =>
  canvasHandles(component, (place) => {
    const { editor } = place.viewport;
    const type = editor.registry.get(component);
    if (!type) return [];
    const commandsFor = (fields: Fields): readonly CommandCall[] => {
      const { file } = editor.ui.state;
      const input = { file, entity: place.id, component, fields };
      return [{ name: "component.set", input: input as CommandCall["input"] }];
    };
    const isFree = ({ shows }: FieldHandle) =>
      shows.fields.every(
        (field) =>
          fieldWriteError(type, field, "source") === null &&
          !type.labels.get(field)?.hidden &&
          editor.lockOf(place.id, component, field) === null,
      );
    return handlesOf(place)
      .filter(isFree)
      .map(({ shows, fieldsAt, ...look }): Handle => {
        const { fields, items, removable } = shows;
        const [field] = fields;
        const fieldType = type.fields.get(field);
        return {
          ...look,
          label: "component.set",
          tag: { component, ...shows },
          commandsAt: (pointer) => commandsFor(fieldsAt(pointer)),
          ...(fieldType?.kind === "list" &&
            !look.adds &&
            items &&
            removable && {
              remove: () =>
                commandsFor({
                  [field]: withoutItems(
                    fieldType,
                    place.value(field),
                    items,
                    countedLength(type, field, place.value),
                  ),
                }),
            }),
        };
      });
  });

/**
 * Handles that show while a single entity with the component is selected, with the tool that selects: the others have
 * something of their own to drag. Where a drag would move the entity, only the handle itself is in the way.
 */
export function canvasHandles(
  component: string,
  handlesOf: (place: HandlePlace) => readonly Handle[],
): ViewportHandles {
  return {
    component,
    create(viewport) {
      const { editor } = viewport;
      let over: Vec2 | null = null;

      const current = () => {
        const [id, ...others] = viewport.selection;
        const open = editor.document;
        const type = editor.registry.get(component);
        if (id === undefined || others.length > 0 || open.kind !== "ok" || !type) return null;
        if (editor.activeTool?.id !== "select") return null;
        if (!isViewportEditable(open.file, open.resolved, id)) return null;
        const entity = viewport.entity(id);
        const values = own(open.resolved.entities.get(id)?.components ?? {}, component);
        // For a moment, what is shown can be older than the document.
        if (entity === undefined || !values) return null;
        const value = (field: string) => fieldValue(type, values, field);
        const number = (field: string) => Number(value(field));
        const handles = handlesOf({ viewport, id, entity, value, number });
        const picture = viewport.box(id)?.rect;
        const least = LEAST * viewport.pixel;
        const isTight =
          picture && viewport.corners(id) && Math.min(picture.width, picture.height) < least;
        const free = isTight
          ? handles.filter(({ at }) => !rectContains(picture, at.x, at.y))
          : handles;
        return { id, handles: free };
      };

      const handleAt = (handles: readonly Handle[], p: Vec2): Handle | null => {
        const reach = REACH * viewport.pixel;
        const [nearest] = handles
          .filter(({ at }) => distance(at, p) <= reach)
          // What is there goes before what could be added.
          .sort(
            (a, b) =>
              Number(a.adds ?? false) - Number(b.adds ?? false) ||
              distance(a.at, p) - distance(b.at, p),
          );
        if (nearest) {
          const away = distance(nearest.at, p);
          if (away <= RADIUS_OVER * viewport.pixel) return nearest;
          const isOther = distanceToFrame(viewport, p) < away || viewport.isHeldAt(p.x, p.y);
          return isOther ? null : nearest;
        }
        const onLine = handles.find(({ line }) => line && distanceTo(line, p.x, p.y) <= reach / 2);
        if (!onLine) return null;
        const below = viewport.pick(p.x, p.y);
        return below === null || viewport.isBackground(below) ? onLine : null;
      };

      return {
        draw(draw) {
          const { handles } = current() ?? {};
          if (!handles) return;
          const hovered = over && handleAt(handles, over);
          const px = viewport.pixel;
          for (const { at, tether } of handles) {
            if (tether) draw.line(at.x, at.y, tether.x, tether.y, { color: canvasColor.accent });
          }
          for (const { at, adds } of handles) {
            const isOver = hovered?.at.x === at.x && hovered.at.y === at.y;
            const radius = (isOver ? RADIUS_OVER : adds ? RADIUS - 1.5 : RADIUS) * px;
            const alpha = adds && !isOver ? 0.6 : 1;
            draw.circle(at.x, at.y, radius, { color: 0xffffff, alpha, fill: true });
            draw.circle(at.x, at.y, radius, { color: canvasColor.accent, alpha, width: 2 });
          }
        },
        press(pointer) {
          const now = current();
          const handle = now && handleAt(now.handles, pointer);
          if (!now || !handle) return null;
          const { id } = now;
          if (pointer.alt && handle.remove) {
            void editor.runAll(handle.label, handle.remove());
            return { move() {}, end() {}, cancel() {} };
          }
          // Pressed a little beside it, or somewhere on its line.
          const isNear = distance(handle.at, pointer) <= REACH * viewport.pixel;
          const beside = isNear
            ? { x: handle.at.x - pointer.x, y: handle.at.y - pointer.y }
            : { x: 0, y: 0 };
          let at: Vec2 = isNear ? handle.at : pointer;
          // A corner that is not there yet has no values.
          const rect = viewport.box(id)?.rect;
          const awayFrom = rect && { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          const show = () =>
            viewport.showValues({
              entity: id,
              ...handle.tag,
              at: () => at,
              ...(awayFrom && { awayFrom }),
            });
          if (!handle.adds) show();
          const gesture = commandGesture(viewport, handle.label, (to) => {
            at = { x: to.x + beside.x, y: to.y + beside.y };
            over = at;
            return handle.commandsAt({ ...to, ...at });
          });
          let isMoved = false;
          const move = (to: ViewportPointer) => {
            isMoved = true;
            gesture.move(to);
            show();
          };
          return {
            ...gesture,
            move,
            end(to) {
              // A click makes it where it is shown.
              if (handle.adds && !isMoved && !to.alt) move(pointer);
              gesture.end(to);
            },
          };
        },
        hover(pointer) {
          over = pointer;
          const { handles } = current() ?? {};
          return (handles && handleAt(handles, pointer)?.cursor) ?? null;
        },
        leave() {
          over = null;
        },
      };
    },
  };
}
