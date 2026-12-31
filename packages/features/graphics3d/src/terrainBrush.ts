import {
  closestOnSegment,
  editHeightfield,
  heightfieldAt,
  v2,
  type Heightfield3D,
} from "@takten/math";
import { mixColor } from "@takten/tween";

import type { TerrainData, TerrainField } from "./terrain";
import type { TerrainStroke } from "./terrainCommands";

export const MAX_TERRAIN_POINTS = 16_384;

/** Sweep newly accepted segments, including isolated points at the start of each line. */
function sweep(
  field: Heightfield3D,
  stroke: TerrainStroke,
  from: number,
  apply: (key: number, weight: number) => void,
) {
  const { columns, rows, width, depth } = field;
  const { points, radius, strength, bounds = { x: 0, z: 0, endX: columns, endZ: rows } } = stroke;
  const nearest = v2.vec2();
  for (let i = from; i < points.length; i++) {
    const b = points[i]!;
    const a = b.start || i === 0 ? b : points[i - 1]!;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const span = Math.abs(dx) + Math.abs(dz);
    const left = Math.min(a.x, b.x);
    const right = Math.max(a.x, b.x);
    const back = Math.min(a.z, b.z);
    const front = Math.max(a.z, b.z);
    const firstX = Math.max(bounds.x, Math.ceil(((left - radius) / width + 0.5) * columns));
    const lastX = Math.min(bounds.endX, Math.floor(((right + radius) / width + 0.5) * columns));
    for (let x = firstX; x <= lastX; x++) {
      const px = (x / columns - 0.5) * width;
      // Clip the path to this column's reach so a diagonal does not scan the whole map.
      const start = dx === 0 ? 0 : v2.clamp((px - radius - a.x) / dx, 0, 1);
      const end = dx === 0 ? 1 : v2.clamp((px + radius - a.x) / dx, 0, 1);
      const z0 = v2.lerpScalar(a.z, b.z, start);
      const z1 = v2.lerpScalar(a.z, b.z, end);
      const minZ = Math.min(z0, z1) - radius;
      const maxZ = Math.max(z0, z1) + radius;
      const firstZ = Math.max(bounds.z, Math.ceil((minZ / depth + 0.5) * rows));
      const lastZ = Math.min(bounds.endZ, Math.floor((maxZ / depth + 0.5) * rows));
      for (let z = firstZ; z <= lastZ; z++) {
        const pz = (z / rows - 0.5) * depth;
        // A swept axis-aligned square is bounded by the expanded box and two parallel lines.
        const distance =
          stroke.shape === "square"
            ? Math.max(
                left - px,
                px - right,
                back - pz,
                pz - front,
                span === 0 ? 0 : Math.abs(dx * (pz - a.z) - dz * (px - a.x)) / span,
              )
            : closestOnSegment(nearest, px, pz, a.x, a.z, b.x, b.z);
        const weight = strength * (1 - distance / radius);
        if (weight > 0) apply(x * (rows + 1) + z, weight);
      }
    }
  }
}

function smoothed(field: Heightfield3D, key: number) {
  const { rows, columns, heights } = field;
  const x = Math.floor(key / (rows + 1));
  const z = key % (rows + 1);
  let delta = 0;
  let count = 0;
  for (let i = Math.max(0, x - 1); i <= Math.min(columns, x + 1); i++) {
    for (let j = Math.max(0, z - 1); j <= Math.min(rows, z + 1); j++) {
      delta += heights[i * (rows + 1) + j]! - heights[key]!;
      count++;
    }
  }
  return heights[key]! + delta / count;
}

/** Density has no mesh attributes or normal halo. Allocate only after a sample changes. */
function editDensity(
  field: TerrainField,
  edit: (set: (key: number, value: number) => void) => void,
) {
  let density: number[] | undefined;
  edit((key, value) => {
    if (value === (density?.[key] ?? field.density?.[key] ?? 0)) return;
    density ??= field.density
      ? Array.from(field.density)
      : Array<number>(field.heights.length).fill(0);
    density[key] = value;
  });
  return density ? { ...field, density } : field;
}

/** Preview and replay both apply the largest weight per vertex to the original field. */
function strokePreview(field: TerrainField, stroke: TerrainStroke) {
  const weights = new Map<number, number>();
  const { mode } = stroke;
  const channel = mode === "paint" ? "colors" : mode === "density" ? "density" : "heights";
  const samples = field[channel];
  let current = field;
  let applied = 0;
  return function preview(): TerrainField {
    if (applied === stroke.points.length || stroke.strength === 0) return current;
    const first = stroke.points[0]!;
    const target =
      mode === "density"
        ? (stroke.density ?? 1)
        : mode === "level"
          ? (stroke.height ?? heightfieldAt(field, first.x, first.z))
          : undefined;
    if (mode === "level" && target === undefined) return current;
    const edit = (set: (key: number, value: number) => void) => {
      sweep(field, stroke, applied, (key, weight) => {
        if (weight <= (weights.get(key) ?? 0)) return;
        weights.set(key, weight);
        const value = samples?.[key] ?? (mode === "paint" ? 0xffffff : 0);
        if (mode === "paint") set(key, mixColor(value, stroke.color ?? 0xffffff, weight));
        else if (mode === "raise") set(key, value + weight);
        else if (mode === "lower") set(key, value - weight);
        else {
          const goal = target ?? smoothed(field, key);
          set(key, weight === 1 ? goal : v2.lerpScalar(value, goal, weight));
        }
      });
    };
    current =
      channel === "density" ? editDensity(current, edit) : editHeightfield(current, channel, edit);
    applied = stroke.points.length;
    return current;
  };
}

/** Apply one stroke to an immutable source. A stroke that changes nothing retains the source. */
export function brushTerrain(field: TerrainData, stroke: TerrainStroke): TerrainData;
export function brushTerrain(field: TerrainField, stroke: TerrainStroke): TerrainField;
export function brushTerrain(field: TerrainField, stroke: TerrainStroke): TerrainField {
  return strokePreview(field, stroke)();
}

/** Collect local hits between frames. A miss ends the line, and finish seals the command input. */
export function createTerrainStroke(field: TerrainField, options: Omit<TerrainStroke, "points">) {
  type Point = TerrainStroke["points"][number];
  const points: Point[] = [];
  const input: TerrainStroke = { ...options, points };
  const preview = strokePreview(field, input);
  const cell = Math.min(field.width / field.columns, field.depth / field.rows);
  const spacing = Math.min(cell * 0.25, options.radius * 0.15);
  let last: Point | "gap" | "finished" = "gap";
  let pending: Point | undefined;

  function endLine() {
    if (pending) points.push(pending);
    pending = undefined;
    last = "gap";
  }

  return {
    input,
    preview,
    get full() {
      return points.length === MAX_TERRAIN_POINTS;
    },
    add(hit: { x: number; z: number } | undefined) {
      if (last === "finished" || points.length === MAX_TERRAIN_POINTS) return;
      if (!hit) return endLine();
      const { x, z } = hit;
      if (last !== "gap") {
        const dx = x - last.x;
        const dz = z - last.z;
        if (dx * dx + dz * dz < spacing * spacing) {
          pending = dx === 0 && dz === 0 ? undefined : { x, z };
          return;
        }
      }
      pending = undefined;
      last = last === "gap" && points.length > 0 ? { x, z, start: true } : { x, z };
      points.push(last);
    },
    finish() {
      endLine();
      last = "finished";
      return preview();
    },
  };
}
