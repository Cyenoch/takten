import type { App } from "@takten/core";
import type { ReadonlyCursor } from "@takten/ecs";
import { terrainSource, type Terrain3D } from "@takten/graphics3d";
import { heightfieldChangeBounds, heightfieldMesh, type Heightfield3D } from "@takten/math";

import { linearColorChannels3D as colorChannel } from "@takten/graphics3d";
import type { NativeSpatialGpu } from "./spatialGpu";
import type { NativeModelBounds } from "./spatialModel";

interface Level {
  readonly mesh: number;
  readonly error: number;
}

export interface TerrainTile {
  readonly source: string;
  field: Heightfield3D;
  readonly levels: readonly Level[];
  readonly bounds: NativeModelBounds;
  readonly band: number;
  frame: number;
}

type Tile = ReadonlyCursor<typeof Terrain3D.schema>;

const linearByte = Uint8Array.from(colorChannel, (value) => Math.round(value * 255));

function linearRgba(rgb: number) {
  const red = linearByte[rgb >>> 16]!;
  const green = linearByte[(rgb >>> 8) & 255]!;
  const blue = linearByte[rgb & 255]!;
  return red | (green << 8) | (blue << 16) | 0xff000000;
}

function packLevel(mesh: ReturnType<typeof heightfieldMesh>) {
  const { positions, normals, uv, morph, colors } = mesh;
  const stride = morph ? 15 : 9;
  const count = positions.length / 3;
  const floats = new Float32Array(count * stride);
  const words = new Uint32Array(floats.buffer);
  for (let i = 0, at = 0; i < count; i++, at += stride) {
    for (let axis = 0; axis < 3; axis++) {
      const source = i * 3 + axis;
      floats[at + axis] = positions[source]!;
      floats[at + 3 + axis] = normals[source]!;
      if (morph) {
        floats[at + 9 + axis] = morph.positionDeltas[source]!;
        floats[at + 12 + axis] = morph.normalDeltas[source]!;
      }
    }
    floats[at + 6] = uv[i * 2]!;
    floats[at + 7] = uv[i * 2 + 1]!;
    words[at + 8] = colors ? linearRgba(colors[i]!) : 0xffffffff;
  }
  return {
    vertices: new Uint8Array(floats.buffer),
    indices: Uint32Array.from(mesh.indices),
    morph: !!morph,
  };
}

function boundsOf(positions: Float32Array): NativeModelBounds {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!,
      y = positions[i + 1]!,
      z = positions[i + 2]!;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

/** Edge samples belong to the heightfield. All poses and views share the same GPU buffers. */
export class TerrainMeshes {
  private readonly tiles = new Map<string, TerrainTile>();

  constructor(
    private readonly app: App,
    private readonly gpu: NativeSpatialGpu,
  ) {}

  get(tile: Tile, frame: number): TerrainTile {
    const { source, x, z, endX, endZ, stride, morphBand: band } = tile;
    const key = `${source}/${x}/${z}/${endX}/${endZ}/${stride}/${band}`;
    let field: Heightfield3D;
    try {
      field = terrainSource(this.app, source);
    } catch (cause) {
      // A dangling reference aborts frame sync before the unused-tile sweep.
      for (const [name, entry] of this.tiles)
        if (entry.source === source) this.releaseTile(name, entry);
      throw cause;
    }
    const cached = this.tiles.get(key);
    if (
      cached &&
      cached.field.colors === field.colors &&
      !heightfieldChangeBounds(cached.field, field)
    ) {
      cached.field = field;
      cached.frame = frame;
      return cached;
    }
    if (!(band >= 0 && band <= 1))
      throw new Error("[graphics3D] invalid Terrain3D.morphBand on " + key);
    let level = heightfieldMesh(
      field,
      x,
      z,
      endX || field.columns,
      endZ || field.rows,
      stride,
      band > 0,
    );
    const bounds = boundsOf(level.positions);
    const levels: Level[] = [];
    let error = 0;
    try {
      for (;;) {
        levels.push({ mesh: this.gpu.uploadMesh(packLevel(level)), error });
        if (!level.morph) break;
        error += level.morph.deviation;
        level = level.morph.next;
      }
    } catch (cause) {
      for (const { mesh } of levels) this.gpu.destroyMesh(mesh);
      throw cause;
    }
    const result = { source, field, frame, bounds, levels, band };
    if (cached) this.releaseTile(key, cached);
    this.tiles.set(key, result);
    return result;
  }

  private releaseTile(key: string, tile: TerrainTile) {
    this.tiles.delete(key);
    for (const { mesh } of tile.levels) this.gpu.destroyMesh(mesh);
  }

  releaseUnused(frame?: number) {
    for (const [key, tile] of this.tiles) if (tile.frame !== frame) this.releaseTile(key, tile);
  }
}

/** The fine level and its morph target have identical edges, including partial tiles. */
export function selectTerrain(
  tile: TerrainTile,
  distance: number,
  minimum: number,
  tolerance: number,
  pixels: number,
) {
  const { levels, band } = tile;
  let level = levels[0]!;
  let morph = 0;
  if (distance > minimum && levels.length > 1) {
    const ramp = minimum > 0 ? Math.min(1, (distance - minimum) / (minimum * band)) : 1;
    const budget = (ramp * tolerance) / pixels;
    for (let i = 1; i < levels.length; i++) {
      const next = levels[i]!;
      if (budget < next.error) {
        const span = band * (next.error - level.error);
        morph = Math.max(0, 1 - (next.error - budget) / span);
        break;
      }
      level = next;
    }
  }
  return { mesh: level.mesh, morph };
}
