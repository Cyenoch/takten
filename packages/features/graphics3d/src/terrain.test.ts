import { expect, test } from "bun:test";
import { DataReader } from "@takten/assets";
import { EditSession, parseData, projectCommands, replayLog } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";

import {
  brushTerrain,
  createTerrainStroke,
  terrainKind,
  terrainOf,
  type TerrainStroke,
} from "./authoring";
import { readTerrain, terrainDensity, terrainShape } from "./index";

const file = "assets/terrain/ridge.terrain.json";
const hill = {
  columns: 2,
  rows: 1,
  width: 4,
  depth: 1,
  heights: [0, 2, 1, 0, -3, 5],
  colors: [0xff0000, 0xffffff, 0, 0xf0f0f0, 0x538537, 0xffffff],
};

const flat = {
  columns: 4,
  rows: 2,
  width: 8,
  depth: 2,
  heights: Array.from({ length: 15 }, () => 0),
};
const stroke: TerrainStroke = {
  mode: "raise",
  radius: 0.5,
  strength: 0.75,
  points: [
    { x: -4, z: 0 },
    { x: 4, z: 0 },
  ],
};
const user = "user:painter";

function open(text = JSON.stringify(flat)) {
  const registry = new ComponentRegistry();
  const kinds = [terrainKind];
  return new EditSession({
    registry,
    documents: new Map(),
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
    data: new Map([[file, parseData(terrainKind, text, file)]]),
  });
}

test("a continuous local stroke matches the preview and makes one reversible edit", () => {
  const session = open();
  const before = session.data.get(file)!;
  const preview = brushTerrain(terrainOf(before), stroke);
  expect(preview.heights).toEqual([0, 0.75, 0, 0, 0.75, 0, 0, 0.75, 0, 0, 0.75, 0, 0, 0.75, 0]);
  expect(before).toEqual(flat);
  session.run("terrain.stroke", { file, stroke }, user);
  expect(terrainOf(session.data.get(file)!)).toEqual(preview);
  session.undo(user);
  expect(session.data.get(file)).toBe(before);
  expect(session.canUndo(user)).toBe(false);
  session.redo(user);
  expect(terrainOf(session.data.get(file)!)).toEqual(preview);
  expect(brushTerrain(preview, { ...stroke, mode: "lower" })).toEqual(flat);
  const replay = open();
  replayLog(replay, session.log);
  expect(replay.data).toEqual(session.data);
});

test("lost hits split one local stroke without bridging the gap or losing either endpoint", () => {
  const draft = createTerrainStroke(flat, { mode: "raise", radius: 1, strength: 1 });
  draft.add({ x: -4, z: 0 });
  const first = draft.preview();
  expect(first.heights[1]).toBe(1);
  draft.add({ x: -4, z: 0.1 });
  expect(draft.preview()).toBe(first);
  draft.add(undefined);
  const edge = draft.preview();
  expect(edge.heights[2]).toBeCloseTo(0.1);
  expect(first.heights[2]).toBe(0);
  draft.add({ x: 4, z: 0 });
  draft.add({ x: 4, z: -0.1 });
  const done = draft.finish();
  expect(done.heights[7]).toBe(0);
  expect(done.heights[13]).toBe(1);
  expect(done.heights[12]).toBeCloseTo(0.1);
  expect(draft.preview()).toBe(done);
  expect(draft.finish()).toBe(done);
  const session = open();
  const original = session.data.get(file);
  session.run("terrain.stroke", { file, stroke: draft.input }, user);
  expect(done).toEqual(terrainOf(session.data.get(file)!));
  session.undo(user);
  expect(session.data.get(file)).toBe(original!);
  expect(session.canUndo(user)).toBeFalse();
});

test("dense local hits keep their endpoint, and a full stroke still commits as one edit", () => {
  const draft = createTerrainStroke(flat, { mode: "raise", radius: 1, strength: 1 });
  for (let i = 0; i <= 20_000; i++) draft.add({ x: 0, z: i / 200_000 });
  expect(draft.input.points).toHaveLength(1);
  const center = draft.preview();
  expect(center.heights[8]).toBe(0);
  draft.add(undefined);
  expect(draft.preview().heights[8]).toBeCloseTo(0.1);
  for (let i = 0; i <= 20_000; i++) draft.add({ x: i % 2 === 0 ? -4 : 4, z: 0 });
  expect(draft.full).toBeTrue();
  expect(draft.input.points).toHaveLength(16_384);
  const preview = draft.preview();
  expect(draft.finish()).toBe(preview);
  const session = open();
  session.run("terrain.stroke", { file, stroke: draft.input }, user);
  expect(preview).toEqual(terrainOf(session.data.get(file)!));
  session.undo(user);
  expect(session.data.get(file)).toEqual(flat);
  session.redo(user);
  expect(preview).toEqual(terrainOf(session.data.get(file)!));
});

