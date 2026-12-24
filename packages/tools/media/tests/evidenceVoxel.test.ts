import { expect, test } from "bun:test";
import { editVoxel, evaluateVoxel, readVoxel } from "@takten/voxel";
import sharp from "sharp";
import { renderVoxelEvidence } from "../src/models/evidence";
import { compileVoxel } from "../src/models/voxel";

function head(y = 4) {
  return evaluateVoxel(
    readVoxel({
      version: 1,
      size: [12, 10, 6],
      pivot: [6, 0, 3],
      cellSize: 0.05,
      palette: { shell: "#E0AE67", ink: "#182234" },
      order: ["head", "eye.left"],
      parts: {
        head: {
          ops: [
            {
              id: "solid",
              action: "add",
              color: "shell",
              shape: { kind: "box", min: [0, 0, 0], max: [12, 10, 6] },
            },
          ],
        },
        "eye.left": {
          offset: [8, y, 5],
          ops: [
            {
              id: "pupil",
              action: "paint",
              target: "head",
              color: "ink",
              shape: { kind: "box", min: [0, 0, 0], max: [2, 2, 1] },
            },
          ],
        },
      },
      delivery: { mode: "exact" },
    }),
  );
}
const front = { width: 120, height: 100, padding: 0, views: ["front"] } as const;

test("the PNG shows the two contact edges in source and delivery while picking still reads the palette", async () => {
  const doc = head().doc;
  const part = readVoxel({ ...doc, order: ["head"], parts: { head: doc.parts.head } });
  const split = (crease: boolean) =>
    evaluateVoxel(
      editVoxel(part, {
        changes: [
          { kind: "split", part: "head", axis: "x", cuts: [6], pieces: ["a", "b"], crease },
        ],
      }),
    );
  const source = split(true);
  const plain = split(false);
  const image = await renderVoxelEvidence(source, {
    ...front,
    images: "sheet",
    stage: "delivery",
    delivery: source,
  });
  const raw = await sharp(image.png!).raw().toBuffer();
  const red = (x: number) => raw[(50 * front.width + x) * 4];
  expect([red(58), red(59), red(60), red(61)]).toEqual([224, 116, 116, 224]);
  const { pick } = await renderVoxelEvidence(source, {
    pick: { stage: "source", frame: image.frames[0]!, pixel: [59, 50] },
  });
  expect(pick).toMatchObject({ swatch: "shell", owner: { part: "a" } });
  for (const pass of ["shaded", "albedo", "depth", "part", "silhouette"] as const) {
    const { differences } = await renderVoxelEvidence(source, {
      ...front,
      base: plain,
      views: ["front", "iso"],
      pass,
    });
    expect(differences.map((diff) => diff.recolored > 0)).toEqual(
      pass === "shaded" || pass === "albedo" ? [true, true] : [false, false],
    );
  }
});

test("a replayed front pixel returns the operation that owns the solid and the one that wrote the ink", async () => {
  const source = head();
  const { frames, png } = await renderVoxelEvidence(source, { ...front, images: "sheet" });
  const data = await sharp(png!).raw().toBuffer();
  expect([...data.subarray((55 * 120 + 85) * 4, (55 * 120 + 85) * 4 + 4)]).toEqual([
    24, 34, 52, 255,
  ]);
  const frame = JSON.parse(JSON.stringify(frames[0]));
  const { pick } = await renderVoxelEvidence(source, {
    pick: { frame, pixel: [85, 55], stage: "source" },
  });
  expect(pick).toMatchObject({
    cell: [8, 4, 5],
    normal: [0, 0, 1],
    owner: { part: "head", id: "solid" },
    writer: { part: "eye.left", id: "pupil" },
    swatch: "ink",
    approximate: false,
  });
  frame.center[0] += 0.1;
  await expect(
    renderVoxelEvidence(source, { pick: { frame, pixel: [85, 55], stage: "source" } }),
  ).rejects.toThrow(/frame/);
});

