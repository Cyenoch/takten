import type { VoxelGrid } from "../index";
import type { VoxelMeshOptions } from "./index";
import { VoxelLimitError, type Rectangle } from "./surface";

export function paint(grid: VoxelGrid, rects: Rectangle[], options: VoxelMeshOptions) {
  const { size, palette } = grid.doc;
  const stride = [1, size[0], size[0] * size[1]];
  const colors = grid.swatches.map((id) => Number.parseInt(palette[id]!.slice(1, 7), 16));
  // Canonical role indices make the key an exact byte comparison even for duplicate palette colors.
  const roles = [0, ...colors.map((color) => colors.indexOf(color))];
  const charts: { id: string; width: number; height: number; data: Uint8Array }[] = [];
  const byPattern = new Map<string, number>();
  const owners = new Map<string, { part: string; faces: number; rectangles: number }>();
  let pageArea = 0;
  let inferredFaces = 0;
  let changedSurfaceColors = 0;
  for (const [face, r] of rects.entries()) {
    const { axis, sign, plane, u, v, width, height } = r;
    const a = (axis + 1) % 3,
      b = (axis + 2) % 3;
    const start =
      (plane - Number(sign > 0)) * stride[axis]! +
      (u + (sign > 0 ? 0 : width - 1)) * stride[a]! +
      (v + height - 1) * stride[b]!;
    const pixels = new Uint8Array(width * height);
    const touched = new Set<string>();
    for (let y = 0; y < height; y++) {
      let i = start - y * stride[b]!;
      for (let x = 0; x < width; x++, i += sign * stride[a]!) {
        const swatch = options.sample ? options.sample(i, axis, sign) : grid.cells[i]!;
        if (options.source) {
          const source = options.source;
          const other = i + sign * stride[axis]!;
          const across = plane > 0 && plane < size[axis]! && source.cells[other];
          const group = across
            ? (options.partitions?.get(source.operations[source.owners[other]! - 1]!.part) ?? 0)
            : undefined;
          if (!source.cells[i] || group === r.partition) inferredFaces++;
          else if (roles[source.cells[i]!] !== roles[swatch]) changedSurfaceColors++;
        }
        pixels[y * width + x] = roles[swatch]!;
        const part = grid.operations[grid.owners[i]! - 1]!.part;
        let owner = owners.get(part);
        if (!owner) {
          owner = { part, faces: 0, rectangles: 0 };
          owners.set(part, owner);
        }
        owner.faces++;
        if (!touched.has(part)) {
          touched.add(part);
          owner.rectangles++;
        }
      }
    }
    const uniform = pixels.every((value) => value === pixels[0]);
    const w = uniform ? 1 : width,
      h = uniform ? 1 : height;
    const key = w + ":" + String.fromCharCode(...pixels.subarray(0, w * h));
    const found = byPattern.get(key);
    if (found !== undefined) {
      r.chart = found;
      continue;
    }
    if (charts.length === 2048) throw new VoxelLimitError("unique texture charts", 2049, 2048);
    pageArea += (w + 2) * (h + 2);
    if (pageArea > 2048 * 2048)
      throw new VoxelLimitError("texture area with gutters", pageArea, 2048 * 2048);
    const data = new Uint8Array(w * h * 4);
    for (let j = 0; j < w * h; j++) {
      const color = colors[pixels[j]!]!;
      data[j * 4] = color >>> 16;
      data[j * 4 + 1] = color >>> 8;
      data[j * 4 + 2] = color;
      data[j * 4 + 3] = 255;
    }
    r.chart = charts.length;
    byPattern.set(key, r.chart);
    charts.push({ id: String(face).padStart(5, "0"), width: w, height: h, data });
  }
  return {
    charts,
    inferredFaces,
    changedSurfaceColors,
    owners: [...owners.values()].sort((a, b) => b.faces - a.faces || b.rectangles - a.rectangles),
  };
}
