import type { EntityId, ReadonlyCursor } from "@takten/ecs";
import type { TerrainSurface3D } from "@takten/graphics3d";
import type { QualityTier } from "@takten/render";
import type { Texture as Image } from "pixi.js";
import { Vector4, type DirectionalLight, type Mesh, type RenderTarget, type Texture } from "three";
import type { Surface } from "./materials";

export interface TerrainSplat {
  readonly data: ReadonlyCursor<typeof TerrainSurface3D.schema>;
  readonly count: number;
  readonly width?: number;
  readonly depth?: number;
}

// The editor's positive minimum is rounded when written to an ECS f32 column.
const minimumScale = Math.fround(1e-6);

export function validateSurfaceDetail(data: Surface | TerrainSplat["data"], entity: EntityId) {
  function check(field: string, value: number, min: number, max = Infinity) {
    if (Number.isFinite(value) && value >= min && value <= max) return;
    const component = "tileSize" in data ? "TerrainSurface3D" : "Surface3D";
    const range = max === Infinity ? `at least ${min}` : `in [${min}, ${max}]`;
    throw new Error(
      `[render-pixi] entity ${entity} ${component}.${field} must be finite and ${range}, got ${value}`,
    );
  }
  check("hexScale", data.hexScale, minimumScale);
  check("hexRotation", data.hexRotation, 0, 1);
  check("hexContrast", data.hexContrast, 1, 16);
  check("detailScale", data.detailScale, minimumScale);
  check("detailFadeEnd", data.detailFadeEnd, minimumScale);
  if ("tileSize" in data) {
    check("tileSize", data.tileSize, minimumScale);
    check("relief", data.relief, 0);
    check("blendWidth", data.blendWidth, minimumScale, 1);
    check("strength", data.strength, 0, 1);
    check("triplanarSlopeThreshold", data.triplanarSlopeThreshold, 0, 1);
    check("triplanarSharpness", data.triplanarSharpness, 1, 16);
  } else {
    check("parallaxScale", data.parallaxScale, 0, 1);
    check("parallaxSteps", data.parallaxSteps, 1, 24);
    check("terrainBlendRange", data.terrainBlendRange, 0);
  }
}

export function terrainSplat(
  data: TerrainSplat["data"],
  image: (id: number) => Image | undefined,
  entity: EntityId,
  tier: QualityTier,
  field?: { width: number; depth: number },
): TerrainSplat | undefined {
  validateSurfaceDetail(data, entity);
  const location = `[render-pixi] entity ${entity} TerrainSurface3D slot "${data.slot}"`;
  if (!data.layers || !data.albedoLayers || !data.splatMap)
    throw new Error(location + " requires layers, albedoLayers and splatMap");
  const material = image(data.layers)?.source;
  const albedo = image(data.albedoLayers)?.source;
  const second = tier === "high" && data.splatMap2;
  if (!material || !albedo) return;
  if (
    material.viewDimension !== "2d-array" ||
    albedo.viewDimension !== "2d-array" ||
    material.arrayLayerCount < 4 ||
    material.arrayLayerCount > 8 ||
    material.arrayLayerCount !== albedo.arrayLayerCount ||
    material.width !== albedo.width ||
    material.height !== albedo.height
  )
    throw new Error(location + " requires matching 4–8 page layers and albedoLayers stacks");
  if (data.splatMap2 && material.arrayLayerCount === 4)
    throw new Error(location + ".splatMap2 needs at least five pages");
  for (const id of second ? [data.splatMap, second] : [data.splatMap]) {
    const weights = image(id)?.source;
    if (!weights) return;
    if (weights.uploadMethodId !== "buffer" || weights.format !== "rgba8unorm-srgb")
      throw new Error(
        location +
          (id === data.splatMap ? ".splatMap" : ".splatMap2") +
          " requires a straight .srgba.png map",
      );
  }
  return {
    data,
    count: second ? material.arrayLayerCount : 4,
    width: field?.width,
    depth: field?.depth,
  };
}

export const detailMaps = [
  ["detailMap", "color"],
  ["detailNormalMap", "data"],
  ["heightMap", "data"],
  ["layers", "layers"],
  ["albedoLayers", "layers"],
  ["splatMap", "weights"],
  ["splatMap2", "weights"],
] as const;
export type DetailMap = (typeof detailMaps)[number][0];

export interface SurfaceDetail {
  readonly tiling: Vector4;
  readonly settings: Vector4;
  readonly selfShadow: boolean;
  readonly terrain?: TerrainSplat;
  readonly handles: Record<DetailMap, number>;
  readonly images: Partial<Record<DetailMap, Texture>>;
}

export interface DetailView extends SurfaceDetail {
  readonly tier: QualityTier;
  readonly sun?: DirectionalLight;
  readonly contact?: TerrainContact;
}

/** Visible terrain roots for the current view. Only the device owns the attachments. */
export interface TerrainContact {
  readonly roots: Mesh[];
  target?: RenderTarget;
}

export function surfaceDetail(
  data: Surface,
  tier: QualityTier,
  terrain?: TerrainSplat,
): SurfaceDetail | undefined {
  const detail = terrain?.data ?? data;
  const lit = data.kind !== "basic";
  const heightMap = lit && data.parallaxScale > 0 && tier !== "low" ? data.heightMap : 0;
  const detailNormalMap = lit ? detail.detailNormalMap : 0;
  const range = lit ? data.terrainBlendRange : 0;
  if (
    !terrain &&
    !detail.hexTiling &&
    !detail.detailMap &&
    !detailNormalMap &&
    !heightMap &&
    !range
  )
    return;
  const { hexTiling, hexScale, hexRotation, hexContrast, detailScale, detailFadeEnd } = detail;
  return {
    tiling: new Vector4(hexTiling ? hexScale : 0, hexRotation, hexContrast, detailScale),
    settings: new Vector4(
      detailFadeEnd,
      heightMap ? data.parallaxScale : 0,
      data.parallaxSteps,
      range,
    ),
    selfShadow: !!heightMap && data.parallaxSelfShadow,
    terrain,
    handles: {
      detailMap: detail.detailMap,
      detailNormalMap,
      heightMap,
      layers: terrain?.data.layers ?? 0,
      albedoLayers: terrain?.data.albedoLayers ?? 0,
      splatMap: terrain?.data.splatMap ?? 0,
      splatMap2: terrain && terrain.count > 4 ? terrain.data.splatMap2 : 0,
    },
    images: {},
  };
}
