import { parseTexturePath } from "@takten/assets";

/** One costume part. Color is sRGB. Every data sheet uses the color sheet's cells and trim. */
export interface SpriteSurface {
  readonly color: string;
  /** Tangent-space +X right, +Y up. Sprite flips and the pose own orientation. */
  readonly normal?: {
    readonly atlas: string;
    readonly strength?: number;
    readonly specular?: number;
  };
  /** Premultiplied emissive RGB and linear coverage in A, sampled as Material.map. */
  readonly emissionMask?: string;
}

/** Resolve the whole binding before publishing it to a prefab or live part. */
export function spriteSurface(
  part: string,
  surface: SpriteSurface,
  texture: (path: string) => number,
) {
  const { color, normal, emissionMask } = surface;
  const { url } = parseTexturePath(color);
  const cell = color.slice(url.length);
  function sheet(path: string, field: string) {
    if (parseTexturePath(path).region)
      throw new Error(`[render] ${part}.${field}: supply the whole atlas to match ${color}`);
    return path + cell;
  }
  const normals = normal && sheet(normal.atlas, "normal");
  const packed = emissionMask === undefined ? undefined : sheet(emissionMask, "emissionMask");
  return {
    part,
    region: color,
    sprite: { texture: texture(color) },
    normal:
      normal && normals !== undefined
        ? {
            texture: texture(normals),
            strength: normal.strength ?? 1,
            specular: normal.specular ?? 0,
          }
        : undefined,
    map: packed === undefined ? 0 : texture(packed),
  };
}