test("revisiting covered ground keeps the preview and finishing seals the command", () => {
  const draft = createTerrainStroke(flat, { mode: "lower", radius: 1, strength: 1 });
  draft.add({ x: -4, z: 0 });
  draft.add({ x: 4, z: 0 });
  const preview = draft.preview();
  draft.add({ x: -4, z: 0 });
  expect(draft.preview()).toBe(preview);
  expect(draft.finish()).toBe(preview);
  draft.add({ x: 0, z: 1 });
  expect(draft.input.points).toHaveLength(3);
  expect(draft.finish()).toBe(preview);
});

test("incremental previews and replay agree across breaks, brush modes and shapes", () => {
  const field = { ...flat, heights: flat.heights.map((_, i) => ((i * 7) % 13) / 3) };
  const hits = [
    { x: -3.1, z: 0.6 },
    { x: -2, z: 1 },
    { x: -1.95, z: 1 },
    undefined,
    { x: 3.5, z: -1 },
    { x: 1, z: 0.7 },
    { x: -2, z: -1 },
    { x: -2.02, z: -1 },
  ];
  for (const mode of ["raise", "lower", "smooth", "level", "paint", "density"] as const) {
    for (const shape of ["circle", "square"] as const) {
      const draft = createTerrainStroke(field, {
        mode,
        shape,
        radius: 1.7,
        strength: 0.8,
        color: 0x12a0d3,
      });
      for (const hit of hits) {
        draft.add(hit);
        expect(draft.preview()).toEqual(brushTerrain(field, draft.input));
      }
      const final = draft.finish();
      const session = open(JSON.stringify(field));
      session.run("terrain.stroke", { file, stroke: draft.input }, user);
      expect(final).toEqual(terrainOf(session.data.get(file)!));
    }
  }
});

test("overlapping segments respect the cropped tile on both axes and apply falloff once", () => {
  const [left, right] = stroke.points;
  const cropped = {
    ...stroke,
    radius: 2,
    strength: 1,
    bounds: { x: 1, z: 0, endX: 3, endZ: 1 },
  };
  const result = brushTerrain(flat, {
    ...cropped,
    points: [left!, { x: 0, z: 0 }, right!, right!, left!],
  });
  expect(result.heights).toEqual([0, 0, 0, 0.5, 1, 0, 0.5, 1, 0, 0.5, 1, 0, 0, 0, 0]);
  expect(brushTerrain(flat, cropped)).toEqual(result);
  expect(brushTerrain(flat, { ...stroke, points: [{ x: -10, z: 0 }] })).toBe(flat);
});

test("cancellation and empty edits preserve the original document and history", () => {
  const session = open();
  const before = session.data.get(file)!;
  const drag = session.begin(user, "Sculpt terrain");
  drag.run("terrain.stroke", { file, stroke });
  expect(session.data.get(file)).not.toBe(before);
  drag.bail();
  expect(session.data.get(file)).toBe(before);
  expect(
    session.run("terrain.stroke", { file, stroke: { ...stroke, strength: 0 } }, user),
  ).toBeNull();
  expect(session.history).toHaveLength(0);
  expect(session.log).toHaveLength(0);
});

test("a bad stroke fails before changing the document or recording a step", () => {
  const session = open();
  const before = session.data.get(file)!;
  for (const bad of [
    { radius: 0 },
    { strength: 1.01 },
    { points: [] },
    { points: [{ x: 0, z: Infinity }] },
    { points: [{ x: 0, z: 0, start: "true" }] },
    { shape: "triangle" },
    { mode: "paint", color: -1 },
    { mode: "density", density: -0.01 },
    { mode: "density", density: 1.01 },
    { mode: "density", density: NaN },
    { bounds: { x: 0, z: 0, endX: 5, endZ: 2 } },
    { bounds: { x: 3, z: 0, endX: 1, endZ: 2 } },
  ]) {
    expect(() =>
      session.run("terrain.stroke", { file, stroke: { ...stroke, ...bad } }, user),
    ).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT", message: expect.stringContaining(file) }),
    );
  }
  expect(session.data.get(file)).toBe(before);
  expect(session.history).toHaveLength(0);
});