test("paint-only edits have a signed overlay, unchanged silhouette and separate delivery comparison", async () => {
  const source = head(5),
    base = head();
  const { png, differences } = await renderVoxelEvidence(source, {
    ...front,
    base,
    images: "diff",
  });
  expect(differences[0]).toMatchObject({ missing: 0, excess: 0, iou: 1, recolored: 400 });
  const bytes = await sharp(png!).raw().toBuffer();
  expect([...bytes.subarray((55 * 120 + 85) * 4, (55 * 120 + 85) * 4 + 4)]).toEqual([
    255, 200, 87, 255,
  ]);
  const delivered = await renderVoxelEvidence(source, {
    ...front,
    base,
    delivery: source,
    stage: "delivery",
    images: "none",
  });
  expect(delivered.png).toBeUndefined();
  expect(delivered.differences[0]?.recolored).toBe(0);
});

test("all six directions return the first visible face and the oblique view holds the same grid center", async () => {
  const source = head();
  for (const [view, normal] of [
    ["front", [0, 0, 1]],
    ["side", [1, 0, 0]],
    ["top", [0, 1, 0]],
    ["back", [0, 0, -1]],
    ["left", [-1, 0, 0]],
    ["bottom", [0, -1, 0]],
    ["iso", [0, 0, 1]],
  ] as const) {
    const { frames } = await renderVoxelEvidence(source, {
      views: [view],
      images: "none",
      width: 11,
    });
    const frame = frames[0]!;
    expect(frame.center).toEqual([0, 0.25, 0]);
    const { pick } = await renderVoxelEvidence(source, {
      images: "none",
      pick: { frame, stage: "source", pixel: [5, 5] },
    });
    expect(pick).toMatchObject({ normal, background: false });
  }
});

