import { Schema as S } from "effect";

const optional = S.optionalKey;
const id = S.String.check(S.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/));
const ids = S.Array(id);
const hex = S.String.check(S.isPattern(/^#[0-9a-fA-F]{6}$/));
const axis = S.Literals(["x", "y", "z"]);
const positive = S.Int.check(S.isGreaterThan(0));
const coordinate = S.Int.check(S.isBetween({ minimum: -2147483648, maximum: 2147483647 }));
const point = S.Tuple([coordinate, coordinate, coordinate]);
const corner = S.Tuple([S.Finite, S.Finite, S.Finite]);
const box = S.Struct({ min: point, max: point });
const run = S.Tuple([coordinate, coordinate, coordinate, coordinate]);
const runs = S.Array(run);
const mirror = S.Struct({ x: optional(S.Finite), y: optional(S.Finite), z: optional(S.Finite) });
const repeat = S.Struct({ count: point, stride: point });
const shape = S.Union([
  S.Struct({ kind: S.Literals(["box", "ellipsoid"]), ...box.fields, shell: optional(S.Boolean) }),
  S.Struct({ kind: S.Literal("cylinder"), axis, ...box.fields, shell: optional(S.Boolean) }),
  S.Struct({ kind: S.Literal("line"), from: point, to: point }),
  S.Struct({ kind: S.Literal("point"), at: point }),
  S.Struct({ kind: S.Literal("runs"), runs }),
]);
const pattern = { repeat: optional(repeat), mirror: optional(mirror) };
const operation = S.Struct({
  id,
  action: S.Literals(["add", "cut", "paint"]),
  shape,
  color: optional(id),
  target: optional(id),
  ...pattern,
});
const crease = S.Struct({ id, axis, plane: coordinate, normal: S.Literals([-1, 1]) });
const part = S.Struct({
  label: optional(S.String),
  parent: optional(id),
  creases: optional(S.Array(crease)),
  offset: optional(point),
  basis: optional(point),
  locked: optional(S.Boolean),
  ops: optional(S.Array(operation)),
});
const group = S.Struct({ id, label: S.String, swatches: ids });
const ratio = S.Finite.check(S.isBetween({ minimum: 0, maximum: 1 }));
const swatch = S.Union([
  hex,
  S.Struct({
    color: hex,
    roughness: optional(ratio),
    metalness: optional(ratio),
    emissive: optional(hex),
    emissiveIntensity: optional(S.Finite.check(S.isGreaterThanOrEqualTo(0))),
  }),
]);
const colors = S.Record(id, swatch);
export const voxelPaletteSchema = S.Struct({
  version: S.Literal(1),
  palette: colors,
  paletteGroups: optional(S.Array(group)),
  lockedSwatches: optional(ids),
});
const relations = {
  protectParts: optional(ids),
  clearances: optional(S.Array(box)),
  contacts: optional(S.Array(S.Struct({ a: id, b: id, minFaces: positive }))),
};
export const voxelProfileSchema = S.Struct({
  mode: S.Literals(["exact", "fit"]),
  ambientOcclusion: optional(S.Struct({ enabled: S.Boolean, strength: optional(ratio) })),
  maxTriangles: optional(positive),
  maxGeometryBytes: optional(positive),
  maxTextureBytes: optional(positive),
  fitRegions: optional(S.Array(box)),
  ...relations,
  minIou: optional(ratio),
  maxVolumeChange: optional(ratio),
  maxColorMismatch: optional(ratio),
  maxDepthDelta: optional(S.Int.check(S.isGreaterThanOrEqualTo(0))),
});
export const voxelDocumentSchema = S.Struct({
  ...voxelPaletteSchema.fields,
  size: point,
  cellSize: S.Finite.check(S.isGreaterThan(0)),
  pivot: corner,
  order: ids,
  parts: S.Record(id, part),
  delivery: optional(voxelProfileSchema),
});

const guards = S.Struct({
  ...relations,
  within: optional(box),
  preserveSilhouette: optional(
    S.Array(S.Literals(["front", "side", "top", "back", "left", "bottom"])),
  ),
});
const face = S.Struct({ at: point, normal: point, matchColor: optional(S.Boolean) });
const selector = S.Struct({
  owners: optional(ids),
  writers: optional(ids),
  swatches: optional(ids),
  bounds: optional(box),
  runs: optional(runs),
  connected: optional(point),
  face: optional(face),
  shape: optional(shape),
  operation: optional(S.Struct({ part: id, id })),
  expectedDigest: optional(S.String.check(S.isPattern(/^[0-9a-f]{8}$/))),
  invert: optional(S.Boolean),
});
const anchor = S.Literals(["min", "max", "center"]);
const before = optional(id);
export { selector as voxelSelectorSchema };
const select = selector;
const placement = { part: id, color: id };
const stamp = S.Struct({ anchor: point, colors: S.Record(id, runs) });
const mappings = S.Record(id, id);

export const voxelChangeSchema = S.Union([
  S.Struct({ kind: S.Literal("insertPart"), part: id, value: optional(part), before }),
  S.Struct({ kind: S.Literal("insert"), part: id, op: operation, before }),
  S.Struct({ kind: S.Literal("replace"), part: id, op: operation }),
  S.Struct({ kind: S.Literal("remove"), part: id, op: optional(id) }),
  S.Struct({ kind: S.Literal("reorder"), part: id, op: optional(id), before }),
  S.Struct({ kind: S.Literal("rename"), part: id, label: S.String }),
  S.Struct({ kind: S.Literal("reparent"), part: id, parent: S.NullOr(id) }),
  S.Struct({ kind: S.Literal("duplicate"), part: id, id, by: optional(point) }),
  S.Struct({ kind: S.Literal("detach"), part: id, op: id, index: point, id }),
  S.Struct({ kind: S.Literal("move"), part: id, by: point }),
  S.Struct({ kind: S.Literal("rotate"), part: id, axis, turns: S.Int, pivot: corner }),
  S.Struct({ kind: S.Literal("reflect"), part: id, axis, plane: S.Finite }),
  S.Struct({
    kind: S.Literal("align"),
    part: id,
    axis,
    anchor,
    target: S.Union([S.Finite, S.Struct({ part: id, anchor })]),
    gap: optional(S.Int),
  }),
  S.Struct({ kind: S.Literal("distribute"), parts: ids, axis }),
  S.Struct({ kind: S.Literal("lock"), part: id, locked: S.Boolean }),
  S.Struct({ kind: S.Literal("grid"), size: point }),
  S.Struct({ kind: S.Literal("pivot"), pivot: corner }),
  S.Struct({ kind: S.Literal("scale"), cellSize: S.Finite }),
  S.Struct({ kind: S.Literal("delivery"), delivery: voxelProfileSchema }),
  S.Struct({ kind: S.Literal("trim"), margin: optional(S.Int) }),
  S.Struct({ kind: S.Literal("swatch"), id, color: swatch }),
  S.Struct({ kind: S.Literal("lockSwatch"), id, locked: S.Boolean }),
  S.Struct({ kind: S.Literal("removeSwatch"), id }),
  S.Struct({ kind: S.Literal("groups"), groups: S.Array(group) }),
  S.Struct({ kind: S.Literal("ramp"), group: id, from: hex, to: hex, ids }),
  S.Struct({ kind: S.Literal("merge"), mapping: mappings }),
  S.Struct({ kind: S.Literal("palette"), value: voxelPaletteSchema, mapping: optional(mappings) }),
  S.Struct({ kind: S.Literal("remap"), select, mapping: mappings }),
  S.Struct({ kind: S.Literal("checker"), select, colors: S.Tuple([id, id]), origin: point }),
  S.Struct({ kind: S.Literal("bands"), select, axis, colors: ids }),
  S.Struct({ kind: S.Literals(["shell", "shrink"]), select, thickness: positive }),
  S.Struct({ kind: S.Literal("grow"), select, thickness: positive, ...placement }),
  S.Struct({ kind: S.Literal("clean"), select, below: positive }),
  S.Struct({ kind: S.Literal("fill"), at: point, bounds: optional(box), ...placement }),
  S.Struct({ kind: S.Literal("extrude"), ...face.fields, depth: S.Int }),
  S.Struct({ kind: S.Literal("paint"), select, color: id }),
  S.Struct({ kind: S.Literal("cut"), select }),
  S.Struct({
    kind: S.Literal("split"),
    part: id,
    select: optional(select),
    axis,
    cuts: S.Array(coordinate).check(S.isBetweenLength(1, 255)),
    pieces: ids.check(S.isBetweenLength(2, 256)),
    crease: optional(S.Boolean),
  }),
  S.Struct({ kind: S.Literal("intersect"), select, shape }),
  S.Struct({ kind: S.Literal("moveSelection"), select, by: point, copy: optional(S.Boolean) }),
  S.Struct({
    kind: S.Literal("rotateSelection"),
    select,
    axis,
    turns: S.Int,
    pivot: corner,
    copy: optional(S.Boolean),
  }),
  S.Struct({
    kind: S.Literal("reflectSelection"),
    select,
    axis,
    plane: S.Finite,
    copy: optional(S.Boolean),
  }),
  S.Struct({
    kind: S.Literal("stamp"),
    part: id,
    stamp,
    at: point,
    basis: optional(point),
    ...pattern,
  }),
  S.Struct({
    kind: S.Literal("brush"),
    part: id,
    action: S.Literals(["add", "paint", "cut"]),
    color: optional(id),
    shape,
    ...pattern,
  }),
]);
export const voxelEditSchema = S.Struct({
  changes: S.Array(voxelChangeSchema).check(S.isBetweenLength(1, 4096)),
  guards: optional(guards),
});
export type VoxelPoint = readonly [number, number, number];
export type VoxelBox = typeof box.Type;
export type VoxelAxis = typeof axis.Type;
export type VoxelRun = typeof run.Type;
export type VoxelShape = typeof shape.Type;
export type VoxelOperation = typeof operation.Type;
export type VoxelCrease = typeof crease.Type;
export type VoxelPart = Omit<typeof part.Type, "ops"> & { readonly ops: readonly VoxelOperation[] };
export type VoxelProfile = typeof voxelProfileSchema.Type;
export type VoxelSwatch = typeof swatch.Type;
export type VoxelPalette = typeof voxelPaletteSchema.Type;
export type VoxelDocument = Omit<
  typeof voxelDocumentSchema.Type,
  "parts" | "delivery" | "palette"
> & {
  readonly parts: Record<string, VoxelPart>;
  readonly palette: Record<string, VoxelSwatch>;
  readonly delivery: VoxelProfile;
};
export type VoxelChange = typeof voxelChangeSchema.Type;
export type VoxelEdit = typeof voxelEditSchema.Type;
export type VoxelGuards = typeof guards.Type;
export type VoxelSelector = typeof selector.Type;
export type VoxelStamp = typeof stamp.Type;
export type VoxelRef = { readonly part: string; readonly id: string };
export interface VoxelGrid {
  readonly doc: VoxelDocument;
  readonly cells: Uint8Array;
  readonly owners: Uint16Array;
  readonly writers: Uint16Array;
  readonly swatches: readonly string[];
  readonly operations: readonly VoxelRef[];
}
