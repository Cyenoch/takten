import { describe, expect, test } from "bun:test";
import { mat2d, sampleCurve2d } from "@takten/math";
import { EditSession } from "@takten/commands";
import { authoring, pathKind } from "@takten/path/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { previewTerrain } from "@takten/path/edit";
import type { PathDef } from "@takten/path";

import {
  asDataRoot,
  NEW_PATH,
  bakedCurve,
  terrainPath,
  TERRAIN_TEMPLATES,
  freeCopyFile,
  markerAt,
  pathValueName,
  setPointMarker,
  splitSegmentAt,
  stubHandlesOf,
  togglePointCurve,
} from "./model";

const CURVED: PathDef = {
  points: [
    { x: 0, y: 0, out: { x: 60, y: -40 } },
    { x: 160, y: 20, in: { x: -50, y: 60 }, out: { x: 50, y: -60 } },
    { x: 300, y: 120, in: { x: -40, y: 0 } },
  ],
  markers: [{ at: 1, name: "middle", wait: 30 }],
};

describe("path editor model", () => {
  test("splitting a curved segment adds a point without changing the curve shape", () => {
    const before = bakedCurve(CURVED);
    const midDistance = (before.points[0]! + before.points[1]!) / 2;
    const { path: afterDef, index } = splitSegmentAt(CURVED, midDistance);
    expect(index).toBe(1);
    expect(afterDef.points).toHaveLength(4);
    expect(markerAt(afterDef, 2)).toEqual({ at: 2, name: "middle", wait: 30 });

    const after = bakedCurve(afterDef);
    const sA = { x: 0, y: 0, tangentX: 0, tangentY: 0 };
    const sB = { x: 0, y: 0, tangentX: 0, tangentY: 0 };
    let maxDiff = 0;
    for (let i = 0; i <= 200; i++) {
      const d = (before.length * i) / 200;
      sampleCurve2d(before, d, sA);
      sampleCurve2d(after, d, sB);
      maxDiff = Math.max(maxDiff, Math.hypot(sA.x - sB.x, sA.y - sB.y));
    }
    expect(maxDiff).toBeLessThan(1e-3);
  });

  test("setting stop wait on an unnamed point assigns a valid name, and clearing removes it", () => {
    const base: PathDef = {
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
      ],
    };
    const withStop = setPointMarker(base, 1, { wait: 90 });
    expect(markerAt(withStop, 1)).toEqual({ at: 1, name: "Point 2", wait: 90 });

    const renamed = setPointMarker(withStop, 1, { name: "Station A" });
    expect(markerAt(renamed, 1)).toEqual({ at: 1, name: "Station A", wait: 90 });

    const zeroWaitCustom = setPointMarker(renamed, 1, { wait: 0 });
    expect(markerAt(zeroWaitCustom, 1)).toEqual({ at: 1, name: "Station A" });

    const cleared = setPointMarker(zeroWaitCustom, 1, { name: "" });
    expect(cleared.markers).toBeUndefined();

    // Zeroing wait on an auto-named marker removes it cleanly.
    const removedAuto = setPointMarker(withStop, 1, { wait: 0 });
    expect(removedAuto.markers).toBeUndefined();
  });

  test("toggling curve creates symmetric handles on an interior corner and removes them again", () => {
    const corner: PathDef = {
      points: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 100 },
      ],
    };
    const curved = togglePointCurve(corner, 1);
    const p = curved.points[1]!;
    expect(p.in).toBeDefined();
    expect(p.out).toBeDefined();
    expect(p.in!.x).toBeCloseTo(-p.out!.x, 6);
    expect(p.in!.y).toBeCloseTo(-p.out!.y, 6);

    const back = togglePointCurve(curved, 1);
    expect(back.points[1]).toEqual({ x: 100, y: 0 });
  });

  test("pull-out stubs appear only on corner sides of long enough segments", () => {
    const straight: PathDef = {
      points: [
        { x: 0, y: 0 },
        { x: 150, y: 0 },
        { x: 170, y: 0 },
      ],
    };
    const curve = bakedCurve(straight);
    const stubs = stubHandlesOf(straight, curve, mat2d.identity(), 1);
    // Segment 0->1 (150 px) gets both out(0) and in(1); segment 1->2 (20 px) gets none.
    expect(stubs.map(({ index, side }) => `${index}:${side}`)).toEqual(["0:out", "1:in"]);
  });

  test("generates non-colliding copy filenames and readable history labels", () => {
    const taken = new Set(["assets/paths/rail.path.json", "assets/paths/rail-2.path.json"]);
    expect(freeCopyFile("assets/paths/rail.path.json", (f) => taken.has(f))).toBe(
      "assets/paths/rail-3.path.json",
    );
    expect(pathValueName(["points", "1", "x"])).toEqual({ title: "Point 2 X", unit: "px" });
    expect(pathValueName(["points", "0", "out", "y"])).toEqual({
      title: "Point 1 Out handle Y",
      unit: "px",
    });
    expect(pathValueName(["markers", "0", "wait"])).toEqual({
      title: "Stop 1 Wait steps",
      unit: "steps",
    });
  });
});

