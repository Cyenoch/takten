import type { FoliageProfile3D, FoliageSample3D } from "@takten/graphics3d";
import type { NativeBatchBuffer } from "./batch";
import type { SpatialMaterial } from "./spatialGpu";
import type { Bounds } from "./spatialVisibility";

interface PlantMaterial {
  readonly row: number;
  readonly materials: Map<SpatialMaterial, SpatialMaterial>;
}

const bendRowBytes = 256 * 2;

/** A camera uploads its contact image once, only if a submitted plant can reach it. */
export class SpatialFoliage {
  private readonly wind = new Map<string, PlantMaterial>();
  private readonly contact = new Map<string, PlantMaterial>();
  private bendRow = 0;

  constructor(
    private readonly batch: NativeBatchBuffer,
    private readonly sample: FoliageSample3D | undefined,
  ) {}

  bind(profile: FoliageProfile3D, bounds?: Bounds) {
    const { sample, batch } = this;
    const area = sample?.bounds;
    const bends =
      profile.motion[3]! > 0 &&
      area &&
      (!bounds ||
        (bounds.x + bounds.dx >= area.minX &&
          bounds.x - bounds.dx <= area.maxX &&
          bounds.z + bounds.dz >= area.minZ &&
          bounds.z - bounds.dz <= area.maxZ));
    const wind = profile.motion[2]! > 0 && sample && sample.wind[2]! > 0;
    if (!bends && !wind && !profile.mask[3]) return;
    const variants = bends ? this.contact : this.wind;
    const cached = variants.get(profile.key);
    if (cached) return cached;
    if (bends && !this.bendRow) {
      const field = sample.bend!.subarray(area.firstRow * bendRowBytes, area.endRow * bendRowBytes);
      this.bendRow = batch.reserveFrameData(field.byteLength / 4, 4) / 4;
      batch.uboBytes.set(field, this.bendRow * 16);
    }
    const at = batch.reserveFrameData(16, 4);
    batch.uboData.set(profile.motion, at);
    batch.uboData.set(profile.mask, at + 4);
    batch.uboData.fill(0, at + 8, at + 16);
    if (wind) batch.uboData.set(sample.wind, at + 8);
    if (bends) {
      batch.uboData[at + 12] = sample.originX;
      batch.uboData[at + 13] = sample.originZ;
      batch.uboWords[at + 14] = this.bendRow;
      batch.uboWords[at + 15] = area.firstRow | ((area.endRow - area.firstRow) << 16);
    }
    const result = { row: at / 4, materials: new Map<SpatialMaterial, SpatialMaterial>() };
    variants.set(profile.key, result);
    return result;
  }
}

/** Identical model, cutaway and plant inputs still produce one instanced submission. */
export function plantMaterial(binding: PlantMaterial, material: SpatialMaterial) {
  let result = binding.materials.get(material);
  if (!result) {
    result = { ...material, foliage: binding.row };
    binding.materials.set(material, result);
  }
  return result;
}
