import * as raw from "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.js";
import wasmPath from "@dimforge/rapier3d-deterministic/rapier_wasm3d_bg.wasm";
import { affine3D, type Affine3D } from "@takten/math";
import { bindRapier } from "./bind";

export const wasm: string = wasmPath;
export interface HullInput {
  vertices: Float32Array;
  indices: Uint32Array;
  decompose?: number;
}

function extract(shape: raw.RawShape, frame?: Affine3D) {
  using mesh = shape.convexMeshData();
  if (!mesh) throw new Error("Rapier could not construct a convex mesh");
  const vertices = mesh.vertices;
  if (frame) {
    for (let i = 0; i < vertices.length; i += 3) {
      const point = { x: vertices[i]!, y: vertices[i + 1]!, z: vertices[i + 2]! };
      affine3D.transformPoint(point, frame, point);
      vertices.set([point.x, point.y, point.z], i);
    }
  }
  return { vertices, indices: mesh.indices };
}

/** Single-use tool worker. The game owns an independent WASM binding. */
export async function bakeHulls(bytes: Uint8Array<ArrayBuffer>, input: HullInput) {
  const { instance } = await WebAssembly.instantiate(bytes, {
    "./rapier_wasm3d_bg.js": raw as unknown as WebAssembly.ModuleImports,
  });
  bindRapier(instance.exports);
  if (input.decompose === undefined) {
    using shape = raw.RawShape.convexHull(input.vertices);
    if (!shape) throw new Error("Rapier rejected the hull");
    return [extract(shape)];
  }
  using params = new raw.RawVHACDParameters();
  params.max_convex_hulls = input.decompose;
  using compound = raw.RawShape.convexDecompositionWithParams(
    input.vertices,
    input.indices,
    params,
    0,
  );
  const count = compound?.compoundLen();
  if (!compound || !count) throw new Error("Rapier returned no decomposition");
  return Array.from({ length: count }, (_, i) => {
    using child = compound.compoundShape(i);
    using translation = compound.compoundTranslation(i);
    using rotation = compound.compoundRotation(i);
    if (!child || !translation || !rotation) throw new Error("Missing compound child " + i);
    return extract(
      child,
      affine3D.fromTRS(affine3D.identity(), {
        x: translation.x,
        y: translation.y,
        z: translation.z,
        qx: rotation.x,
        qy: rotation.y,
        qz: rotation.z,
        qw: rotation.w,
        scaleX: 1,
        scaleY: 1,
        scaleZ: 1,
      }),
    );
  });
}