test("level samples the first triangle once or uses an explicit height", () => {
  const level = {
    mode: "level",
    radius: 0.75,
    strength: 1,
    points: [
      { x: -1, z: 0 },
      { x: 0, z: 0.5 },
      { x: 2, z: 0.5 },
    ],
    bounds: { x: 1, z: 0, endX: 2, endZ: 1 },
  } as const;
  const result = brushTerrain(hill, level);
  expect(result.heights).toEqual([0, 2, 1, 1.5, -3, 1.5]);
  expect(result.colors).toBe(hill.colors);
  expect(brushTerrain(hill, { ...level, height: 0 }).heights[5]).toBe(0);
  expect(brushTerrain(hill, { ...level, height: 0.3 }).heights[5]).toBe(0.3);
  expect(brushTerrain(flat, { ...level, height: 0 })).toBe(flat);
});

test("sampling flat fractional ground for a level stroke adds no rounding-only edit", () => {
  const floor = { columns: 1, rows: 1, width: 2, depth: 2, heights: [0.1, 0.1, 0.1, 0.1] };
  const level = {
    ...stroke,
    mode: "level",
    radius: 4,
    strength: 1,
    points: [{ x: -0.5, z: -0.7 }],
  } as const;
  expect(brushTerrain(floor, level)).toBe(floor);
  expect(
    open(JSON.stringify(floor)).run("terrain.stroke", { file, stroke: level }, user),
  ).toBeNull();
});

test("smoothing uses the original neighborhood at every point, including boundary vertices", () => {
  const field = {
    ...flat,
    heights: [0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 0],
  };
  const smooth = { ...stroke, mode: "smooth", strength: 1 } as const;
  const path = brushTerrain(field, smooth);
  expect(path.heights).toEqual([0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0]);
  expect(brushTerrain(field, { ...smooth, points: [{ x: 0, z: 1 }] }).heights[8]).toBe(1.5);
  expect(brushTerrain(flat, smooth)).toBe(flat);
});

test("the first paint stroke tints white samples and survives undo, redo and reopening", () => {
  const session = open();
  const paint = { ...stroke, mode: "paint", color: 0x00aa44, strength: 0.5 } as const;
  const preview = brushTerrain(flat, paint);
  expect(preview.heights).toBe(flat.heights);
  expect(preview.colors?.[0]).toBe(0xffffff);
  expect(preview.colors?.[7]).toBe(0x80d5a2);
  session.run("terrain.stroke", { file, stroke: paint }, user);
  expect(terrainOf(session.data.get(file)!)).toEqual(preview);
  session.undo(user);
  expect(terrainOf(session.data.get(file)!).colors).toBeUndefined();
  session.redo(user);
  const reopened = open(terrainKind.serialize(session.data.get(file)!));
  expect(terrainOf(reopened.data.get(file)!)).toEqual(preview);
  expect(brushTerrain(flat, { ...paint, color: 0xffffff })).toBe(flat);
});

test("a cropped density stroke respects breaks, falloff, undo and an empty mask", () => {
  const grid = { ...flat, colors: flat.heights.map((_, i) => 0x338800 + i) };
  const session = open(JSON.stringify(grid));
  const initial = session.data.get(file)!;
  const paint = {
    mode: "density",
    density: 0.8,
    radius: 2,
    strength: 0.5,
    bounds: { x: 1, z: 0, endX: 3, endZ: 1 },
    points: [
      { x: -4, z: 0 },
      { x: -2, z: 0 },
      { x: -4, z: 0 },
      { x: 2, z: 0, start: true },
      { x: 4, z: 0 },
    ],
  } as const;
  const run = (change: Partial<TerrainStroke>) =>
    session.run("terrain.stroke", { file, stroke: { ...paint, ...change } }, user);
  expect(run({ strength: 0 })).toBeNull();
  expect(run({ density: 0 })).toBeNull();
  expect(run({ points: [{ x: -20, z: 0 }] })).toBeNull();
  expect(session.data.get(file)).toBe(initial);
  expect(session.history).toHaveLength(0);
  run({});
  const painted = session.data.get(file)!;
  const density = [0, 0, 0, 0.2, 0.4, 0, 0, 0, 0, 0.2, 0.4, 0, 0, 0, 0];
  expect(painted).toEqual({ ...grid, density });
  expect(terrainShape(terrainOf(painted))).toEqual(flat);
  expect(session.history).toHaveLength(1);
  run({ density: 0, strength: 1, radius: 0.5 });
  expect(terrainOf(session.data.get(file)!).density).toEqual([
    0, 0, 0, 0.2, 0, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 0,
  ]);
  expect(run({ density: 0, strength: 1, radius: 0.5 })).toBeNull();
  session.undo(user);
  expect(session.data.get(file)).toBe(painted);
  session.undo(user);
  expect(session.data.get(file)).toBe(initial);
  expect(session.canUndo(user)).toBeFalse();
  session.redo(user);
  expect(open(terrainKind.serialize(session.data.get(file)!)).data.get(file)).toEqual(painted);
});

