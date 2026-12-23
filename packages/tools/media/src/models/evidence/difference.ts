import type { ModelFrame, VoxelEvidenceOptions } from "./index";
import { putPixel, readPng } from "./image";
import { modelViews } from "./frame";

type Region = { min: [number, number]; max: [number, number] };
function expand(box: Region | undefined, x: number, y: number): Region {
  if (!box) return { min: [x, y], max: [x + 1, y + 1] };
  box.min[0] = Math.min(box.min[0], x);
  box.min[1] = Math.min(box.min[1], y);
  box.max[0] = Math.max(box.max[0], x + 1);
  box.max[1] = Math.max(box.max[1], y + 1);
  return box;
}

export const diffLegend = {
  missing: "#FF405A",
  excess: "#24D596",
  recolored: "#FFC857",
  unchanged: "#505865",
};

export function difference(frame: ModelFrame, before: Uint8Array, after: Uint8Array, mask = false) {
  const pixels = new Uint8Array(after.length);
  let missing = 0,
    excess = 0,
    recolored = 0,
    shared = 0;
  let missingBounds: Region | undefined, excessBounds: Region | undefined;
  for (let i = 0; i < after.length; i += 4) {
    const old = before[i + 3]!,
      current = after[i + 3]!;
    if (!old && !current) continue;
    const p = i / 4;
    if (!current) {
      ++missing;
      missingBounds = expand(missingBounds, p % frame.width, Math.floor(p / frame.width));
      putPixel(pixels, p, 0xff405a);
    } else if (!old) {
      ++excess;
      excessBounds = expand(excessBounds, p % frame.width, Math.floor(p / frame.width));
      putPixel(pixels, p, 0x24d596);
    } else {
      ++shared;
      const changed =
        !mask &&
        (before[i] !== after[i] ||
          before[i + 1] !== after[i + 1] ||
          before[i + 2] !== after[i + 2]);
      if (changed) ++recolored;
      putPixel(pixels, p, changed ? 0xffc857 : 0x505865);
    }
  }
  const union = shared + missing + excess;
  return {
    pixels,
    stats: {
      view: frame.view,
      iou: union ? shared / union : 1,
      missing,
      missingBounds,
      excess,
      excessBounds,
      recolored,
    },
  };
}

export async function compareMask(
  frame: ModelFrame,
  after: Uint8Array,
  reference: NonNullable<VoxelEvidenceOptions["reference"]>,
) {
  const { view, scale, offset } = reference;
  if (view === "iso") throw new Error("reference.view: expected an axis view");
  if (
    !Number.isFinite(scale) ||
    scale <= 0 ||
    !Number.isFinite(scale * 4194304) ||
    offset.length !== 2 ||
    !offset.every(Number.isSafeInteger)
  )
    throw new Error("reference: expected a positive scale and two integer pixel offsets");
  const { data, width, height } = await readPng(reference.png, "reference");
  let foreground = 0,
    clipped = 0;
  for (let i = 0; i < width * height; i++)
    if (data[i * 4 + 3]! >= 128) {
      ++foreground;
      const x = ((i % width) + 0.5) * scale + offset[0],
        y = (Math.floor(i / width) + 0.5) * scale + offset[1];
      if (x < 0 || y < 0 || x >= frame.width || y >= frame.height) ++clipped;
    }
  if (!foreground) throw new Error("reference: empty PNG mask at alpha threshold 128");
  const aligned = new Uint8Array(after.length);
  for (let y = 0; y < frame.height; y++) {
    const row = Math.floor((y + 0.5 - offset[1]) / scale);
    if (row < 0 || row >= height) continue;
    for (let x = 0; x < frame.width; x++) {
      const column = Math.floor((x + 0.5 - offset[0]) / scale);
      if (column >= 0 && column < width && data[4 * (row * width + column) + 3]! >= 128)
        aligned[4 * (y * frame.width + x) + 3] = 255;
    }
  }
  const { pixels, stats } = difference(frame, aligned, after, true);
  return {
    pixels,
    stats: {
      ...stats,
      scale,
      offset,
      width,
      height,
      foreground,
      clipped,
      unobserved: modelViews.filter((name) => name !== view && name !== "iso"),
    },
  };
}
