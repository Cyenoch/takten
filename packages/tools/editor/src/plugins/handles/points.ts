import type { Mat2d, Vec2 } from "@takten/math";
import {
  fixedArrayEntries,
  fixedArrayIndex,
  isObject,
  type ComponentType,
  type JsonValue,
} from "@takten/scene";

import { countedLength } from "../../client/componentFields";
import type { FieldHandle, HandlePlace } from "../../client/viewport/fieldHandles";
import { pointIn, toWorld } from "../../client/viewport/points";

/** Pixels. A shorter edge has no room for a handle of its own. */
const LEAST_EDGE = 36;

/** A list of numbers that are the coordinates of points. */
export interface PointList {
  readonly component: ComponentType;
  readonly field: string;
  readonly closed: boolean;
  /** What has fewer is nothing. */
  readonly least: number;
  readonly capacity: number;
  /** From the space of the points to the world. */
  readonly matrix: Readonly<Mat2d>;
}

/** A handle for every point, and one in the middle of every edge that makes a new one. */
export function pointHandles(place: HandlePlace, list: PointList): readonly FieldHandle[] {
  const { component, field, closed, least, capacity, matrix } = list;
  const type = component.fields.get(field);
  const value = place.value(field);
  if (type?.kind !== "list" || !isObject(value) || matrix.a * matrix.d === matrix.b * matrix.c)
    return [];
  const entries = fixedArrayEntries(type, value, countedLength(component, field, place.value));
  if (typeof entries === "string") return [];
  const positional = fixedArrayIndex(entries[0]?.[0] ?? "") !== undefined;
  const itemId = (index: number) =>
    positional ? `slot-${index}` : String(index + 1).padStart(3, "0");
  const coordinates = Object.fromEntries(entries);
  const points = Array.from({ length: Math.floor(entries.length / 2) }, (_, i) => {
    const [x, y] = [entries[2 * i], entries[2 * i + 1]] as [
      [string, JsonValue],
      [string, JsonValue],
    ];
    return { ids: [x[0], y[0]] as const, x: Number(x[1]), y: Number(y[1]) };
  });
  const listOf = (of: readonly Vec2[]) => ({
    [field]: Object.fromEntries(
      of.flatMap(({ x, y }, i) => [
        [itemId(2 * i), x],
        [itemId(2 * i + 1), y],
      ]),
    ),
  });
  const corners = points.map(({ ids, x, y }): FieldHandle => {
    const [idX, idY] = ids;
    return {
      at: toWorld(matrix, x, y),
      cursor: "move",
      shows: { fields: [field], items: ids, removable: points.length > least },
      fieldsAt(p) {
        const to = pointIn(place.viewport, matrix, p);
        return { [field]: { ...coordinates, [idX]: to.x, [idY]: to.y } };
      },
    };
  });
  if (points.length < 2 || points.length >= capacity) return corners;
  const edges = closed && points.length > 2 ? points.length : points.length - 1;
  const middles = Array.from({ length: edges }, (_, i): FieldHandle | null => {
    const [from, to] = [corners[i], corners[(i + 1) % points.length]] as [FieldHandle, FieldHandle];
    const length = Math.hypot(to.at.x - from.at.x, to.at.y - from.at.y);
    if (length < LEAST_EDGE * place.viewport.pixel) return null;
    return {
      at: { x: (from.at.x + to.at.x) / 2, y: (from.at.y + to.at.y) / 2 },
      cursor: "copy",
      adds: true,
      shows: {
        fields: [field],
        items: [itemId(2 * i + 2), itemId(2 * i + 3)],
        removable: points.length >= least,
      },
      fieldsAt: (p) =>
        listOf((points as readonly Vec2[]).toSpliced(i + 1, 0, pointIn(place.viewport, matrix, p))),
    };
  });
  return [...corners, ...middles.filter((handle) => handle !== null)];
}
