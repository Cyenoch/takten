import { affine3D, type Affine3D, type Vec3 } from "@takten/math";
import sharp from "sharp";
import { rasterTriangle } from "./rasterTriangle";

export interface ShadowCaster3D {
  readonly world: Readonly<Affine3D>;
  readonly positions: Float32Array | Float64Array;
  readonly indices: Uint16Array | Uint32Array;
}

// One sample of padding on every side permits a four-tap comparison even at
// a page boundary. Store two 16-bit depths per linear RGBA8 texel.
const tile = 32;
const inner = tile - 2;

/** Bake a sparse .layers.png depth field for one fixed directional light. */
export async function bakeDirectionalShadow(
  casters: Iterable<ShadowCaster3D>,
  towardLight: Readonly<Vec3>,
  { bakedTexelSize = 0.16, bakedHeightUnit = 0.01, side = 512 } = {},
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!(side >= tile && side <= 2048 && side % tile === 0))
    throw new Error("baked shadow: side must be a multiple of 32 in [32, 2048]");
  const dx = towardLight.x / towardLight.y;
  const dz = towardLight.z / towardLight.y;
  if (!(
    towardLight.y > 0 &&
    Number.isFinite(towardLight.y) &&
    Number.isFinite(dx) &&
    Number.isFinite(dz)
  ))
    throw new Error("baked shadow: expected a finite direction toward the light with positive Y");
  if (!(
    bakedTexelSize > 0 &&
    bakedHeightUnit > 0 &&
    Number.isFinite(bakedTexelSize + bakedHeightUnit)
  ))
    throw new Error("baked shadow: expected positive finite texel size and height unit");
  const extent = side * inner;
  const across = (2 * side) / tile;
  const perLayer = across * (side / tile);
  const pages = new Map<number, Uint16Array>();
  const target = { width: extent, height: extent, frontFace: "both" } as const;
  function store(column: number, row: number, u: number, v: number, value: number) {
    if (column < 0 || column >= side || row < 0 || row >= side) return;
    const key = row * side + column;
    let page = pages.get(key);
    if (!page) {
      if (pages.size >= perLayer * 255) throw new Error("baked shadow: more than 255 depth layers");
      page = new Uint16Array(tile * tile);
      pages.set(key, page);
    }
    const slot = v * tile + u;
    page[slot] = Math.max(page[slot]!, value);
  }
  function write(x: number, z: number, y: number) {
    const column = Math.floor(x / inner),
      row = Math.floor(z / inner);
    const u = (x % inner) + 1,
      v = (z % inner) + 1;
    const value = Math.round(y) + 32768;
    store(column, row, u, v, value);
    // A neighbour can need this sample even if its entire interior is empty.
    const du = u === 1 ? -1 : u === inner ? 1 : 0;
    const dv = v === 1 ? -1 : v === inner ? 1 : 0;
    if (du) store(column + du, row, u - du * inner, v, value);
    if (dv) store(column, row + dv, u, v - dv * inner, value);
    if (du && dv) store(column + du, row + dv, u - du * inner, v - dv * inner, value);
  }

  const point = { x: 0, y: 0, z: 0 };
  let index = 0;
  let triangles = 0;
  for (const { world, positions, indices } of casters) {
    const label = "baked shadow: caster " + index++;
    if (positions.length % 3 || indices.length % 3) throw new Error(label + " needs XYZ triangles");
    const points = new Float64Array(positions.length);
    for (let k = 0; k < positions.length; k += 3) {
      point.x = positions[k]!;
      point.y = positions[k + 1]!;
      point.z = positions[k + 2]!;
      affine3D.transformPoint(point, world, point);
      const x = (point.x - point.y * dx) / bakedTexelSize;
      const z = (point.z - point.y * dz) / bakedTexelSize;
      const y = point.y / bakedHeightUnit;
      if (!(Math.max(Math.abs(x), Math.abs(z)) <= extent / 2 && Math.abs(y) <= 32767))
        throw new Error(label + " vertex " + k / 3 + " exceeds the field or height range");
      points[k] = x + extent / 2 - 0.5;
      points[k + 1] = z + extent / 2 - 0.5;
      points[k + 2] = y;
    }
    for (let k = 0; k < indices.length; k += 3) {
      if (signal && ++triangles % 8192 === 0) {
        await Bun.sleep(1);
        signal.throwIfAborted();
      }
      const a = indices[k]!,
        b = indices[k + 1]!,
        c = indices[k + 2]!;
      if (Math.max(a, b, c) >= positions.length / 3)
        throw new Error(label + " triangle " + k / 3 + " has an invalid vertex index");
      rasterTriangle(points, a, b, c, target, write);
    }
  }

  const layers = 1 + Math.ceil(pages.size / perLayer);
  // The material importer flips each layer into a bottom-up GPU image.
  const data = Buffer.alloc(side * side * layers * 4);
  const row = (layer: number, z: number) => ((layer + 1) * side - 1 - z) * side * 4;
  let slot = 0;
  for (const key of [...pages.keys()].sort((a, b) => a - b)) {
    const page = pages.get(key)!;
    const x = key % side,
      z = Math.floor(key / side);
    const column = slot % across,
      line = Math.floor((slot % perLayer) / across);
    const layer = 1 + Math.floor(slot++ / perLayer);
    const directory = row(0, z) + x * 4;
    data[directory] = column;
    data[directory + 1] = line;
    data[directory + 2] = layer;
    for (let v = 0; v < tile; v++) {
      const start = row(layer, line * tile + v) + column * tile * 2;
      for (let u = 0; u < tile; u++) data.writeUInt16LE(page[v * tile + u]!, start + u * 2);
    }
  }
  signal?.throwIfAborted();
  return sharp(data, { raw: { width: side, height: side * layers, channels: 4 } })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
}
