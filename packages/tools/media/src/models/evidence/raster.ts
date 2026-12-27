import { ColorUtils, type Accessor, type Primitive, type Texture } from "@gltf-transform/core";
import { Transform } from "@gltf-transform/extensions";
import { detCos, detSin } from "@takten/math";
import sharp from "sharp";
import { rasterTriangle } from "../rasterTriangle";
import type { ModelFrame, Vector } from "./index";

function texel(value: number, size: number, mode: number) {
  if (mode === 10497) value -= Math.floor(value);
  if (mode === 33648) value = 1 - Math.abs(value - 2 * Math.floor(value / 2) - 1);
  return Math.max(0, Math.min(size - 1, Math.floor(value * size)));
}

function decodeTexture(texture: Texture) {
  return sharp(texture.getImage()!)
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
}
export type TextureCache = Map<Texture, Awaited<ReturnType<typeof decodeTexture>>>;

/** Unlit base color, with nearest texture samples so voxel chart colors remain exact. */
export async function readPaint(primitive: Primitive, textures: TextureCache) {
  const material = primitive.getMaterial();
  const factor = material?.getBaseColorFactor() ?? [1, 1, 1, 1];
  const mode = material?.getAlphaMode() ?? "OPAQUE";
  const cutoff = material?.getAlphaCutoff() ?? 0.5;
  const texture = material?.getBaseColorTexture();
  const info = material?.getBaseColorTextureInfo();
  const transform = info?.getExtension<Transform>(Transform.EXTENSION_NAME);
  const [sx, sy] = transform?.getScale() ?? [1, 1];
  const [ox, oy] = transform?.getOffset() ?? [0, 0];
  const angle = transform?.getRotation() ?? 0;
  const cos = detCos(angle),
    sin = detSin(angle);
  const uv = primitive.getAttribute(
    "TEXCOORD_" + (transform?.getTexCoord() ?? info?.getTexCoord() ?? 0),
  );
  const color = primitive.getAttribute("COLOR_0");
  if (texture && !textures.has(texture)) textures.set(texture, await decodeTexture(texture));
  const image = texture && textures.get(texture);
  const channels = [1, 1, 1, 1];
  function triangle(a: number, b: number, c: number) {
    const ca = color?.getElement(a, [1, 1, 1, 1]),
      cb = color?.getElement(b, [1, 1, 1, 1]),
      cc = color?.getElement(c, [1, 1, 1, 1]);
    const ua = uv?.getElement(a, [0, 0]),
      ub = uv?.getElement(b, [0, 0]),
      uc = uv?.getElement(c, [0, 0]);
    return (pixels: Uint8Array, p: number, x: number, y: number, z: number) => {
      if (image && info && ua && ub && uc) {
        const u = sx * (x * ua[0]! + y * ub[0]! + z * uc[0]!);
        const v = sy * (x * ua[1]! + y * ub[1]! + z * uc[1]!);
        const col = texel(ox + cos * u - sin * v, image.info.width, info.getWrapS());
        const row = texel(oy + sin * u + cos * v, image.info.height, info.getWrapT());
        const offset = 4 * (row * image.info.width + col);
        for (let j = 0; j < 4; j++) channels[j] = image.data[offset + j]! / 255;
        ColorUtils.convertSRGBToLinear(channels, channels);
      } else channels.fill(1);
      for (let j = 0; j < 4; j++) {
        const vertex = ca && cb && cc ? x * ca[j]! + y * cb[j]! + z * cc[j]! : 1;
        channels[j] = channels[j]! * factor[j]! * vertex;
      }
      const opacity = channels[3]!;
      if ((mode === "MASK" && opacity < cutoff) || (mode === "BLEND" && opacity <= 0)) return false;
      ColorUtils.convertLinearToSRGB(channels, channels);
      for (let j = 0; j < 3; j++) pixels[4 * p + j] = Math.round(channels[j]! * 255);
      pixels[4 * p + 3] = mode === "BLEND" ? Math.round(opacity * 255) : 255;
      return true;
    };
  }
  return triangle;
}

export interface Draw {
  points: Float64Array;
  frontFace: "ccw" | "cw" | "both";
  indices: Accessor | null;
  paint: Awaited<ReturnType<typeof readPaint>>;
}

function project(points: Float64Array, frame: ModelFrame) {
  const { center, right, up, towardCamera, pixelsPerMeter, width, height } = frame;
  for (let i = 0; i < points.length; i += 3) {
    const x = points[i]! - center[0],
      y = points[i + 1]! - center[1],
      z = points[i + 2]! - center[2];
    const dot = (v: Vector) => x * v[0] + y * v[1] + z * v[2];
    points[i] = width / 2 + dot(right) * pixelsPerMeter - 0.5;
    points[i + 1] = height / 2 - dot(up) * pixelsPerMeter - 0.5;
    points[i + 2] = dot(towardCamera);
  }
}

// Orthographic screen-space barycentrics also interpolate UVs and camera depth.
export function rasterize(draws: Draw[], frame: ModelFrame) {
  const { width, height } = frame;
  const pixels = new Uint8Array(4 * width * height);
  const depth = new Float64Array(width * height).fill(-Infinity);
  let remaining = 2 ** 27;
  function charge(area: number) {
    remaining -= area;
    if (remaining < 0)
      throw new Error("motion strip: too many overlapping triangles, reduce frame size");
  }
  for (const { points, frontFace, indices, paint } of draws) {
    project(points, frame);
    const target = { width, height, frontFace, charge };
    const count = indices?.getCount() ?? points.length / 3;
    for (let i = 0; i < count; i += 3) {
      const a = indices?.getScalar(i) ?? i,
        b = indices?.getScalar(i + 1) ?? i + 1,
        c = indices?.getScalar(i + 2) ?? i + 2;
      const shade = paint(a, b, c);
      rasterTriangle(points, a, b, c, target, (x, y, d, u, v, w) => {
        const p = y * width + x;
        if (d > depth[p]! && shade(pixels, p, u, v, w)) depth[p] = d;
      });
    }
  }
  return pixels;
}
