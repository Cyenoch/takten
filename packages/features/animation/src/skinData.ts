import { mat2d, type Mat2d } from "@takten/math";

import type { SkinData } from "./data";
import { partId } from "./parts";

export const MAX_VERTEX_BONES = 4;

/** A skin ready to use. Vertex data is in the order of the sorted vertex ids. */
export interface Skin {
  readonly name: string;
  readonly vertexCount: number;
  /** x, y per vertex. */
  readonly positions: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint32Array;
  readonly bones: readonly string[];
  /** Their `AnimationPart` ids. */
  readonly boneParts: readonly number[];
  /** From the mesh to the bone as it was when the mesh was made; undefined where that is its rest pose. */
  readonly unbind: readonly (Readonly<Mat2d> | undefined)[];
  /** Four bone indices per vertex; unused ones have weight 0. */
  readonly boneIndices: Uint16Array;
  /** Four per vertex, adding up to 1. */
  readonly boneWeights: Float32Array;
}

/** Turns compiled data into a skin. */
export function loadSkin(
  name: string,
  doc: Pick<SkinData, "vertices" | "triangles" | "binds">,
): Skin {
  const ids = Object.keys(doc.vertices).sort();
  const vertices = ids.map((id) => doc.vertices[id] as SkinData["vertices"][string]);
  const bones = [...new Set(vertices.flatMap((v) => Object.keys(v.bones)))].sort();
  const boneIndices = new Uint16Array(ids.length * MAX_VERTEX_BONES);
  const boneWeights = new Float32Array(ids.length * MAX_VERTEX_BONES);
  vertices.forEach((vertex, v) => {
    const names = Object.keys(vertex.bones).sort();
    const total = names.reduce((sum, bone) => sum + (vertex.bones[bone] as number), 0);
    names.forEach((bone, i) => {
      boneIndices[v * MAX_VERTEX_BONES + i] = bones.indexOf(bone);
      boneWeights[v * MAX_VERTEX_BONES + i] = (vertex.bones[bone] as number) / total;
    });
  });
  const order = new Map(ids.map((id, i) => [id, i]));
  return {
    name,
    vertexCount: ids.length,
    positions: Float32Array.from(vertices.flatMap((v) => [v.x, v.y])),
    uvs: Float32Array.from(vertices.flatMap((v) => [v.u, v.v])),
    indices: Uint32Array.from(
      Object.keys(doc.triangles)
        .sort()
        .flatMap((id) =>
          (doc.triangles[id] as string).split(" ").map((corner) => order.get(corner) as number),
        ),
    ),
    bones,
    boneParts: bones.map(partId),
    unbind: bones.map((bone) => {
      const bind = doc.binds?.[bone];
      return bind && mat2d.invert(mat2d.identity(), bind);
    }),
    boneIndices,
    boneWeights,
  };
}
