import { expect, test } from "bun:test";
import { EditSession, parseData, type DataRoot } from "@takten/commands";
import {
  bakeCurve2d,
  closestDistanceOnCurve2d,
  createRng,
  sampleCurve2d,
  type Vec2,
} from "@takten/math";
import { ComponentRegistry } from "@takten/scene";

import { pathKind } from "./authoring";
import { insertPoint, removePoint, setHandle, splitPath } from "./edit";
import { samplePoints, type PathDef } from "./index";

const PATH: PathDef = {
  points: [
    { x: 0, y: 0, out: { x: 5, y: 0 } },
    { x: 100, y: 50, in: { x: -300, y: 20 }, out: { x: 2, y: 1 } },
    { x: 130, y: 60 },
    { x: 400, y: -80 },
  ],
  markers: [
    { at: 1, name: "bend" },
    { at: 3, name: "end", wait: 30 },
  ],
};
const curveOf = (path: PathDef) => bakeCurve2d(path.points, path.closed);
const pointAt = (path: PathDef, distance: number) => {
  const { x, y } = sampleCurve2d(curveOf(path), distance, { x: 0, y: 0, tangentX: 0, tangentY: 0 });
  return { x, y };
};
const named = (path: PathDef) =>
  path.markers?.map(({ at, name }) => [name, path.points[at]?.x, path.points[at]?.y]);

test("splitting adds a point where asked, and neither the shape nor the markers move", () => {
  for (const closed of [false, true]) {
    const path = { ...PATH, closed };
    const { length } = curveOf(path);
    for (let i = 1; i < 40; i++) {
      const distance = (length * i) / 40;
      const { path: split, index } = splitPath(path, distance);
      expect(split.points).toHaveLength(5);
      const point = split.points[index];
      const wanted = pointAt(path, distance);
      expect(Math.hypot(point!.x - wanted.x, point!.y - wanted.y)).toBeLessThan(1e-6);
      expect(named(split)).toEqual(named(path));
      expect(Math.abs(curveOf(split).length - length)).toBeLessThan(1e-3);
      for (let k = 0; k <= 50; k++) {
        const a = pointAt(path, (length * k) / 50);
        const b = pointAt(split, (length * k) / 50);
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-3);
      }
    }
  }
  expect(splitPath(PATH, 0)).toEqual({ path: PATH, index: 0 });
});

test("a symmetric handle moves the opposite one", () => {
  const { points } = setHandle(PATH, 2, "out", { x: 10, y: -4 }, true);
  expect(points[2]).toEqual({ x: 130, y: 60, in: { x: -10, y: 4 }, out: { x: 10, y: -4 } });
  const one = setHandle(PATH, 1, "in", { x: -20, y: 0 });
  expect(one.points[1]).toEqual({ x: 100, y: 50, in: { x: -20, y: 0 }, out: { x: 2, y: 1 } });
  expect(setHandle(PATH, 1, "in", undefined, true).points[1]).toEqual({ x: 100, y: 50 });
});

test("a file is the same byte for byte after its edits were undone", () => {
  const file = "rail.path.json";
  const session = new EditSession({
    registry: new ComponentRegistry(),
    documents: new Map(),
    kinds: [pathKind],
    data: new Map([[file, parseData(pathKind, JSON.stringify(PATH), file)]]),
  });
  const text = () => pathKind.serialize(session.data.get(file) as DataRoot);
  const edit = (change: (path: PathDef) => PathDef) =>
    session.run(
      "document.write",
      { file, document: change(session.data.get(file) as unknown as PathDef) },
      "user:me",
    );
  const before = text();
  edit((path) => splitPath(path, 60).path);
  edit((path) => setHandle(path, 1, "out", { x: 30, y: 0 }, true));
  edit((path) => insertPoint(path, 0, { x: -50, y: 0 }));
  edit((path) => removePoint(path, 3));
  const after = session.data.get(file) as unknown as PathDef;
  // The marker of the removed point went with it.
  expect(named(after)).toEqual([["end", 400, -80]]);
  for (let i = 0; i < 4; i++) session.undo("user:me");
  expect(text()).toBe(before);
});

function distanceToPiece(a: Vec2, b: Vec2, x: number, y: number): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy);
  const on = Math.min(Math.max(t, 0), 1);
  return Math.hypot(a.x + dx * on - x, a.y + dy * on - y);
}

test("no point of 10,000 straight pieces is closer than the closest point", () => {
  const curve = curveOf(PATH);
  const pieces = Array.from({ length: 10_001 }, (_, i) => pointAt(PATH, (curve.length * i) / 1e4));
  const random = createRng(7);
  for (let i = 0; i < 1000; i++) {
    const x = -150 + random() * 600;
    const y = -200 + random() * 400;
    const found = pointAt(PATH, closestDistanceOnCurve2d(curve, x, y));
    let best = Infinity;
    for (let k = 1; k < pieces.length; k++) {
      best = Math.min(best, distanceToPiece(pieces[k - 1]!, pieces[k]!, x, y));
    }
    // It may be closer: straight pieces cut off the tips of sharp bends.
    expect(Math.hypot(found.x - x, found.y - y) - best).toBeLessThan(1e-4);
  }
});

test("sampled points are evenly spaced and include both ends, and a closed path does not repeat its start", () => {
  const curve = curveOf(PATH);
  const points = samplePoints(curve, 10);
  const count = points.length / 2 - 1;
  expect(Math.abs(curve.length / count - 10)).toBeLessThan(0.2);
  expect(points.slice(0, 2)).toEqual([0, 0]);
  expect(points.slice(-2)).toEqual([400, -80]);
  for (let i = 0; i <= count; i++) {
    const { x, y } = pointAt(PATH, (curve.length * i) / count);
    expect([points[i * 2], points[i * 2 + 1]]).toEqual([x, y]);
  }
  const square = bakeCurve2d(
    [
      { x: 0, y: 0 },
      { x: 30, y: 0 },
      { x: 30, y: 30 },
      { x: 0, y: 30 },
    ],
    true,
  );
  expect(samplePoints(square, 30).map((v) => Math.round(v * 1e6) / 1e6)).toEqual([
    0, 0, 30, 0, 30, 30, 0, 30,
  ]);
});
