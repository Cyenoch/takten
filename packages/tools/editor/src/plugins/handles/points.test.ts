import { expect, test } from "bun:test";
import { defineComponent, f32, fixedArray, u8 } from "@takten/ecs";
import { mat2d } from "@takten/math";
import { ComponentRegistry } from "@takten/scene";

import type { HandlePlace, ViewportPointer } from "../../client/api";
import { pointHandles } from "./points";

function lineHandles(points: Record<string, number>, count: number) {
  const Line = defineComponent("Line", { points: fixedArray(f32(0), 20), pointCount: u8(0) });
  const registry = new ComponentRegistry().register(Line, {
    fields: { pointCount: { countOf: { field: "points", size: 2 } } },
  });
  const component = registry.get("Line")!;
  const place = {
    value: (key: string) => (key === "points" ? points : count),
    viewport: { pixel: 1, snapping: false, step: 1, snap: (x: number, y: number) => ({ x, y }) },
  } as unknown as HandlePlace;
  return pointHandles(place, {
    component,
    field: "points",
    matrix: mat2d.identity(),
    capacity: 10,
    closed: false,
    least: 2,
  });
}

test("dragging the origin handle retains the other points in a sparse line", () => {
  const handles = lineHandles({ p0x: -12, p2x: 12, p2y: 3 }, 3);
  expect(handles.map(({ at }) => at)).toEqual([
    { x: -12, y: 0 },
    { x: 0, y: 0 },
    { x: 12, y: 3 },
  ]);
  expect(handles[1]!.fieldsAt({ x: 2, y: 3 } as ViewportPointer)).toEqual({
    points: { p0x: -12, "slot-1": 0, "slot-2": 2, "slot-3": 3, p2x: 12, p2y: 3 },
  });
});

test("inserting a point keeps a positional list and identifies the new point's slots", () => {
  const middle = lineHandles({ p0x: -40, p1x: 40 }, 2).find((handle) => handle.adds)!;
  expect(middle.fieldsAt({ x: 0, y: 3 } as ViewportPointer)).toEqual({
    points: { "slot-0": -40, "slot-1": 0, "slot-2": 0, "slot-3": 3, "slot-4": 40, "slot-5": 0 },
  });
  expect(middle.shows.items).toEqual(["slot-2", "slot-3"]);
});
