import { isDeepStrictEqual } from "node:util";
import {
  pickVoxel,
  voxelBounds,
  voxelIndex,
  voxelColor,
  voxelCrease,
  voxelCreases,
  type VoxelGrid,
  type VoxelBox,
} from "@takten/voxel";
import type { FaceSample } from "@takten/voxel/mesh";
import { fitFrame, tileSize, modelViews } from "./frame";
import { putPixel, sheet } from "./image";
import { compareMask, difference, diffLegend } from "./difference";
import type { EvidencePass, ModelFrame, ModelView, Vector, VoxelEvidenceOptions } from "./index";

const vector = (f: (i: 0 | 1 | 2) => number): Vector => [f(0), f(1), f(2)];

function bounds(grids: VoxelGrid[]) {
  const min = vector((i) => Math.min(...grids.map(({ doc }) => -doc.pivot[i] * doc.cellSize)));
  const max = vector((i) =>
    Math.max(...grids.map(({ doc }) => (doc.size[i] - doc.pivot[i]) * doc.cellSize)),
  );
  return { min, max };
}

// Rays start one cell in front of the common near plane, including on grid-aligned faces.
function camera(
  grid: VoxelGrid,
  frame: ModelFrame,
  sample?: FaceSample,
  clip?: VoxelBox,
  contacts?: Uint8Array,
) {
  const { pivot, cellSize } = grid.doc;
  const { width, height, center, right, up, towardCamera, depth, pixelsPerMeter } = frame;
  const direction = vector((i) => -towardCamera[i]);
  const origin = vector(
    (i) =>
      pivot[i] + center[i] / cellSize + towardCamera[i] * (1 + depth.range[1] / (2 * cellSize)),
  );
  const scale = 1 / (pixelsPerMeter * cellSize);
  function trace(point: Vector) {
    const hit = pickVoxel(grid, point, direction, clip);
    if (hit && sample) {
      const axis = hit.normal.findIndex((n) => n !== 0);
      const code = sample(voxelIndex(grid.doc.size, hit.cell), axis, hit.normal[axis]!);
      hit.swatch = grid.swatches[code - 1]!;
      hit.color = voxelColor(grid.doc.palette[hit.swatch]!);
    }
    return hit;
  }
  // Orthographic columns share the cell, normal and distance. A contact line covers only some pixels.
  const cache = new Map<number, Hit | undefined>();
  const size = grid.doc.size;
  function surface(point: Vector) {
    if (frame.view === "iso") return trace(point);
    let key = 0;
    for (let i = 0; i < 3; i++) {
      if (direction[i]) continue;
      const n = Math.floor(point[i]!);
      if (n < 0 || n >= size[i]!) return;
      key = key * size[i]! + n;
    }
    if (!cache.has(key)) cache.set(key, trace(point));
    return cache.get(key);
  }
  return (x: number, y: number): Hit | undefined => {
    const dx = (x + 0.5 - width / 2) * scale,
      dy = (height / 2 - y - 0.5) * scale;
    const point = vector((i) => origin[i] + right[i] * dx + up[i] * dy);
    const hit = surface(point);
    if (!hit || !contacts) return hit;
    const edges = contacts[voxelIndex(size, hit.cell)]!;
    if (!edges) return hit;
    const inset = 1 / voxelCrease.resolution;
    for (let axis = 0; axis < 3; axis++) {
      if (hit.normal[axis]) continue;
      const uv = point[axis]! + hit.t * direction[axis]! - hit.cell[axis]!;
      const contact = edges >> (axis * 2);
      if ((contact & 1 && uv > 1 - inset) || (contact & 2 && uv < inset))
        return { ...hit, crease: true };
    }
    return hit;
  };
}

type Hit = NonNullable<ReturnType<typeof pickVoxel>> & { crease?: true };
function paint(
  hit: Hit,
  pass: EvidencePass,
  grid: VoxelGrid,
  frame: ModelFrame,
  parts: Map<string, number>,
) {
  switch (pass) {
    case "silhouette":
      return 0xffffff;
    case "part":
      return parts.get(hit.owner.part)!;
    case "depth": {
      const distance = (hit.t - 1) * grid.doc.cellSize;
      const level = 1 + Math.round(254 * Math.min(1, Math.max(0, distance / frame.depth.range[1])));
      return level * 0x010101;
    }
    case "albedo":
    case "shaded": {
      const rgb = Number.parseInt(hit.color.slice(1), 16);
      const light =
        pass === "albedo"
          ? 1
          : 0.75 - 0.12 * hit.normal[0] + 0.22 * hit.normal[1] + 0.08 * hit.normal[2];
      const shade = hit.crease ? voxelCrease.shade : 1;
      const channel = (v: number) => Math.round(Math.floor((v & 255) * shade) * light);
      return (channel(rgb >>> 16) << 16) | (channel(rgb >>> 8) << 8) | channel(rgb);
    }
  }
}

function renderer(
  grid: VoxelGrid,
  pass: EvidencePass,
  parts: Map<string, number>,
  sample?: FaceSample,
) {
  let clip: VoxelBox | null | undefined;
  const contacts = pass === "albedo" || pass === "shaded" ? voxelCreases(grid) : undefined;
  return (frame: ModelFrame) => {
    if (clip === undefined) clip = voxelBounds(grid.doc.size, grid.cells) ?? null;
    const { width, height } = frame;
    const pixels = new Uint8Array(width * height * 4);
    if (!clip) return pixels;
    const ray = camera(grid, frame, sample, clip, contacts);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const hit = ray(x, y);
        if (hit) putPixel(pixels, y * width + x, paint(hit, pass, grid, frame, parts));
      }
    return pixels;
  };
}