test("reference alpha uses 128 as the threshold and reports aligned, clipped and unobserved regions", async () => {
  const png = await sharp(Uint8Array.from([0, 0, 0, 128, 0, 0, 0, 255, 0, 0, 0, 127]), {
    raw: { width: 3, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
  const reference = { png, view: "front", scale: 2, offset: [-2, 0] } as const;
  const { reference: report, png: overlay } = await renderVoxelEvidence(head(), {
    ...front,
    width: 6,
    height: 5,
    reference,
    images: "diff",
  });
  expect(report).toMatchObject({
    view: "front",
    foreground: 2,
    clipped: 1,
    missing: 0,
    excess: 26,
    iou: 4 / 30,
    excessBounds: { min: [0, 0], max: [6, 5] },
    unobserved: ["side", "top", "back", "left", "bottom"],
  });
  const pixels = await sharp(overlay!).raw().toBuffer();
  expect([...pixels.subarray(0, 4)]).toEqual([80, 88, 101, 255]);
  expect([...pixels.subarray(8, 12)]).toEqual([36, 213, 150, 255]);
});

test("the same common camera records grid and pivot changes in meters", async () => {
  const source = head(),
    base = evaluateVoxel(readVoxel({ ...source.doc, pivot: [0, 0, 3] }));
  const result = await renderVoxelEvidence(source, { ...front, base, width: 180, images: "none" });
  expect(result.frames[0]!.center[0]).toBeCloseTo(0.15);
  expect(result.differences[0]).toMatchObject({ missing: 6000, excess: 6000, iou: 1 / 3 });
  await expect(
    renderVoxelEvidence(source, { views: ["front", "side"], width: 1024 }),
  ).rejects.toThrow(/pixels/);
});

test("a fitted corner reports the inferred surface and the writer of its original face sample", async () => {
  const { doc } = head();
  const source = evaluateVoxel(
    readVoxel({
      ...doc,
      delivery: { mode: "fit", maxTriangles: 12 },
      parts: {
        head: {
          ops: [
            ...doc.parts.head!.ops,
            { id: "dent", action: "cut", shape: { kind: "point", at: [0, 0, 0] } },
          ],
        },
        "eye.left": {
          ops: [
            {
              id: "fleck",
              action: "paint",
              target: "head",
              color: "ink",
              shape: { kind: "point", at: [1, 0, 0] },
            },
          ],
        },
      },
    }),
  );
  const { grid: delivery, sample } = await compileVoxel(source.doc);
  const options = {
    ...front,
    width: 60,
    views: ["left"],
    stage: "delivery",
    delivery,
    sample,
  } as const;
  const { frames, png } = await renderVoxelEvidence(source, { ...options, images: "sheet" });
  const { pick } = await renderVoxelEvidence(source, {
    ...options,
    pick: { frame: frames[0]!, pixel: [5, 95], stage: "delivery" },
  });
  expect(pick).toMatchObject({
    cell: [0, 0, 0],
    approximate: true,
    color: "#182234",
    writer: { part: "eye.left", id: "fleck" },
    source: { cell: [1, 0, 0], color: "#182234" },
  });
  const data = await sharp(png!).raw().toBuffer();
  expect(data.readUIntBE((95 * 60 + 5) * 4, 3)).toBe(0x182234);
});

test("an oblique pick attributes fitted paint to the face normal even when the source ray hits a different cell", async () => {
  const source = evaluateVoxel(
    readVoxel({
      version: 1,
      size: [8, 8, 8],
      pivot: [4, 0, 4],
      cellSize: 1,
      palette: { red: "#FF0000", blue: "#0000FF", green: "#00FF00" },
      order: ["body", "ink"],
      parts: {
        body: {
          ops: [
            {
              id: "block",
              action: "add",
              color: "red",
              shape: { kind: "box", min: [0, 0, 0], max: [8, 8, 8] },
            },
            { id: "dent", action: "cut", shape: { kind: "point", at: [7, 7, 7] } },
          ],
        },
        ink: {
          ops: [
            {
              id: "blue",
              action: "paint",
              target: "body",
              color: "blue",
              shape: { kind: "point", at: [7, 6, 7] },
            },
            {
              id: "green",
              action: "paint",
              target: "body",
              color: "green",
              shape: { kind: "point", at: [7, 7, 6] },
            },
          ],
        },
      },
      delivery: { mode: "fit", maxTriangles: 12 },
    }),
  );
  const { grid: delivery, sample } = await compileVoxel(source.doc);
  const options = { width: 64, views: ["iso"], stage: "delivery", delivery, sample } as const;
  const { frames, png } = await renderVoxelEvidence(source, { ...options, images: "sheet" });
  const data = await sharp(png!).raw().toBuffer();
  expect(data.readUIntBE((29 * 64 + 30) * 4, 3)).toBe(0x0000ff);
  const { pick } = await renderVoxelEvidence(source, {
    ...options,
    pick: { frame: frames[0]!, pixel: [30, 29], stage: "delivery" },
  });
  expect(pick).toMatchObject({
    cell: [7, 7, 7],
    normal: [0, 1, 0],
    approximate: true,
    swatch: "blue",
    owner: { part: "body", id: "block" },
    writer: { part: "ink", id: "blue" },
    source: { cell: [6, 7, 7], swatch: "red", writer: { part: "body", id: "block" } },
  });
});

test("the part legend identifies geometry independently of ink, with explicit depth misses", async () => {
  const source = head();
  const options = { views: ["front"], images: "sheet", width: 12, height: 12, padding: 0 } as const;
  const { legend, png } = await renderVoxelEvidence(source, { ...options, pass: "part" });
  const part = await sharp(png!).raw().toBuffer();
  const paintedPixel = 6 * 12 + 8;
  expect(part.readUIntBE(4 * paintedPixel, 3)).toBe(Number.parseInt(legend!.head!.slice(1), 16));
  const depth = await renderVoxelEvidence(source, { ...options, pass: "depth" });
  expect(depth.frames[0]!.depth.range[1]).toBeCloseTo(0.3);
  const data = await sharp(depth.png!).raw().toBuffer();
  expect(data[0]).toBe(depth.frames[0]!.depth.miss);
  expect(data[4 * paintedPixel]).toBe(1);
  const { pick } = await renderVoxelEvidence(source, {
    pick: { frame: depth.frames[0]!, pixel: [0, 0], stage: "source" },
  });
  expect(pick).toMatchObject({ background: true });
});
