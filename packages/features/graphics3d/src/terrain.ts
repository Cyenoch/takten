import type { DataReader } from "@takten/assets";
import { heightfieldAt, v2, type Heightfield3D } from "@takten/math";
import { presentationTransform3D, type SceneData } from "@takten/scene/runtime";

// Bound the dense JSON arrays retained by the editor and its undo history.
const MAX_SAMPLES = 2049 * 2049;

export interface TerrainField extends Heightfield3D {
  /** Optional placement probability per vertex, in the same Z-first order as heights. */
  readonly density?: ArrayLike<number>;
}

/** Terrain files retain plain JSON arrays through the edit session. */
export type TerrainData = Omit<TerrainField, "heights" | "colors" | "density"> & {
  readonly heights: readonly number[];
  readonly colors?: readonly number[];
  readonly density?: readonly number[];
};

/** Build a scatterSurface density callback once for an immutable terrain revision. */
export function terrainDensity(field: TerrainField) {
  const mask = field.density && { ...field, heights: field.density };
  return (x: number, _y: number, z: number) => {
    if (!mask) return 0;
    // Roundoff at a triangle edge must not put a probability outside [0, 1].
    return v2.clamp(heightfieldAt(mask, x, z) ?? 0, 0, 1);
  };
}

/** Static terrain inputs in authored part order, available before loading any display assets. */
export function terrainPlacements(scene: SceneData) {
  const placements = [];
  for (const [index, { id, components }] of scene.presentation?.entities.entries() ?? []) {
    const terrain = components.Terrain3D;
    if (!terrain) continue;
    placements.push({
      id,
      source: terrain.source as string,
      transform: { ...presentationTransform3D(scene, index) },
    });
  }
  return placements;
}

/** Full-resolution simulation input, independent of detail, vertex tint and foliage density. */
export function terrainShape({ columns, rows, width, depth, heights }: Heightfield3D) {
  const samples: readonly number[] = Array.isArray(heights) ? heights : Array.from(heights);
  return { columns, rows, width, depth, heights: samples };
}

function checkSpan(r: DataReader): void {
  const value = Math.fround(r.number());
  if (!(value > 0 && Number.isFinite(value)))
    r.fail("expected a positive, finite float32 dimension");
}

/** Read a centered terrain asset. The editor and the game share the same sample layout. */
export function readTerrain(r: DataReader): TerrainData {
  r.only("columns", "rows", "width", "depth", "heights", "colors", "density");
  const columns = r.at("columns").integer(1, Math.floor(MAX_SAMPLES / 2) - 1);
  const rows = r.at("rows").integer(1, Math.floor(MAX_SAMPLES / (columns + 1)) - 1);
  const count = (columns + 1) * (rows + 1);
  checkSpan(r.at("width"));
  checkSpan(r.at("depth"));
  for (const key of ["heights", "colors", "density"] as const) {
    if (key !== "heights" && !r.has(key)) continue;
    const samples = r.at(key);
    const values = samples.value;
    if (!Array.isArray(values) || values.length !== count)
      return samples.fail(`expected a list of ${count} samples`);
    // Only allocate a reader for a sample when reporting an error.
    for (let i = 0; i < count; i++) {
      const value = values[i];
      if (key === "heights") {
        if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value)))
          samples.item(i).fail("expected a finite float32 height");
      } else if (key === "density") {
        if (!Number.isFinite(value) || value < 0 || value > 1)
          samples.item(i).fail("expected a finite density from 0 to 1");
      } else if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
        samples.item(i).fail("expected an integer sRGB color from 0 to 0xffffff");
      }
    }
  }
  return r.value as TerrainData;
}
