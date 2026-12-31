import type { ReadonlyCursor } from "@takten/ecs";
import type { Terrain3D } from "@takten/graphics3d";
import {
  heightfieldMesh,
  updateHeightfieldMesh,
  type Heightfield3D,
  type HeightfieldBuffers,
} from "@takten/math";
import type { View3D } from "@takten/render";
import { Box3, BufferAttribute, BufferGeometry, type Camera, Color, type Mesh } from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { projectedError, worldError } from "./visibility";

type Tile = ReadonlyCursor<typeof Terrain3D.schema>;
interface Level {
  readonly geometry: BufferGeometry;
  /** Maximum local vertical error at the start of this level. */
  readonly error: number;
}

interface TerrainTile {
  readonly source: string;
  field: Heightfield3D;
  mesh: HeightfieldBuffers;
  frame: number;
  readonly levels: Level[];
  readonly storage: Level[];
  release(): void;
}

// Pick coverage depends on geometry and alpha. The three tint channels can
// change independently, including on a tile retained by a displayed picture.
function repaint(tile: TerrainTile, next: HeightfieldBuffers) {
  let before = tile.mesh;
  let offset = 0;
  const tint = new Color();
  for (const { geometry } of tile.levels) {
    const attribute = geometry.getAttribute("color") as BufferAttribute;
    const colors = next.colors!;
    const previous = before.colors!;
    let first = colors.length;
    let last = -1;
    for (let i = 0; i < colors.length; i++) {
      if (colors[i] === previous[i]) continue;
      tint.setHex(colors[i]!).toArray(attribute.array, offset + 3 * i);
      first = Math.min(first, i);
      last = i;
    }
    if (last >= 0) {
      const start = offset + first * 3;
      const end = offset + (last + 1) * 3;
      // A culled level may accumulate several strokes before its next upload.
      const pending = attribute.updateRanges.find(
        (range) => range.start >= offset && range.start < offset + colors.length * 3,
      );
      if (pending) {
        const stop = Math.max(pending.start + pending.count, end);
        pending.start = Math.min(pending.start, start);
        pending.count = stop - pending.start;
      } else attribute.addUpdateRange(start, end - start);
      attribute.needsUpdate = true;
    }
    if (!next.morph) break;
    if (tile.storage.length === 1) offset += colors.length * 3;
    before = before.morph!.next;
    next = next.morph.next;
  }
}

// Held pictures can still draw an old tile for picking. WebGPU shares its buffers across levels.
const owners = new WeakMap<BufferGeometry, { references: number; release(): void }>();

export function retainTerrain(geometry: BufferGeometry) {
  const owner = owners.get(geometry);
  if (!owner) return;
  owner.references++;
  return owner.release;
}

