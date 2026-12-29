import { nativeVertexStride, type NativeMeshLayout } from "@takten/assets/native-model";
import {
  Box3,
  Matrix3,
  type MeshStandardMaterial,
  type BufferGeometry,
  type Texture,
  Vector2,
  Vector3,
} from "three";

export interface PackedGeometry {
  readonly layout: NativeMeshLayout;
  readonly rigidBounds: Box3 | undefined;
  readonly vertices: Uint8Array;
  readonly indices: Uint32Array;
}

export function nativeBounds({ min, max }: Box3) {
  return { minX: min.x, minY: min.y, minZ: min.z, maxX: max.x, maxY: max.y, maxZ: max.z };
}

function uvBinding(source: BufferGeometry, texture?: Texture | null) {
  if (texture?.matrixAutoUpdate) texture.updateMatrix();
  const attribute = source.getAttribute(texture?.channel ? "uv1" : "uv");
  const matrix = texture?.matrix ?? new Matrix3();
  const uv = new Vector2();
  return {
    attribute,
    matrix,
    write(data: Float32Array, offset: number, vertex: number) {
      if (!attribute) return;
      uv.set(attribute.getX(vertex), attribute.getY(vertex)).applyMatrix3(matrix);
      data[offset] = uv.x;
      data[offset + 1] = uv.y;
    },
  };
}

export function packGeometry(
  source: BufferGeometry,
  skinned = false,
  map?: Texture | null,
  surface?: MeshStandardMaterial,
): PackedGeometry {
  // glTF requires flat normals when NORMAL is absent. Splitting corners preserves hard edges.
  let geometry = source;
  if (!source.hasAttribute("normal")) {
    geometry = source.index ? source.toNonIndexed() : source.clone();
    geometry.computeVertexNormals();
  }
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  const color = geometry.getAttribute("color");
  const floatAlpha = color?.itemSize === 4 && color.array.BYTES_PER_ELEMENT > 1;
  const foliageHeight = geometry.getAttribute("_takten_foliage");
  const joints = geometry.getAttribute("skinIndex");
  const weights = geometry.getAttribute("skinWeight");
  const base = uvBinding(geometry, map ?? surface?.normalMap);
  const sameUv = (binding: typeof base) =>
    binding.attribute === base.attribute && binding.matrix.equals(base.matrix);
  if (surface?.normalMap && !sameUv(uvBinding(geometry, surface.normalMap)))
    throw new Error(surface.name + ": base color and normal maps require different UV coordinates");
  const extra = [surface?.emissiveMap, surface?.metalnessMap, surface?.aoMap].map((texture) =>
    texture ? uvBinding(geometry, texture) : base,
  );
  const layout = {
    vertices: position.count,
    triangles: (geometry.index?.count ?? position.count) / 3,
    skinned,
    extendedUv: !extra.every(sameUv),
    foliageHeight: !!foliageHeight,
    ...(floatAlpha && { floatAlpha: true as const }),
  };
  const stride = nativeVertexStride(layout);
  const vertices = new Uint8Array(stride * position.count);
  const floats = new Float32Array(vertices.buffer);
  const shorts = new Uint16Array(vertices.buffer);
  const point = new Vector3();
  const rigidBounds = skinned ? undefined : new Box3();
  const boxes: Box3[] = rigidBounds ? [rigidBounds] : [];
  for (let i = 0; i < position.count; i++) {
    const offset = i * stride;
    const start = offset / 4;
    for (let k = 0; k < 3; k++) {
      floats[start + k] = position.getComponent(i, k);
      floats[start + 3 + k] = normal.getComponent(i, k);
    }
    base.write(floats, start + 6, i);
    for (let k = 0; k < 4; k++)
      vertices[offset + 32 + k] =
        color && k < color.itemSize
          ? Math.round(255 * Math.min(1, Math.max(0, color.getComponent(i, k))))
          : 255;
    point.fromArray(floats, start);
    if (rigidBounds) rigidBounds.expandByPoint(point);
    else {
      // Quantize cumulative weights to make their sum exactly 65535.
      let sum = 0;
      let previous = 0;
      for (let k = 0; k < 4; k++) {
        const joint = joints.getComponent(i, k);
        shorts[offset / 2 + 18 + k] = joint;
        sum += weights.getComponent(i, k);
        const next = k === 3 ? 65535 : Math.min(65535, Math.round(sum * 65535));
        shorts[offset / 2 + 22 + k] = next - previous;
        if (next > previous) (boxes[joint] ??= new Box3()).expandByPoint(point);
        previous = next;
      }
    }
    if (layout.extendedUv)
      for (let k = 0; k < extra.length; k++)
        extra[k]!.write(floats, start + (skinned ? 13 : 9) + k * 2, i);
    const end = start + stride / 4;
    if (floatAlpha) floats[end - 1] = color.getW(i);
    if (foliageHeight) floats[end - 1 - Number(floatAlpha)] = foliageHeight.getX(i);
  }
  const indices = new Uint32Array(layout.triangles * 3);
  for (let i = 0; i < indices.length; i++) indices[i] = geometry.index?.getX(i) ?? i;
  // A normalized blend stays inside the union of the transformed joint boxes.
  const bounds = boxes.flatMap((box, joint) => ({ joint, ...nativeBounds(box) }));
  return { layout: { ...layout, bounds }, rigidBounds, vertices, indices };
}