test("a square brush uses the larger axis distance along the entire drag", () => {
  const field = { ...flat, width: 4 };
  const point = { ...stroke, radius: 1.25, strength: 1, points: [{ x: 0, z: 0 }] };
  const circle = brushTerrain(field, point);
  expect(circle.heights[11]).toBe(0);
  const square = { ...point, shape: "square" } as const;
  expect(brushTerrain(field, square).heights[11]).toBeCloseTo(0.2);
  const drag = {
    ...square,
    radius: 1,
    points: [
      { x: -2, z: -1 },
      { x: 2, z: 1 },
    ],
  };
  // The nearest square on the path touches (0, 1) at its top-left corner.
  expect(brushTerrain(field, drag).heights[8]).toBeCloseTo(1 / 3);
});

test("density follows both full-resolution triangles, including their diagonal and perimeter", () => {
  const sample = terrainDensity({ ...hill, density: [0, 1, 0.5, 0, 0.25, 0.75] });
  expect(sample(-1.5, 90, -0.25)).toBe(0.375);
  expect(sample(-0.5, -90, 0.25)).toBe(0.375);
  expect(sample(-1.5, 0, 0.25)).toBe(0.875);
  expect(sample(0, 0, 0)).toBe(0.25);
  expect(sample(2, 0, 0.5)).toBe(0.75);
  expect(sample(2, 0, 0)).toBe(0.5);
  expect(sample(-2, 0, 0.5)).toBe(1);
  expect(sample(2.0001, 0, 0)).toBe(0);
  expect(sample(-2, 0, 0.5001)).toBe(0);
  expect(terrainDensity(hill)(-1, 0, 0)).toBe(0);
});

test("a non-square terrain keeps its density through sculpting, tinting and reopening", () => {
  const density = [0, 0.25, 1, 0.7, 0, 0.5];
  const session = open(JSON.stringify({ ...hill, density }));
  const hit = { ...stroke, points: [{ x: -2, z: -0.5 }] };
  session.run("terrain.stroke", { file, stroke: hit }, user);
  session.run("terrain.stroke", { file, stroke: { ...hit, mode: "paint", color: 0 } }, user);
  const text = terrainKind.serialize(session.data.get(file)!);
  const saved = terrainOf(open(text).data.get(file)!);
  expect(saved.heights[0]).toBe(0.75);
  expect(saved.colors?.[0]).not.toBe(hill.colors[0]);
  expect(saved.density).toEqual(density);
  expect(readTerrain(new DataReader(JSON.parse(text), file))).toEqual(saved);
});

test("the runtime and the editor validate the same height, tint and density samples", () => {
  const data = parseData(terrainKind, JSON.stringify(hill), file);
  expect(terrainOf(data, file)).toEqual(hill);
  expect(readTerrain(new DataReader(hill, file))).toEqual(hill);
  expect(parseData(terrainKind, terrainKind.serialize(data), file)).toEqual(data);
  for (const [bad, path] of [
    [{ columns: 0 }, "/columns"],
    [{ rows: 1.5 }, "/rows"],
    [{ depth: -1 }, "/depth"],
    [{ width: 1e80 }, "/width"],
    [{ heights: [0] }, "/heights"],
    [{ heights: [0, 2, 1, 0, "1", 5] }, "/heights/4"],
    [{ heights: [0, 2, 1e80, 0, 0, 5] }, "/heights/2"],
    [{ colors: [0] }, "/colors"],
    [{ colors: [0, 2, 1, 0x1000000, 0, 5] }, "/colors/3"],
    [{ colors: [0.5, 2, 1, 0, 0, 5] }, "/colors/0"],
    [{ density: [0] }, "/density"],
    [{ density: [0, -0.1, 0, 1, 0, 0] }, "/density/1"],
    [{ density: [0, 0, 0, 0, 0, 1.01] }, "/density/5"],
    [{ density: [0, 0, "0.5", 0, 0, 1] }, "/density/2"],
  ] as const) {
    expect(() => terrainKind.normalize({ ...hill, ...bad }, file)).toThrow(
      expect.objectContaining({ issues: [expect.objectContaining({ file, path })] }),
    );
  }
  expect(() =>
    readTerrain(new DataReader({ ...hill, heights: [0, 2, NaN, 1, 2, 3] }, file)),
  ).toThrow(/ridge\.terrain\.json heights\[2\]/);
  expect(() =>
    readTerrain(new DataReader({ ...hill, density: [0, 1, 0, NaN, 0, 0] }, file)),
  ).toThrow(/ridge\.terrain\.json density\[3\]/);
});
