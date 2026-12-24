import { own } from "@takten/scene";
import { checkBytes, decode, readVoxel } from "./document";
import { add, invalid, zero } from "./geometry";
import { checkTransition } from "./guards";
import { changePalette } from "./palette";
import { changePart, trim } from "./parts";
import { changeCells } from "./cells";
import { voxelEditSchema, type VoxelDocument, type VoxelEdit, type VoxelChange } from "./schema";

function change(
  doc: VoxelDocument,
  c: Exclude<VoxelChange, { kind: "trim" }>,
  file: string,
  path: string,
  charge: (n: number) => void,
): VoxelDocument {
  if ("part" in c && c.kind !== "insertPart" && !own(doc.parts, c.part))
    invalid(file, path + "/part", `unknown part ${c.part}, choose ${doc.order.join(", ")}`);
  switch (c.kind) {
    case "grid":
      return { ...doc, size: c.size };
    case "scale":
      return { ...doc, cellSize: c.cellSize };
    case "pivot":
      return { ...doc, pivot: c.pivot };
    case "delivery":
      return { ...doc, delivery: c.delivery };
    case "swatch":
    case "removeSwatch":
    case "groups":
    case "lockSwatch":
    case "palette":
    case "ramp":
    case "merge":
      return changePalette(doc, c, file, path);
    case "brush":
    case "stamp":
    case "paint":
    case "cut":
    case "split":
    case "grow":
    case "clean":
    case "shrink":
    case "shell":
    case "bands":
    case "checker":
    case "fill":
    case "remap":
    case "extrude":
    case "moveSelection":
    case "rotateSelection":
    case "reflectSelection":
    case "intersect":
      return changeCells(readVoxel(doc, file), c, file, path, charge);
    default:
      return changePart(doc, c, file, path, charge);
  }
}
export function applyVoxel(doc: VoxelDocument, input: VoxelEdit, file: string) {
  let draft = doc;
  let shift = zero;
  const splitSources = new Map<string, string>();
  let visits = 0;
  function charge(n: number) {
    visits += n;
    if (visits > 2 ** 25) invalid(file, "/changes", `${visits} visits exceed 33554432`);
  }
  for (const [index, c] of input.changes.entries()) {
    const path = "/changes/" + index;
    if (c.kind === "trim") {
      const result = trim(draft, c.margin ?? 0, file, path);
      shift = add(shift, result.by);
      draft = result.document;
    } else draft = change(draft, c, file, path, charge);
    if (c.kind === "split") {
      const source = splitSources.get(c.part) ?? c.part;
      for (const piece of c.pieces) splitSources.set(piece, source);
    }
    if (c.kind === "remove" && !c.op) splitSources.delete(c.part);
    if (c.kind === "duplicate" || c.kind === "detach") checkBytes(JSON.stringify(draft), file);
    if (draft.order.length > 512) invalid(file, "/changes/" + index, "exceeds 512 parts");
  }
  const result = readVoxel(draft, file);
  checkTransition(doc, result, input.guards ?? {}, file);
  return { document: result, shift, splitSources };
}
export function editVoxel(doc: VoxelDocument, input: unknown): VoxelDocument {
  return applyVoxel(doc, decode(voxelEditSchema, input, "voxel"), "voxel").document;
}
