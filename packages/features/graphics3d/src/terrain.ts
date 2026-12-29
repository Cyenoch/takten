import type { DataReader } from "@takten/assets";
import type { Heightfield3D } from "@takten/math";
import { presentationTransform3D, type SceneData } from "@takten/scene/runtime";

// Bound the dense JSON arrays retained by the editor and its undo history.
const MAX_SAMPLES = 2049 * 2049;

/** Terrain files retain plain JSON arrays through the edit session. */
export type TerrainData = Omit<Heightfield3D, "heights" | "colors"> & {
  readonly heights: readonly number[];
  readonly colors?: readonly number[];
};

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

/** Full-resolution simulation input. Rendering detail and vertex tint do not affect height queries. */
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
  r.only("columns", "rows", "width", "depth", "heights", "colors");
  const columns = r.at("columns").integer(1, Math.floor(MAX_SAMPLES / 2) - 1);
  const rows = r.at("rows").integer(1, Math.floor(MAX_SAMPLES / (columns + 1)) - 1);
  const count = (columns + 1) * (rows + 1);
  checkSpan(r.at("width"));
  checkSpan(r.at("depth"));
  for (const key of ["heights", "colors"] as const) {
    if (key === "colors" && !r.has(key)) continue;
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
      } else if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
        samples.item(i).fail("expected an integer sRGB color from 0 to 0xffffff");
      }
    }
  }
  return r.value as TerrainData;
}
