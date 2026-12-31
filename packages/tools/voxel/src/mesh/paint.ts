import type { VoxelGrid } from "../index";
import { voxelCrease, voxelCreases } from "../creases";
import { voxelMaterial } from "../palette";
import type { VoxelMeshOptions } from "./index";
import { VoxelLimitError, type Rectangle } from "./surface";

// Character units represent palette and edge bits exactly. Avoid passing an
// entire 256 x 256 chart as arguments to a single function call.
function chartKey(columns: number, pixels: Uint8Array | Uint16Array) {
  let key = columns + ":";
  for (let i = 0; i < pixels.length; i += 4096)
    key += String.fromCharCode(...pixels.subarray(i, i + 4096));
  return key;
}

export function paint(grid: VoxelGrid, rects: Rectangle[], options: VoxelMeshOptions) {
  const { size, palette } = grid.doc;
  const stride = [1, size[0], size[0] * size[1]];
  const materials = grid.swatches.map((id) => voxelMaterial(palette[id]!));
  const colors = materials.map(({ color }) => Number.parseInt(color.slice(1), 16));
  // Equal base colors can have different finishes, including beneath a crease.
  const keys = materials.map((value) => JSON.stringify(value));
  const roles = [0, ...keys.map((value) => keys.indexOf(value))];
  const detailed = materials.some(
    ({ roughness, metalness, emissive, emissiveIntensity }) =>
      roughness !== 1 || metalness !== 0 || (emissive !== "#000000" && emissiveIntensity > 0),
  );
  const creases = voxelCreases(grid);
  const charts: {
    id: string;
    width: number;
    height: number;
    data: Uint8Array;
    finishes?: Uint8Array;
  }[] = [];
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
    let pixels = creases ? new Uint16Array(width * height) : new Uint8Array(width * height);
    let edges = 0;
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
        // Store left, right, top, bottom in the high bits in this patch's UV frame.
        let edge = 0;
        const contact = creases?.[i];
        if (contact) {
          const u = (contact >> (2 * a)) & 3;
          const v = (contact >> (2 * b)) & 3;
          edge = (sign < 0 ? u : ((u & 1) << 1) | (u >> 1)) | (v << 2);
          edges |= edge;
        }
        pixels[y * width + x] = roles[swatch]! | (edge << 8);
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
    let columns = width;
    let rows = height;
    if (!edges && pixels.every((value) => value === pixels[0])) {
      columns = rows = 1;
      pixels = pixels.subarray(0, 1);
    } else if (edges && !(edges & 12) && pixels.every((value, i) => value === pixels[i % width])) {
      rows = 1;
      pixels = pixels.subarray(0, width);
    } else if (
      edges &&
      !(edges & 3) &&
      pixels.every((value, i) => value === pixels[i - (i % width)])
    ) {
      columns = 1;
      pixels = pixels.filter((_, i) => i % width === 0);
    }
    const key = chartKey(columns, pixels);
    const found = byPattern.get(key);
    if (found !== undefined) {
      r.chart = found;
      continue;
    }
    if (charts.length === 2048) throw new VoxelLimitError("unique texture charts", 2049, 2048);
    const sx = edges & 3 ? voxelCrease.resolution : 1;
    const sy = edges & 12 ? voxelCrease.resolution : 1;
    const w = columns * sx,
      h = rows * sy;
    pageArea += (w + 2) * (h + 2);
    if (pageArea > 2048 * 2048)
      throw new VoxelLimitError("texture area with gutters", pageArea, 2048 * 2048);
    const data = new Uint8Array(w * h * 4);
    const finishes = detailed ? new Uint8Array(w * h) : undefined;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        const pixel = pixels[y * columns + x]!;
        const color = colors[pixel & 255]!;
        const edge = pixel >> 8;
        for (let v = 0; v < sy; v++) {
          let j = ((y * sy + v) * w + x * sx) * 4;
          const rowEdge = (edge & 4 && v === 0) || (edge & 8 && v === sy - 1);
          for (let u = 0; u < sx; u++) {
            if (finishes) finishes[j / 4] = pixel & 255;
            const dark = rowEdge || (edge & 1 && u === 0) || (edge & 2 && u === sx - 1);
            const shade = dark ? voxelCrease.shade : 1;
            data[j++] = (color >>> 16) * shade;
            data[j++] = ((color >>> 8) & 255) * shade;
            data[j++] = (color & 255) * shade;
            data[j++] = 255;
          }
        }
      }
    }
    r.chart = charts.length;
    byPattern.set(key, r.chart);
    charts.push({
      id: String(face).padStart(5, "0"),
      width: w,
      height: h,
      data,
      ...(finishes && { finishes }),
    });
  }
  return {
    charts,
    materials,
    inferredFaces,
    changedSurfaceColors,
    owners: [...owners.values()].sort((a, b) => b.faces - a.faces || b.rectangles - a.rectangles),
  };
}