export function terrainLevels(
  field: Heightfield3D,
  tile: Tile,
  pack: boolean,
  releaseGeometry: (geometry: BufferGeometry) => void,
  prior?: TerrainTile,
): TerrainTile {
  const { x, z, endX, endZ, stride, morphBand } = tile;
  const sameLayout =
    prior &&
    prior.field.columns === field.columns &&
    prior.field.rows === field.rows &&
    prior.field.width === field.width &&
    prior.field.depth === field.depth;
  if (sameLayout && prior.field.heights === field.heights && prior.field.colors === field.colors) {
    prior.field = field;
    return prior;
  }
  const first = sameLayout
    ? updateHeightfieldMesh(prior.mesh, prior.field, field)
    : heightfieldMesh(
        field,
        x,
        z,
        endX || field.columns,
        endZ || field.rows,
        stride,
        morphBand > 0,
        true,
      );
  const samePositions = prior && first.positions === prior.mesh.positions;
  if (
    samePositions &&
    first.normals === prior.mesh.normals &&
    !!first.colors === !!prior.mesh.colors
  ) {
    if (first.colors !== prior.mesh.colors) repaint(prior, first);
    prior.field = field;
    prior.mesh = first;
    return prior;
  }
  // Three bakes morph attributes into a texture on first use. New heights need
  // new geometry owners, but the underlying index and UV data stay immutable.
  const reuseColors = first.colors && first.colors === prior?.mesh.colors;
  let mesh = first;
  const levels: Level[] = [];
  let error = 0;
  for (;;) {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(mesh.positions, 3));
    geometry.setAttribute("normal", new BufferAttribute(mesh.normals, 3));
    geometry.setAttribute("tangent", new BufferAttribute(mesh.tangents, 4));
    geometry.setAttribute("uv", new BufferAttribute(mesh.uv, 2));
    if (mesh.colors && !reuseColors) {
      const tint = new Color();
      const linear = new Float32Array(mesh.colors.length * 3);
      for (let i = 0; i < mesh.colors.length; i++) {
        if (i === 0 || mesh.colors[i] !== mesh.colors[i - 1]) tint.setHex(mesh.colors[i]!);
        tint.toArray(linear, i * 3);
      }
      geometry.setAttribute("color", new BufferAttribute(linear, 3));
    }
    geometry.setIndex(new BufferAttribute(mesh.indices, 1));
    if (samePositions) {
      const previous = prior.levels[levels.length]!.geometry;
      geometry.boundingBox = previous.boundingBox;
      geometry.boundingSphere = previous.boundingSphere;
    }
    levels.push({ geometry, error });
    const { morph } = mesh;
    if (!morph) break;
    // Every target is a midpoint of two existing vertices. Its whole path
    // lies inside the original bounds, even with relative displacements.
    if (!samePositions && (!pack || mesh === first)) {
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
    }
    geometry.morphTargetsRelative = true;
    geometry.morphAttributes.position = [new BufferAttribute(morph.positionDeltas, 3)];
    geometry.morphAttributes.normal = [new BufferAttribute(morph.normalDeltas, 3)];
    error += morph.deviation;
    mesh = morph.next;
  }
  const shared = pack && levels.length > 1;
  const buffers = shared
    ? shareTerrainBuffers(levels, first, sameLayout ? prior.levels[0]!.geometry : undefined)
    : first;
  const storage = shared ? [levels[0]!] : levels;
  if (prior && reuseColors) {
    for (const [i, level] of storage.entries()) {
      const colors = prior.storage[i]!.geometry.getAttribute("color");
      level.geometry.setAttribute("color", new BufferAttribute(colors.array, 3));
    }
  }
  const owner = {
    references: 1,
    release() {
      if (--owner.references) return;
      for (const { geometry } of levels) {
        owners.delete(geometry);
        releaseGeometry(geometry);
      }
    },
  };
  for (const { geometry } of levels) owners.set(geometry, owner);
  return {
    source: tile.source,
    field,
    mesh: buffers,
    frame: 0,
    levels,
    storage,
    release: owner.release,
  };
}

function shareTerrainBuffers(levels: Level[], first: HeightfieldBuffers, prior?: BufferGeometry) {
  // Three WebGPU keys node graphs by morph attribute identity. Use a
  // shared vertex layout with immutable per-level index windows so zoom
  // changes never recompile a tile and old pick frames retain their range.
  const last = levels.at(-1)!.geometry;
  last.morphTargetsRelative = true;
  const zero = new BufferAttribute(new Float32Array(3 * last.getAttribute("position").count), 3);
  last.morphAttributes.position = [zero];
  last.morphAttributes.normal = [zero];
  let start = 0;
  for (const { geometry } of levels) {
    const count = geometry.index!.count;
    geometry.setDrawRange(start, count);
    start += count;
    if (prior) {
      geometry.setIndex(null);
      geometry.deleteAttribute("uv");
    }
  }
  const packed = mergeGeometries(levels.map(({ geometry }) => geometry));
  if (prior) {
    packed.setIndex(new BufferAttribute(prior.index!.array, 1));
    packed.setAttribute("uv", new BufferAttribute(prior.getAttribute("uv").array, 2));
  }
  const fine = levels[0]!.geometry;
  for (const { geometry } of levels) {
    geometry.attributes = packed.attributes;
    geometry.morphAttributes = packed.morphAttributes;
    geometry.setIndex(packed.index);
    geometry.boundingBox = fine.boundingBox;
    geometry.boundingSphere = fine.boundingSphere;
  }

  // Keep the editable mesh as views into the packed floats. Only the finest
  // level also has zero-based indices in the combined index buffer.
  function packedLevel(mesh: HeightfieldBuffers, start: number): HeightfieldBuffers {
    const end = start + mesh.sources.length;
    const view = ({ array, itemSize }: Pick<BufferAttribute, "array" | "itemSize">) =>
      (array as Float32Array).subarray(start * itemSize, end * itemSize);
    const { morph } = mesh;
    return {
      ...mesh,
      positions: view(packed.getAttribute("position")),
      normals: view(packed.getAttribute("normal")),
      tangents: view(packed.getAttribute("tangent")),
      uv: view(packed.getAttribute("uv")),
      indices:
        start === 0
          ? (packed.index!.array as HeightfieldBuffers["indices"]).subarray(0, mesh.indices.length)
          : mesh.indices,
      morph: morph && {
        ...morph,
        positionDeltas: view(packed.morphAttributes.position![0]!),
        normalDeltas: view(packed.morphAttributes.normal![0]!),
        next: packedLevel(morph.next, end),
      },
    };
  }
  return packedLevel(first, 0);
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