test("terrain templates and conversions keep the source controls, markers and shared settings", () => {
  const hill = {
    ...TERRAIN_TEMPLATES.hill,
    markers: CURVED.markers!,
    terrain: { kind: "hill", width: 16, repeat: 48, joint: "round", baseY: 120 },
  } as const;
  const road = terrainPath(hill, "road");
  expect(road.points).toEqual(hill.points);
  expect(road.markers).toEqual(hill.markers);
  expect(road.terrain).toEqual({ kind: "road", width: 16, repeat: 48, joint: "round" });
  expect(previewTerrain(road)?.navigation.polygons).toHaveLength(1);
  const bank = terrainPath(
    { ...road, terrain: { ...road.terrain!, kind: "road", endWidth: 24, cap: "butt" } },
    "bank",
  );
  expect(bank.closed).toBe(true);
  expect(previewTerrain(bank)?.colliders.length).toBeGreaterThan(0);
  const open = terrainPath(bank, "hill");
  expect(Boolean(open.closed)).toBe(false);
  expect(previewTerrain(open)?.edge).toBeDefined();
  for (const template of Object.values(TERRAIN_TEMPLATES)) {
    for (const kind of ["road", "bank", "hill"] as const) {
      expect(previewTerrain(terrainPath(template, kind))?.fill.indices.length).toBeGreaterThan(0);
    }
  }
});

test("the final path revision must support its consumers, including across undo and scene-only edits", () => {
  const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
    transform,
    authoring,
  );
  const file = "scenes/hill.scene";
  const path = "paths/slope.path.json";
  const dataFile = "art/" + path;
  const session = new EditSession({
    registry,
    documents: new Map(),
    kinds: [pathKind],
    assetsDir: "art",
  });
  const write = (file: string, document: unknown) => ({
    name: "document.write",
    input: { file, document },
  });
  const assign = {
    name: "component.set",
    input: { file, entity: "land", component: "PathTerrain2D", fields: { path } },
  };
  const user = "user:artist";
  session.runBatch(
    [
      write(dataFile, NEW_PATH),
      write(file, {
        entities: {
          land: { Transform2D: {}, PathTerrain2D: {} },
          rider: { Transform2D: {}, PathFollow: { path } },
        },
      }),
    ],
    user,
  );
  expect(() => session.runBatch([assign], user, { label: "bind" })).toThrow(/terrain profile/);
  const hill = write(dataFile, TERRAIN_TEMPLATES.hill);
  session.runBatch([assign, hill], user);
  expect(() => session.run("document.write", write(dataFile, NEW_PATH).input, user)).toThrow(
    /terrain profile/,
  );
  expect(session.data.get(dataFile)).toEqual(asDataRoot(TERRAIN_TEMPLATES.hill));
  session.undo(user);
  expect(session.data.get(dataFile)).toEqual(asDataRoot(NEW_PATH));
  session.run(hill.name, hill.input, user);
  session.run(assign.name, assign.input, "user:second");
  expect(() => session.undo(user)).toThrow(/terrain profile/);
});
