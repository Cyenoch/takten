import { commandCall, explainInput } from "@takten/session";
import { voxelProfileSchema, voxelDocumentSchema, voxelSelectorSchema } from "@takten/voxel";
import { Effect, Schema as S } from "effect";
import { modelViews } from "../evidence/frame";

const optional = S.optionalKey;
const id = S.NonEmptyString;
const ids = S.Array(id);
const project = {
  source: optional(
    S.Literals(["session", "disk"]).annotate({
      description: "Defaults to the open Editor, otherwise disk.",
    }),
  ),
  expectedRevision: explainInput.fields.expectedRevision,
};
const query = {
  ...project,
  action: optional(
    id.annotate({ description: "Filter schema by edit action, e.g. move or setKey." }),
  ),
  ids: optional(ids),
  fields: optional(ids),
  limit: explainInput.fields.limit,
  cursor: explainInput.fields.cursor,
};
const destination = {
  ...project,
  expectedRevision: id,
  expectedCandidateHash: optional(id),
  name: id
    .check(S.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/))
    .annotate({ description: "Artifact basename, up to 64 characters." }),
};
const point = S.Tuple([S.Int, S.Int, S.Int]);
const vector = S.Tuple([S.Finite, S.Finite, S.Finite]);
const pixel = S.Tuple([S.Int, S.Int]);
const view = S.Literals(modelViews);
const stage = S.Literals(["base", "source", "delivery"]);
const dimension = S.Int.check(S.isBetween({ minimum: 1, maximum: 1024 }));
const padding = S.Finite.check(S.isGreaterThanOrEqualTo(0), S.isLessThan(0.5));
const frame = {
  width: optional(dimension),
  height: optional(dimension),
  padding: optional(padding),
};
const projection = {
  ...frame,
  pass: optional(S.Literals(["albedo", "shaded", "silhouette", "depth", "part"])),
};
const descriptor = S.Struct({
  view,
  width: dimension,
  height: dimension,
  padding,
  center: vector,
  right: vector,
  up: vector,
  towardCamera: vector,
  pixelsPerMeter: S.Finite,
  crop: S.Struct({ min: pixel, max: pixel }),
  depth: S.Struct({
    units: S.Literal("m"),
    range: S.Tuple([S.Finite, S.Finite]),
    miss: S.Literal(0),
  }),
});
const voxelInspect = S.Struct({
  ...query,
  file: optional(id),
  topic: optional(
    S.Literals([
      "schema",
      "summary",
      "parts",
      "operations",
      "palette",
      "cell",
      "slice",
      "selection",
      "contacts",
      "components",
      "cavities",
      "symmetry",
      "cost",
    ]),
  ),
  bounds: optional(S.Struct({ min: point, max: point })),
  select: optional(voxelSelectorSchema),
  at: optional(point),
  axis: optional(S.Literals(["x", "y", "z"])),
  coordinate: optional(S.Int),
});
const voxelPreview = S.Struct({
  ...project,
  ...projection,
  file: optional(id),
  document: optional(voxelDocumentSchema),
  command: optional(S.Struct({ name: S.Literal("voxel.edit"), input: S.JsonObject })),
  stamp: optional(
    S.Struct({
      file: id,
      select: voxelSelectorSchema,
      anchor: point,
      part: id,
      at: point,
      basis: optional(point),
      mapping: optional(S.Record(id, id)),
      repeat: optional(S.Struct({ count: point, stride: point })),
    }),
  ),
  profile: optional(voxelProfileSchema),
  stage: optional(stage),
  views: optional(S.Array(view).check(S.isMinLength(1), S.isMaxLength(4))),
  images: optional(S.Literals(["none", "sheet", "diff"])),
  pick: optional(S.Struct({ stage, frame: descriptor, pixel })),
  reference: optional(
    S.Struct({ file: id, view, scale: S.Finite.check(S.isGreaterThan(0)), offset: pixel }),
  ),
  palette: optional(
    S.Struct({
      file: id,
      maxColors: optional(S.Int.check(S.isBetween({ minimum: 2, maximum: 255 }))),
      background: optional(S.String.check(S.isPattern(/^#[0-9a-fA-F]{6}$/))),
      mapping: optional(S.Record(id, id)),
    }),
  ),
});
const voxelExport = S.Struct({
  ...destination,
  ...projection,
  file: id,
  format: S.Literals(["glb", "png", "palette-json", "palette-png"]),
  profile: optional(voxelProfileSchema),
  view: optional(view),
});
const motionSource = {
  model: optional(
    id.annotate({ description: "Asset path, e.g. models/courier.voxel or Fox.glb." }),
  ),
  file: optional(
    id.annotate({ description: "Motion document path, e.g. motions/courier.motion3d.json." }),
  ),
};
const time = S.Finite.check(S.isGreaterThanOrEqualTo(0));
const uint = S.Natural.check(S.isLessThanOrEqualTo(0xffffffff));
const motionInspect = S.Struct({
  ...query,
  ...motionSource,
  topic: optional(
    S.Literals([
      "schema",
      "summary",
      "scenes",
      "joints",
      "targets",
      "bindings",
      "sockets",
      "clips",
      "tracks",
      "keys",
      "users",
      "markers",
      "layers",
    ]),
  ),
  parent: optional(id),
  label: optional(id),
  clip: optional(id),
  target: optional(id),
  socket: optional(id),
  from: optional(time),
  to: optional(time),
  layer: optional(id),
  step: optional(
    uint.annotate({ description: "Inspect active layers at this completed simulation step." }),
  ),
  run: optional(id.annotate({ description: "MCP run_start handle. Reads the current step." })),
  recording: optional(
    id
      .check(S.isMaxLength(4096))
      .annotate({ description: "Replay at step. MCP paths are project-relative." }),
  ),
  seed: optional(uint),
  scene: optional(id),
});
const motionPreview = S.Struct({
  ...project,
  ...motionSource,
  ...frame,
  commands: optional(S.Array(commandCall).check(S.isMinLength(1))),
  copy: optional(
    S.Struct({
      model: id,
      selector: id,
      scene: id,
      name: id,
      targets: optional(ids),
      mapping: optional(S.Record(id, id)),
    }).annotate({
      description:
        "Copy a supplied or authored take into clip. Returns commands guarded by the reviewed model and motion digests.",
    }),
  ),
  clip: optional(id),
  times: optional(S.Array(time).check(S.isMinLength(1), S.isMaxLength(100))),
  targets: optional(ids),
  cursor: explainInput.fields.cursor,
  sockets: optional(ids),
  from: optional(time),
  to: optional(time),
  rate: optional(S.Finite.check(S.isGreaterThan(0))),
  contacts: optional(
    S.Array(
      S.Struct({
        socket: id,
        from: time,
        to: time,
        point: optional(vector),
        support: optional(id),
        normal: optional(vector),
        maxDistance: optional(time),
        rotation: optional(S.Tuple([S.Finite, S.Finite, S.Finite, S.Finite])),
      }),
    ).check(S.isMaxLength(16)),
  ),
  allowedOverlaps: optional(
    S.Array(S.Struct({ a: id, b: id, maxDepth: time }))
      .check(S.isMaxLength(64))
      .annotate({
        description:
          "Require complete delivered voxel checks at the requested frames. Permit only the listed part pairs and depths in meters. Use [] to forbid any penetration.",
      }),
  ),
  camera: optional(view),
  images: optional(S.Literals(["none", "strip"])),
});
const motionExport = S.Struct({
  ...destination,
  ...motionSource,
  format: optional(S.Literal("glb")),
});

function tool<const N extends string, T extends S.Decoder<unknown>>(
  name: N,
  description: string,
  input: T,
) {
  return {
    name,
    description,
    input,
    decode: (raw: unknown) =>
      S.decodeUnknownEffect(input)(raw, { onExcessProperty: "error" }).pipe(
        Effect.map((args: T["Type"]) => ({ name, args })),
      ),
  };
}
const placement = S.Struct({
  file: id.check(S.isPattern(/\.collision\.json$/)),
  destination: optional(S.Struct({ file: id, body: id })),
  remap: optional(S.Record(id, id)),
});
export type CollisionInput = typeof placement.Type;
const collision = S.Struct({
  ...project,
  ...placement.fields,
  file: optional(placement.fields.file),
  pivot: optional(S.Tuple([S.Finite, S.Finite])),
  recipes: optional(
    S.NonEmptyArray(placement).check(S.isMaxLength(16)).annotate({
      description:
        "Spatial recipes to review together. Use instead of file, destination, remap and pivot.",
    }),
  ),
});
const collisionSelection = S.makeFilter<typeof collision.Type>(
  ({ recipes, file, destination, remap, pivot }) => {
    if (!recipes) return !!file || { path: ["file"], issue: "Choose a collision file or recipes." };
    if (file || destination || remap || pivot)
      return "Use recipes or a single file with its placement inputs.";
    const files = new Set<string>();
    for (const [index, item] of recipes.entries()) {
      if (files.has(item.file))
        return {
          path: ["recipes", index, "file"],
          issue: "Duplicate collision recipe: " + item.file,
        };
      files.add(item.file);
    }
    return true;
  },
);
const inspectCollision = S.Struct({
  ...collision.fields,
  focus: optional(
    placement.fields.file.annotate({ description: "Show rows for this selected recipe." }),
  ),
  limit: query.limit,
  cursor: query.cursor,
  topic: optional(S.Literals(["parts", "sources", "uses", "geometry"])),
  part: optional(id),
}).check(collisionSelection);
const positive = S.Finite.check(S.isGreaterThan(0));
const unitPair = S.Tuple([S.Finite, S.Finite]);
const matrix4 = S.Array(S.Finite).check(S.isMinLength(16), S.isMaxLength(16));
const plant = S.Struct({
  socket: id,
  support: id,
  from: S.Natural,
  to: S.Natural,
  normal: optional(vector),
  axis: optional(vector),
  trialTravel: optional(S.Finite),
  condition: S.Literals(["straight", "turn", "collision", "interrupted", "uncertain", "unknown"]),
  tolerance: time,
  motion: optional(
    S.Array(
      S.Struct({ actor: matrix4, supportMatrix: matrix4, occluded: optional(S.Boolean) }),
    ).check(S.isMaxLength(1024)),
  ),
});
const traceSubject = S.Struct({ entity: uint, world: S.Literals(["game", "presentation"]) });
const spriteBake = S.Struct({
  ...project,
  ...motionSource,
  name: destination.name,
  placement: optional(
    S.Struct({ file: id, actor: id, attachments: S.Array(id).check(S.isMaxLength(32)) }),
  ),
  recipe: S.Struct({
    actions: S.Array(
      S.Struct({
        id,
        contacts: optional(S.Array(plant).check(S.isMaxLength(16))),
        samples: S.Int.check(S.isBetween({ minimum: 1, maximum: 1024 })),
        loop: S.Boolean,
        terminalHold: optional(positive),
        rootMotion: optional(
          S.Struct({
            node: id,
            x: optional(S.Boolean),
            y: optional(S.Boolean),
            z: optional(S.Boolean),
            yaw: optional(S.Boolean),
          }),
        ),
      }),
    ).check(S.isMinLength(1), S.isMaxLength(32)),
    headings: S.Array(S.Finite.check(S.isBetween({ minimum: -360, maximum: 360 }))).check(
      S.isMinLength(1),
      S.isMaxLength(64),
    ),
    camera: view,
    width: dimension,
    height: dimension,
    padding: time,
    outline: optional(S.Natural),
    stepRate: optional(positive),
    pivot: optional(vector),
    lock: optional(S.Struct({ pixelsPerMeter: positive, anchor: unitPair })),
  }),
  view: optional(S.Literals(["source", "sprite", "previous"])),
  replay: optional(
    S.Struct({
      file: id,
      ...traceSubject.fields,
      support: S.Union([S.Literal("fixed"), traceSubject]),
      contact: S.Natural,
      start: optional(S.Natural),
    }),
  ),
  contactPage: optional(S.Struct({ index: S.Natural, start: S.Natural })),
  start: optional(S.Natural),
  limit: optional(S.Int.check(S.isBetween({ minimum: 1, maximum: 4 }))),
  cursor: query.cursor,
  budget: optional(
    S.Struct({ pixels: optional(uint), work: optional(uint), bytes: optional(uint) }),
  ),
  publish: optional(S.Struct({ candidateHash: id, previous: S.NullOr(id) })),
});
export const modelTools = [
  tool(
    "motion.bake",
    "Preview directional sprite frames by model or motion file. Use stable action IDs and headings in degrees. To publish the complete reviewed set, include expectedRevision and publish { candidateHash, previous }.",
    spriteBake,
  ),
  tool(
    "collision.inspect",
    "Inspect parts, sources, uses or geometry for file or recipes. Use focus to page through one recipe in a set.",
    inspectCollision,
  ),
  tool(
    "collision.preview",
    "Review file or up to 16 spatial recipes together. Each uses its saved placement or a destination with file and body.",
    inspectCollision,
  ),
  tool(
    "collision.accept",
    "Apply the reviewed file or recipes in one edit at expectedRevision and expectedCandidateHash.",
    S.Struct({ ...collision.fields, expectedRevision: id, expectedCandidateHash: id }).check(
      collisionSelection,
    ),
  ),
  tool(
    "voxel.inspect",
    "Inspect a voxel file, parts, operations, cells, contacts or measured cost. Use topic schema for project capabilities, actions and an example.",
    voxelInspect,
  ),
  tool(
    "voxel.preview",
    "Preview exactly one of file, document or a voxel.edit command. Compare source and delivery, pick a pixel, or inspect a palette. Images default to none.",
    voxelPreview,
  ),
  tool(
    "voxel.export",
    "Export a reviewed voxel file as GLB, view PNG or palette. Bind to expectedRevision and optionally expectedCandidateHash.",
    voxelExport,
  ),
  tool(
    "motion.inspect",
    "Inspect model targets, hierarchy, sockets, curves and gameplay users. Use topic schema for actions. For layers, supply model and step, run, or recording with step to sample active playback. Omit playback inputs for authored layers.",
    motionInspect,
  ),
  tool(
    "motion.preview",
    "Preview a model, motion file or edit batch, compare sampled poses in meters and seconds, and optionally request a frame strip.",
    motionPreview,
  ),
  tool(
    "motion.export",
    "Export the selected model and its animation as a self-contained GLB at expectedRevision.",
    motionExport,
  ),
] as const;
export type ModelTool = (typeof modelTools)[number];
export type ModelRequest = Effect.Success<ReturnType<ModelTool["decode"]>>;
export type Args<N extends ModelTool["name"]> = Extract<ModelRequest, { name: N }>["args"];
