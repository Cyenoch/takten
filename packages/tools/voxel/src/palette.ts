import { own, sortedKeys } from "@takten/scene";
import { mixColor } from "@takten/tween";
import { readVoxelPalette } from "./document";
import { invalid } from "./geometry";
import type { VoxelChange, VoxelDocument, VoxelGrid, VoxelPalette, VoxelSwatch } from "./schema";

export function voxelColor(swatch: VoxelSwatch) {
  return typeof swatch === "string" ? swatch : swatch.color;
}

export function voxelMaterial(swatch: VoxelSwatch) {
  const {
    color,
    roughness = 1,
    metalness = 0,
    emissive = "#000000",
    emissiveIntensity = 1,
  } = typeof swatch === "string" ? { color: swatch } : swatch;
  return { color, roughness, metalness, emissive, emissiveIntensity };
}

export function voxelColors(doc: VoxelPalette): string[] {
  const groups = doc.paletteGroups?.flatMap((g) => g.swatches) ?? [];
  const used = new Set(groups);
  return [...groups, ...sortedKeys(doc.palette).filter((k) => !used.has(k))];
}
export function voxelUsage(grid: VoxelGrid) {
  const rows = new Map(
    voxelColors(grid.doc).map((id) => {
      const swatch = grid.doc.palette[id]!;
      return [
        id,
        {
          id,
          ...(typeof swatch === "string" ? { color: swatch } : swatch),
          cells: 0,
          parts: new Set<string>(),
          operations: 0,
          hidden: 0,
        },
      ];
    }),
  );
  const active = new Uint8Array(grid.operations.length);
  for (let i = 0; i < grid.cells.length; i++)
    if (grid.cells[i]) {
      rows.get(grid.swatches[grid.cells[i]! - 1]!)!.cells++;
      active[grid.writers[i]! - 1] = 1;
    }
  let index = 0;
  for (const part of grid.doc.order)
    for (const op of grid.doc.parts[part]!.ops) {
      const visible = active[index++];
      if (!op.color) continue;
      const row = rows.get(op.color)!;
      row.operations++;
      row.parts.add(part);
      if (!visible) row.hidden++;
    }
  return Array.from(rows.values(), (row) => ({ ...row, parts: [...row.parts] }));
}
export function reduceVoxelColors(histogram: ReadonlyMap<number, number>, limit: number) {
  if (
    !Number.isInteger(limit) ||
    limit < 2 ||
    limit > 255 ||
    !histogram.size ||
    histogram.size > 256
  )
    invalid("palette", "/colors", "expected 1..256 samples and a limit of 2..255");
  const clusters = Array.from(histogram.entries())
    .sort(([a], [b]) => a - b)
    .map(([code, n]) => {
      if (
        !Number.isInteger(code) ||
        code < 0 ||
        code > 0xffffff ||
        !Number.isSafeInteger(n) ||
        n < 1
      )
        invalid("palette", "/colors", `invalid RGB histogram row ${code} × ${n}`);
      return {
        codes: [code],
        n,
        r: (code >> 16) * n,
        g: ((code >> 8) & 255) * n,
        b: (code & 255) * n,
      };
    });
  // Ordered by smallest source code. Keeping the earlier cluster resolves equal-cost ties.
  while (clusters.length > limit) {
    let cost = Infinity,
      left = 0,
      right = 1;
    for (let i = 0; i < clusters.length; i++)
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i]!,
          b = clusters[j]!;
        const r = a.r / a.n - b.r / b.n,
          g = a.g / a.n - b.g / b.n,
          blue = a.b / a.n - b.b / b.n;
        const error = ((a.n * b.n) / (a.n + b.n)) * (r * r + g * g + blue * blue);
        if (error < cost) {
          cost = error;
          left = i;
          right = j;
        }
      }
    const a = clusters[left]!,
      b = clusters.splice(right, 1)[0]!;
    a.n += b.n;
    a.r += b.r;
    a.g += b.g;
    a.b += b.b;
    a.codes.push(...b.codes);
  }
  const mapping = new Map<number, number>(),
    counts = new Map<number, number>();
  for (const { n, r, g, b, codes } of clusters) {
    const code = (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n);
    counts.set(code, n + (counts.get(code) ?? 0));
    for (const source of codes) mapping.set(source, code);
  }
  return { colors: Array.from(counts.entries()).sort(([a, n], [b, m]) => m - n || a - b), mapping };
}

