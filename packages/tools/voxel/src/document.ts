import { jsonPointer, sortedKeys } from "@takten/scene";
import { Result, Schema, SchemaIssue } from "effect";
import { axes, boxCheck, identity, invalid, maxVoxelAxis, volume } from "./geometry";
import { plan } from "./grid";
import {
  voxelDocumentSchema,
  voxelProfileSchema,
  voxelPaletteSchema,
  type VoxelDocument,
  type VoxelProfile,
  type VoxelGuards,
  type VoxelPalette,
} from "./schema";

export function checkBytes(text: string, file: string) {
  if (text.length > 2097152 || new TextEncoder().encode(text).length > 2097152)
    invalid(file, "", "source exceeds 2 MiB UTF-8");
}
export function decode<S extends Schema.Decoder<unknown>>(
  schema: S,
  raw: unknown,
  file: string,
): S["Type"] {
  checkBytes(JSON.stringify(raw) ?? "", file);
  const result = Schema.decodeUnknownResult(schema)(raw, { onExcessProperty: "error" });
  if (Result.isFailure(result)) {
    const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
    const issue = issues.reduce((a, b) => ((a.path?.length ?? 0) > (b.path?.length ?? 0) ? a : b));
    const path = issue.path?.map(String) ?? [];
    let value: unknown = raw;
    for (const key of path) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[key];
    }
    const detail =
      value !== undefined && typeof value !== "object"
        ? `, received ${String(value).slice(0, 100)}`
        : "";
    invalid(file, jsonPointer(path), issue.message + detail);
  }
  return result.success;
}
export function voxelPalette({
  version,
  palette,
  paletteGroups,
  lockedSwatches,
}: VoxelPalette): VoxelPalette {
  return {
    version,
    palette,
    ...(paletteGroups?.length && { paletteGroups }),
    ...(lockedSwatches?.length && { lockedSwatches }),
  };
}
function normalizePalette(value: VoxelPalette, file: string): VoxelPalette {
  const keys = sortedKeys(value.palette);
  if (keys.length > 255) invalid(file, "/palette", `${keys.length} swatches exceed 255`);
  const palette = Object.fromEntries(
    keys.map((key) => {
      const swatch = value.palette[key]!;
      if (typeof swatch === "string") return [key, swatch.toUpperCase()] as const;
      return [
        key,
        {
          ...swatch,
          color: swatch.color.toUpperCase(),
          ...(swatch.emissive && { emissive: swatch.emissive.toUpperCase() }),
        },
      ] as const;
    }),
  );
  const grouped = new Set<string>(),
    groups = new Set<string>();
  for (const [index, group] of (value.paletteGroups ?? []).entries()) {
    if (groups.has(group.id))
      invalid(file, `/paletteGroups/${index}`, `duplicate group ${group.id}`);
    groups.add(group.id);
    for (const id of group.swatches) {
      if (!Object.hasOwn(palette, id) || grouped.has(id))
        invalid(file, `/paletteGroups/${index}/swatches`, `unknown or repeated swatch ${id}`);
      grouped.add(id);
    }
  }
  const locked = new Set<string>();
  for (const id of value.lockedSwatches ?? []) {
    if (!Object.hasOwn(palette, id) || locked.has(id))
      invalid(file, "/lockedSwatches", `unknown or repeated swatch ${id}`);
    locked.add(id);
  }
  return voxelPalette({ ...value, palette });
}
export function readVoxelPalette(raw: unknown, file = "palette"): VoxelPalette {
  return normalizePalette(decode(voxelPaletteSchema, raw, file), file);
}
export function validateGuards(
  guards: VoxelGuards,
  doc: VoxelDocument,
  file: string,
  path: string,
) {
  const {
    protectParts = [],
    contacts = [],
    clearances = [],
    within,
    preserveSilhouette = [],
  } = guards;
  if (
    protectParts.length +
      contacts.length +
      clearances.length +
      preserveSilhouette.length +
      Number(!!within) >
    64
  )
    invalid(file, path, "maximum 64 guards");
  if (within) boxCheck(within, doc.size, file, path + "/within");
  for (const [i, box] of clearances.entries())
    boxCheck(box, doc.size, file, path + "/clearances/" + i);
  for (const { a, b } of contacts)
    if (a === b || !Object.hasOwn(doc.parts, a) || !Object.hasOwn(doc.parts, b))
      invalid(file, path + "/contacts", `expected distinct owners, got ${a}, ${b}`);
  for (const part of protectParts)
    if (!Object.hasOwn(doc.parts, part))
      invalid(file, path + "/protectParts", `unknown part ${part}`);
}
function validateProfile(profile: VoxelProfile, doc: VoxelDocument, file: string) {
  if (
    profile.mode === "fit" &&
    !profile.maxTriangles &&
    !profile.maxGeometryBytes &&
    !profile.maxTextureBytes
  )
    invalid(file, "/delivery", "fit needs a triangle, geometry or texture budget");
  validateGuards(profile, doc, file, "/delivery");
  const regions = profile.fitRegions;
  if (regions) {
    if (!regions.length || regions.length > 64)
      invalid(file, "/delivery/fitRegions", "expected 1..64 regions");
    for (const [i, box] of regions.entries()) {
      boxCheck(box, doc.size, file, "/delivery/fitRegions/" + i);
      if (
        regions
          .slice(0, i)
          .some((b) => axes.every((a) => b.min[a] < box.max[a] && box.min[a] < b.max[a]))
      )
        invalid(file, "/delivery/fitRegions/" + i, "overlapping fit regions");
    }
  }
  return profile;
}
export function readVoxelProfile(raw: unknown, doc: VoxelDocument, file = "voxel"): VoxelProfile {
  return validateProfile(decode(voxelProfileSchema, raw, file), doc, file);
}
export function readVoxel(raw: unknown, file = "voxel"): VoxelDocument {
  const input = decode(voxelDocumentSchema, raw, file);
  const { size, pivot, order, cellSize } = input;
  for (const i of axes) {
    if (size[i] < 1 || size[i] > maxVoxelAxis)
      invalid(file, "/size/" + i, `expected 1..${maxVoxelAxis}, got ${size[i]}`);
    if (pivot[i] < 0 || pivot[i] > size[i] || !Number.isInteger(pivot[i] * 2))
      invalid(file, "/pivot/" + i, `expected half-cell within 0..${size[i]}, got ${pivot[i]}`);
    let previous = -Infinity;
    for (let j = 0; j <= size[i]; j++) {
      const x = Math.fround((j - pivot[i]) * cellSize);
      if (!Number.isFinite(x) || x <= previous)
        invalid(
          file,
          "/cellSize",
          `${cellSize} cannot preserve distinct float32 coordinates on axis ${i}`,
        );
      previous = x;
    }
  }
  if (volume(size) > 2 ** 21) invalid(file, "/size", `grid of ${size} exceeds 2097152 cells`);
  const keys = sortedKeys(input.parts);
  if (keys.length > 512) invalid(file, "/parts", `${keys.length} parts exceed 512`);
  const listed = new Set<string>();
  for (const [index, id] of order.entries()) {
    if (!Object.hasOwn(input.parts, id) || listed.has(id))
      invalid(file, "/order/" + index, `unknown or repeated part ${id}`);
    listed.add(id);
  }
  for (const id of keys) if (!listed.has(id)) invalid(file, "/order", `missing part ${id}`);
  const parts = Object.fromEntries(
    keys.map((id) => {
      const { label, parent, offset, basis, creases, locked, ops } = input.parts[id]!;
      const planes = new Set<string>();
      for (const [index, crease] of (creases ?? []).entries()) {
        const plane = crease.axis + crease.plane;
        if (planes.has(plane))
          invalid(file, `/parts/${id}/creases/${index}`, `duplicate crease plane ${plane}`);
        planes.add(plane);
      }
      return [
        id,
        {
          ...(label !== undefined && label !== id && { label }),
          ...(parent && { parent }),
          ...(creases?.length && { creases }),
          ...(offset?.some((n) => n !== 0) && { offset }),
          ...(basis?.some((n, i) => n !== identity[i]) && { basis }),
          ...(locked && { locked }),
          ops: ops ?? [],
        },
      ];
    }),
  );
  const doc: VoxelDocument = {
    ...normalizePalette(input, file),
    size,
    pivot,
    order,
    cellSize,
    parts,
    delivery: input.delivery ?? { mode: "exact" },
  };
  validateProfile(doc.delivery, doc, file);
  plan(doc, file);
  checkBytes(JSON.stringify(doc) + "\n", file);
  return doc;
}
export function createVoxel(): VoxelDocument {
  return readVoxel({
    version: 1,
    size: [32, 32, 32],
    pivot: [16, 0, 16],
    cellSize: 0.05,
    palette: {
      ink: "#182234",
      slate: "#56647A",
      snow: "#F2F6FF",
      clay: "#9D503B",
      sand: "#E0AE67",
      gold: "#FFD97D",
      sea: "#327999",
      sky: "#86CCDE",
    },
    paletteGroups: [
      { id: "neutral", label: "Neutral", swatches: ["ink", "slate", "snow"] },
      { id: "warm", label: "Warm", swatches: ["clay", "sand", "gold"] },
      { id: "cool", label: "Cool", swatches: ["sea", "sky"] },
    ],
    order: ["body"],
    parts: { body: { ops: [] } },
    delivery: { mode: "exact" },
  });
}
