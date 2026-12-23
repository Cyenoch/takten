import { expect, test } from "bun:test";
import { editVoxel, evaluateVoxel, readVoxel, voxelCell, type VoxelDocument } from "@takten/voxel";
import { resolveInput } from "../src/models/tools/input";
import { stampProposal } from "../src/models/tools/proposal";
import { inspectGrid } from "../src/models/tools/spatial";

const file = "assets/strip.voxel";
const target = "assets/result.voxel";
const anchor = [0, 0, 0] as const;
function stripes(width: number, side = width) {
  return readVoxel({
    version: 1,
    size: [width, side, side],
    pivot: anchor,
    cellSize: 1,
    palette: { red: "#0000FF", blue: "#00FFFF" },
    order: ["body"],
    parts: {
      body: {
        ops: ["red", "blue"].map((color, x) => ({
          id: color,
          action: "add",
          color,
          shape: { kind: "point", at: [x, 0, 0] },
          repeat: { count: [Math.floor((width + 1 - x) / 2), side, side], stride: [2, 1, 1] },
        })),
      },
    },
  });
}
test("fragmented selection inspection counts all runs and resumes at the next run", () => {
  const data = new Map([[file, stripes(80)]]);
  const input = resolveInput("", "assets", data, "strip.voxel");
  const snapshot = { input, source: "session" as const, revision: "a", diskRevision: "a" };
  const query = { file, topic: "selection" as const, select: { swatches: ["red"] }, limit: 1 };
  const first = inspectGrid(snapshot, query);
  expect(first).toMatchObject({
    cells: 256000,
    coverage: { start: 0, end: 1, total: 256000 },
    items: [{ id: "0", run: [0, 0, 0, 1] }],
    complete: false,
  });
  const next = { ...query, cursor: first.nextCursor! };
  expect(inspectGrid(snapshot, next)).toMatchObject({
    coverage: { start: 1, end: 2, total: 256000 },
    items: [{ id: "1", run: [0, 0, 2, 3] }],
  });
  expect(() => inspectGrid({ ...snapshot, revision: "b" }, next)).toThrow(/Stale cursor/);
});

const result = readVoxel({
  version: 1,
  size: [9, 9, 9],
  cellSize: 1,
  pivot: anchor,
  palette: { red: "#FF0000" },
  order: ["body"],
  parts: { body: {} },
});
function propose(source: VoxelDocument, mapping: Record<string, string>, destination = result) {
  const data = new Map([
    [file, source],
    [target, destination],
  ]);
  return stampProposal(data, {
    file: target,
    stamp: {
      file,
      anchor,
      part: "body",
      at: [4, 1, 4],
      mapping,
      select: {},
    },
  });
}
test("stamp previews refuse conflicting swatches and place remapped stripes in a fresh part", () => {
  const source = stripes(3, 1);
  expect(() => propose(source, {})).toThrow(/red/);
  expect(() => propose(source, { red: "new", blue: "new" })).toThrow(/one color/);
  const plan = propose(source, { red: "red", blue: "red" });
  const input = plan.commands[0]!.input;
  expect(input).toMatchObject({
    file: target,
    expectedDependencies: { [file]: expect.any(String) },
  });
  const { changes } = input as { changes: unknown };
  const grid = evaluateVoxel(editVoxel(result, { changes }));
  expect(grid.doc.parts.body!.ops).toHaveLength(0);
  for (const x of [4, 5, 6])
    expect(voxelCell(grid, [x, 1, 4])).toMatchObject({
      owner: { part: "motif1" },
      swatch: "red",
      color: "#FF0000",
    });
  expect(propose(source, { red: "paint" }).commands[0]!.input).toMatchObject({
    changes: [
      { kind: "swatch", id: "paint", color: "#0000FF" },
      { kind: "swatch", id: "blue", color: "#00FFFF" },
      { kind: "insertPart", part: "motif1" },
      { kind: "stamp", part: "motif1" },
    ],
  });
});

test("a full destination palette accepts a complete remap and rejects an appended color", () => {
  const source = stripes(3, 1);
  const palette = Object.fromEntries(
    Array.from({ length: 255 }, (_, i) => ["role" + i, "#111111"]),
  );
  const full = readVoxel({ ...result, palette });
  expect(() => propose(source, { red: "role0" }, full)).toThrow(/255 swatches/);
  expect(propose(source, { red: "role0", blue: "role0" }, full).details).toMatchObject({
    stamp: { part: "motif1", mapping: { red: "role0", blue: "role0" } },
  });
});

test("a stamp exceeding the source budget fails before delivery and suggests a smaller selection", () => {
  // 55³ has fewer than 174,763 runs but their encoded coordinates already exceed 2 MiB.
  for (const width of [55, 80])
    expect(() => propose(stripes(width), { red: "red" })).toThrow(/2 MiB.*select/i);
});
