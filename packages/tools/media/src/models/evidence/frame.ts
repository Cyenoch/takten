import type { FrameOptions, ModelView, ModelFrame, Vector } from "./index";
export const maxPixels = 1_048_576;

export const modelViews = ["front", "side", "top", "back", "left", "bottom", "iso"] as const;

const diagonal = 1 / Math.sqrt(3),
  u = 1 / Math.sqrt(2),
  v = 1 / Math.sqrt(6);
export const bases: Record<ModelView, readonly [Vector, Vector, Vector]> = {
  front: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  side: [
    [0, 0, -1],
    [0, 1, 0],
    [1, 0, 0],
  ],
  top: [
    [1, 0, 0],
    [0, 0, -1],
    [0, 1, 0],
  ],
  back: [
    [-1, 0, 0],
    [0, 1, 0],
    [0, 0, -1],
  ],
  left: [
    [0, 0, 1],
    [0, 1, 0],
    [-1, 0, 0],
  ],
  bottom: [
    [1, 0, 0],
    [0, 0, 1],
    [0, -1, 0],
  ],
  iso: [
    [u, 0, -u],
    [-v, 2 * v, -v],
    [diagonal, diagonal, diagonal],
  ],
};

export function tileSize(options: FrameOptions, count: number) {
  const { width = 192, height = width, padding = 0.05 } = options;
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 1024))
    throw new Error("width/height: expected 1–1024 pixels per side");
  if (!Number.isFinite(padding) || padding < 0 || padding >= 0.5)
    throw new Error("padding: expected a fraction in [0,0.5)");
  if (count * width * height > maxPixels)
    throw new Error("images: output exceeds 1,048,576 pixels");
  return { width, height, padding };
}

export function fitFrame(
  view: ModelView,
  size: Required<FrameOptions>,
  min: Vector,
  max: Vector,
): ModelFrame {
  if (!modelViews.includes(view))
    throw new Error(`camera: expected one of ${modelViews.join(", ")}`);
  const [right, up, towardCamera] = bases[view];
  const center: Vector = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const extent = (axis: Vector) =>
    Math.abs(axis[0]) * (max[0] - min[0]) +
    Math.abs(axis[1]) * (max[1] - min[1]) +
    Math.abs(axis[2]) * (max[2] - min[2]);
  const { width, height, padding } = size;
  const pixelsPerMeter = (1 - 2 * padding) * Math.min(width / extent(right), height / extent(up));
  if (!(pixelsPerMeter > 0 && Number.isFinite(pixelsPerMeter)))
    throw new Error("frame: empty or non-finite projected bounds");
  const depth = extent(towardCamera);
  return {
    view,
    ...size,
    center,
    right: [...right],
    up: [...up],
    towardCamera: [...towardCamera],
    pixelsPerMeter,
    crop: { min: [0, 0], max: [width, height] },
    depth: { units: "m", range: [0, depth], miss: 0 },
  };
}
