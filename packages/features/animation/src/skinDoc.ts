import type { Mat2d } from "@takten/math";
import { isLocalId, stringifyCanonical, type JsonObject } from "@takten/scene";

import { parseJson } from "./clipDoc";
import { DocReader } from "./reader";
import { MAX_VERTEX_BONES } from "./skinData";

/** Mesh in the space of the skeleton, with the bones in their rest pose or as `binds` says. */
export interface SkinDoc {
  readonly vertices: {
    readonly [id: string]: {
      readonly x: number;
      readonly y: number;
      /** Texture coordinates from 0 to 1. */
      readonly u: number;
      readonly v: number;
      /** Bone part names and how much each moves the vertex, in any unit. At most four. */
      readonly bones: { readonly [part: string]: number };
    };
  };
  /** Three vertex ids each, separated by spaces. */
  readonly triangles: { readonly [id: string]: string };
  /** The matrix of bones that were not in their rest pose when the mesh was made, by part name. */
  readonly binds?: { readonly [part: string]: Readonly<Mat2d> };
}

/** Checks a skin and brings it into canonical form. Throws `DocumentError`. */
export function normalizeSkin(raw: unknown, file: string): SkinDoc {
  const reader = new DocReader(file);
  const doc = reader.section([], raw, ["vertices", "triangles", "binds"]);
  const ids = new Set<string>();
  const bones = new Set<string>();
  doc.map("vertices", (path, id, value) => {
    if (!isLocalId(id)) reader.fail(path, `"${id}" is not a valid id`);
    ids.add(id);
    const vertex = reader.section(path, value, ["x", "y", "u", "v", "bones"]);
    for (const key of ["x", "y", "u", "v"]) vertex.number(key);
    let count = 0;
    vertex.map("bones", (at, bone, weight) => {
      bones.add(bone);
      if (typeof weight === "number" && weight > 0) count++;
      else reader.fail(at, "expected a weight > 0");
      return weight;
    });
    if (count < 1 || count > MAX_VERTEX_BONES) {
      vertex.fail("bones", `expected 1 to ${MAX_VERTEX_BONES} bones, got ${count}`);
    }
    return vertex.out;
  });
  if (ids.size > 0xffff) reader.fail(["vertices"], "too many vertices");
  doc.map("triangles", (path, _id, value) => {
    const corners = typeof value === "string" ? value.split(" ") : [];
    if (corners.length !== 3 || corners.some((c) => !ids.has(c))) {
      reader.fail(path, `expected three vertex ids such as "a b c"`);
    }
    return value;
  });
  doc.map("binds", (path, bone, value) => {
    if (!bones.has(bone)) reader.fail(path, "no vertex follows this bone");
    const bind = reader.section(path, value, ["a", "b", "c", "d", "tx", "ty"]);
    const [a, b, c, d] = ["a", "b", "c", "d", "tx", "ty"].map((key) => bind.number(key)) as [
      number,
      number,
      number,
      number,
    ];
    if (a * d === b * c) reader.fail(path, "the bone must not be scaled to nothing");
    return bind.out;
  });
  for (const key of ["vertices", "triangles"]) {
    if (!doc.out[key]) doc.fail(key, "must not be empty");
  }
  reader.finish();
  return doc.out as unknown as SkinDoc;
}

export const parseSkin = (text: string, file: string): SkinDoc =>
  normalizeSkin(parseJson(text, file), file);

export const serializeSkin = (doc: SkinDoc, file: string): string =>
  stringifyCanonical(normalizeSkin(doc, file) as unknown as JsonObject);