function replayPick(
  source: VoxelGrid,
  options: VoxelEvidenceOptions,
  union: ReturnType<typeof bounds>,
) {
  const { stage, frame, pixel } = options.pick!;
  const expected = fitFrame(frame.view, tileSize(frame, 1), union.min, union.max);
  if (!isDeepStrictEqual(expected, frame))
    throw new Error("pick.frame: stale camera, request a new frame");
  if (
    pixel.length !== 2 ||
    !pixel.every(Number.isInteger) ||
    pixel[0] < 0 ||
    pixel[1] < 0 ||
    pixel[0] >= frame.width ||
    pixel[1] >= frame.height
  )
    throw new Error("pick.pixel: expected two integer coordinates inside the frame");
  const grid = stage === "source" ? source : options[stage];
  if (!grid) throw new Error(`pick.stage: ${stage} unavailable`);
  const hit = camera(
    grid,
    frame,
    stage === "delivery" ? options.sample : undefined,
    voxelBounds(grid.doc.size, grid.cells),
  )(...pixel);
  if (!hit) return { stage, pixel, background: true };
  if (stage === "delivery" && options.sample) {
    const axis = hit.normal.findIndex((n) => n !== 0);
    const index = options.sample.sourceIndex(
      voxelIndex(grid.doc.size, hit.cell),
      axis,
      hit.normal[axis]!,
    );
    if (index !== undefined) hit.writer = source.operations[source.writers[index]! - 1]!;
  }
  const originalHit =
    stage === "delivery"
      ? camera(source, frame, undefined, voxelBounds(source.doc.size, source.cells))(...pixel)
      : hit;
  const approximate = !isDeepStrictEqual(originalHit, hit);
  return {
    stage,
    pixel,
    background: false,
    ...hit,
    approximate,
    ...(approximate && { source: originalHit ?? null }),
  };
}

const defaultViews: ModelView[] = ["front", "side", "top", "iso"];

export async function renderVoxelEvidence(source: VoxelGrid, options: VoxelEvidenceOptions = {}) {
  const { base, delivery, images = "none", pass = "albedo", reference } = options;
  const stage =
    options.stage ?? (images === "diff" && delivery && !base && !reference ? "delivery" : "source");
  const views = options.views ?? (reference ? [reference.view] : defaultViews);
  if (
    views.length < 1 ||
    views.length > 4 ||
    new Set(views).size !== views.length ||
    views.some((view) => !modelViews.includes(view))
  )
    throw new Error("views: expected 1–4 distinct model views");
  if (reference && !views.includes(reference.view))
    throw new Error("reference.view: include this camera in views");
  const grids = { base, source, delivery };
  const target = grids[stage];
  if (!target) throw new Error(`stage: ${stage} unavailable`);
  const union = bounds([source, ...(base ? [base] : []), ...(delivery ? [delivery] : [])]);
  const size = tileSize(options, views.length);
  const frames = views.map((view) => fitFrame(view, size, union.min, union.max));
  const pick = options.pick ? replayPick(source, options, union) : undefined;
  const parts = new Map<string, number>();
  if (pass === "part")
    for (const grid of [source, base, delivery])
      for (const id of grid?.doc.order ?? []) {
        if (!parts.has(id)) parts.set(id, ((parts.size + 1) * 0x9e3779) & 0xffffff);
      }
  const previous = stage === "delivery" ? source : stage === "source" ? base : undefined;
  const tiles: Uint8Array[] = [];
  const differences = [];
  let mask: Awaited<ReturnType<typeof compareMask>>["stats"] | undefined;
  const required =
    images === "none" && !previous
      ? frames.filter((frame) => frame.view === reference?.view)
      : frames;
  const render = renderer(target, pass, parts, stage === "delivery" ? options.sample : undefined);
  const prior = previous && renderer(previous, pass, parts);
  for (const frame of required) {
    const pixels = render(frame);
    let tile = pixels;
    if (prior || (images === "diff" && reference?.view !== frame.view)) {
      const before = prior ? prior(frame) : new Uint8Array(pixels.length);
      const result = difference(frame, before, pixels);
      differences.push(result.stats);
      if (images === "diff") tile = result.pixels;
    }
    if (reference?.view === frame.view) {
      const result = await compareMask(frame, pixels, reference);
      mask = result.stats;
      if (images === "diff") tile = result.pixels;
    }
    if (images !== "none") tiles.push(tile);
  }
  const columns = views.length === 4 ? 2 : views.length;
  const png = tiles.length ? await sheet(tiles, size.width, size.height, columns) : undefined;
  return {
    stage,
    frames,
    columns,
    pass,
    pick,
    reference: mask,
    differences,
    png,
    ...(images === "diff" && { diffLegend }),
    ...(parts.size && {
      legend: Object.fromEntries(
        [...parts].map(([part, color]) => [part, "#" + color.toString(16).padStart(6, "0")]),
      ),
    }),
  };
}
