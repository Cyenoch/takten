import type { ReadonlyCursor } from "@takten/ecs";
import type { Terrain3D } from "@takten/graphics3d";
import { heightfieldMesh, type Heightfield3D } from "@takten/math";
import type { View3D } from "@takten/render";
import { Box3, BufferAttribute, BufferGeometry, type Camera, type Mesh } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { projectedError, worldError } from "./visibility";

type Tile = ReadonlyCursor<typeof Terrain3D.schema>;
interface Level {
  readonly geometry: BufferGeometry;
  /** Maximum local vertical error at the start of this level. */
  readonly error: number;
}

export function terrainLevels(field: Heightfield3D, tile: Tile, pack: boolean) {
  const { x, z, endX, endZ, stride, morphBand } = tile;
  let mesh = heightfieldMesh(
    field,
    x,
    z,
    endX || field.columns,
    endZ || field.rows,
    stride,
    morphBand > 0,
  );
  const levels: Level[] = [];
  let error = 0;
  for (;;) {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(mesh.positions, 3));
    geometry.setAttribute("normal", new BufferAttribute(mesh.normals, 3));
    geometry.setAttribute("tangent", new BufferAttribute(mesh.tangents, 4));
    geometry.setAttribute("uv", new BufferAttribute(mesh.uv, 2));
    geometry.setIndex(mesh.indices);
    levels.push({ geometry, error });
    const { morph } = mesh;
    if (!morph) break;
    // Every target is a midpoint of two existing vertices. Its whole path
    // lies inside the original bounds, even with relative displacements.
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    geometry.morphTargetsRelative = true;
    geometry.morphAttributes.position = [new BufferAttribute(morph.positionDeltas, 3)];
    geometry.morphAttributes.normal = [new BufferAttribute(morph.normalDeltas, 3)];
    error += morph.deviation;
    mesh = morph.next;
  }
  const shared = pack && levels.length > 1;
  if (shared) shareTerrainBuffers(levels);
  return { levels, storage: shared ? [levels[0]!] : levels };
}

function shareTerrainBuffers(levels: Level[]) {
  // Three WebGPU keys node graphs by morph attribute identity. Use a
  // shared vertex layout with immutable per-level index windows so zoom
  // changes never recompile a tile and old pick frames retain their range.
  const last = levels.at(-1)!.geometry;
  last.morphTargetsRelative = true;
  const zero = new BufferAttribute(new Float32Array(3 * last.getAttribute("position").count), 3);
  last.morphAttributes.position = [zero];
  last.morphAttributes.normal = [zero];
  const packed = mergeGeometries(levels.map(({ geometry }) => geometry));
  const fine = levels[0]!.geometry;
  let start = 0;
  for (const { geometry } of levels) {
    const count = geometry.index!.count;
    geometry.attributes = packed.attributes;
    geometry.morphAttributes = packed.morphAttributes;
    geometry.setIndex(packed.index);
    geometry.setDrawRange(start, count);
    geometry.boundingBox = fine.boundingBox;
    geometry.boundingSphere = fine.boundingSphere;
    start += count;
  }
}

export interface TerrainDraw {
  readonly levels: readonly Level[];
  readonly bounds: Box3;
  readonly band: number;
  readonly minimumDistance: number;
  readonly tolerance: number;
}

const cameraBounds = new Box3();

/** Select once for the view so color, depth, shadows and displayed picks use
 * the same mesh and influence, even when a second camera sees this tile. */
export function selectTerrain(
  mesh: Mesh,
  draw: TerrainDraw,
  view: View3D,
  camera: Camera,
  width: number,
  height: number,
) {
  const { levels, bounds, band, minimumDistance, tolerance } = draw;
  const distance = bounds.distanceToPoint(camera.position);
  let chosen = levels[0]!;
  let influence = 0;
  if (distance > minimumDistance) {
    cameraBounds.copy(bounds).applyMatrix4(camera.matrixWorldInverse);
    const pixels = projectedError(
      view,
      cameraBounds,
      worldError(mesh.matrixWorld, 1),
      width,
      height,
    );
    // Open the error budget gradually when leaving the exact near zone.
    const ramp =
      minimumDistance > 0
        ? Math.min(1, (distance - minimumDistance) / (minimumDistance * band))
        : 1;
    const budget = (ramp * tolerance) / pixels;
    for (let i = 1; i < levels.length; i++) {
      const next = levels[i]!;
      if (budget < next.error) {
        const span = band * (next.error - chosen.error);
        influence = Math.max(0, 1 - (next.error - budget) / span);
        break;
      }
      chosen = next;
    }
  }
  mesh.geometry = chosen.geometry;
  mesh.morphTargetInfluences![0] = influence;
}