function rewrite(doc: VoxelDocument, mapping: Readonly<Record<string, string>>) {
  return Object.fromEntries(
    doc.order.map((id) => {
      const part = doc.parts[id]!;
      const ops = part.ops.map((op) =>
        op.color && own(mapping, op.color) ? { ...op, color: mapping[op.color]! } : op,
      );
      return [id, { ...part, ops }];
    }),
  );
}
type PaletteChange = Extract<
  VoxelChange,
  { kind: "swatch" | "lockSwatch" | "removeSwatch" | "groups" | "ramp" | "merge" | "palette" }
>;
export function changePalette(
  doc: VoxelDocument,
  c: PaletteChange,
  file: string,
  path: string,
): VoxelDocument {
  const palette = { ...doc.palette },
    groups = doc.paletteGroups ?? [];
  switch (c.kind) {
    case "swatch":
      palette[c.id] = c.color;
      break;
    case "lockSwatch": {
      const locks = new Set(doc.lockedSwatches);
      if (!own(palette, c.id)) invalid(file, path, `unknown swatch ${c.id}`);
      if (c.locked) locks.add(c.id);
      else locks.delete(c.id);
      return { ...doc, lockedSwatches: [...locks] };
    }
    case "removeSwatch":
      if (!own(palette, c.id)) invalid(file, path, `unknown swatch ${c.id}`);
      delete palette[c.id];
      return {
        ...doc,
        palette,
        paletteGroups: groups.map((g) => ({
          ...g,
          swatches: g.swatches.filter((id) => id !== c.id),
        })),
      };
    case "groups":
      return { ...doc, paletteGroups: c.groups };
    case "ramp": {
      if (c.ids.length < 2 || c.ids.length > 16)
        invalid(file, path, "ramp requires 2..16 swatches");
      const from = parseInt(c.from.slice(1), 16),
        to = parseInt(c.to.slice(1), 16);
      for (const [i, id] of c.ids.entries()) {
        if (own(palette, id)) invalid(file, path, `swatch ${id} already exists`);
        palette[id] =
          "#" +
          mixColor(from, to, i / (c.ids.length - 1))
            .toString(16)
            .padStart(6, "0")
            .toUpperCase();
      }
      return {
        ...doc,
        palette,
        paletteGroups: [...groups, { id: c.group, label: c.group, swatches: c.ids }],
      };
    }
    case "merge": {
      for (const [id, to] of Object.entries(c.mapping)) {
        if (!own(doc.palette, id) || !own(doc.palette, to) || own(c.mapping, to))
          invalid(file, path, `invalid merge ${id} -> ${to}, expected existing survivor`);
        delete palette[id];
      }
      const seen = new Set(groups.flatMap((g) => g.swatches.filter((id) => own(palette, id))));
      const paletteGroups = groups.map((g) => ({
        ...g,
        swatches: g.swatches.flatMap((id) => {
          const to = own(c.mapping, id);
          if (!to) return [id];
          if (seen.has(to)) return [];
          seen.add(to);
          return [to];
        }),
      }));
      return { ...doc, palette, paletteGroups, parts: rewrite(doc, c.mapping) };
    }
    case "palette": {
      const value = readVoxelPalette(c.value, file);
      if (c.mapping) {
        for (const id of Object.keys(palette))
          if (!own(c.mapping, id) || !own(value.palette, c.mapping[id]!))
            invalid(file, path, `missing replacement for ${id}`);
        for (const id of Object.keys(c.mapping))
          if (!own(palette, id)) invalid(file, path, `unknown old swatch ${id}`);
        return {
          ...doc,
          paletteGroups: [],
          lockedSwatches: [],
          ...value,
          parts: rewrite(doc, c.mapping),
        };
      }
      const collisions = Object.keys(value.palette).filter((id) => own(palette, id));
      if (collisions.length) invalid(file, path, `duplicate swatches ${collisions.join(", ")}`);
      return {
        ...doc,
        palette: { ...palette, ...value.palette },
        paletteGroups: [...groups, ...(value.paletteGroups ?? [])],
        lockedSwatches: [...(doc.lockedSwatches ?? []), ...(value.lockedSwatches ?? [])],
      };
    }
  }
  return { ...doc, palette };
}
