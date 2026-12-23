import { relative } from "node:path";
import { selectVfxProfile, vfxDuration } from "@takten/animation/vfx";
import { DataReader } from "@takten/assets";
import { BuildServiceKey, validateSpatialBake, type ProjectSnapshot } from "@takten/build";
import { codeUses, commandsFingerprint } from "@takten/commands";
import {
  bakeApproval,
  bakeDestination,
  ProjectFiles,
  stageBake,
  type BakePublication,
  type BakeReceipt,
} from "@takten/session";
import { sha256Hex } from "@takten/tools-host";
import { Effect, Schema, type Scope } from "effect";
import { inspectVfxFrames, vfxInspectionSchema } from "./vfxInspection";
import { orthographicCamera } from "./vfxFraming";

const dimension = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1024 }));
const { seed, quality, target, trace, camera } = vfxInspectionSchema.fields;
const settings = Schema.Struct({
  file: Schema.String.check(Schema.isPattern(/\.vfx\.json$/)).annotate({
    description: "Project-relative composition path",
  }),
  layers: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  width: dimension,
  height: dimension,
  seed,
  quality,
  target,
  trace,
  camera,
  start: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
  duration: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(10)),
  fps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
  maxPageSize: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 2048 })),
  ),
  maxPages: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }))),
  compareAt: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 10 }))),
});
export const vfxBakeRequest = Schema.Struct({
  ...settings.fields,
  source: Schema.optionalKey(Schema.Literals(["disk", "session"])),
  expectedRevision: Schema.optionalKey(Schema.NonEmptyString),
  accept: Schema.optionalKey(bakeApproval),
});
export type VfxBakeRequest = typeof vfxBakeRequest.Type;

const preview = Effect.fn("Vfx.bake.preview")(function* (
  root: string,
  snapshot: ProjectSnapshot,
  recipe: typeof settings.Type,
  requestHash: string,
  verify: (revision: string) => Effect.Effect<unknown, unknown>,
) {
  const { file, layers, width, height, seed, quality, start, duration, fps } = recipe;
  const { checkFrameBudget, packVfxFrames } = yield* Effect.promise(
    () => import("@takten/media/vfx-bake"),
  );
  const count = Math.ceil(duration * fps);
  const times = Array.from({ length: count }, (_, index) => start + index / fps).filter(
    (time) => time < start + duration,
  );
  const readbackBytes = yield* Effect.try({
    try: () => checkFrameBudget({ times, width, height }),
    catch: (cause) => cause,
  });
  const project = yield* snapshot.host.project.current;
  const build = yield* snapshot.host.service(BuildServiceKey);
  const generated = yield* build.generate();
  const effect = [...generated.effects.values()].find((effect) => effect.file === file);
  if (!effect) return yield* Effect.fail(new Error(file + ": expected a registered composition"));
  const { doc } = effect;
  const { slot, manifest, previous } = yield* Effect.try({
    try: () => bakeDestination(root, file, layers),
    catch: (cause) => cause,
  });
  const camera = doc.space === "spatial" ? (recipe.camera ?? orthographicCamera()) : undefined;
  const compareAt = recipe.compareAt ?? start + duration / 2;
  const compareIndex = Math.min(times.length - 1, Math.floor((compareAt - start) * fps + 1e-9));
  const profile = yield* Effect.try({
    try: () => {
      if (
        start + duration > (doc.lifetime ? 10 : vfxDuration(doc)) + 1e-9 ||
        compareAt < start ||
        compareAt >= start + duration
      )
        throw new Error(file + ": invalid capture interval or comparison time");
      if (new Set(layers).size !== layers.length) throw new Error(file + ": duplicate bake layer");
      if (!camera && recipe.camera) throw new Error(file + ": spatial camera on a planar effect");
      return selectVfxProfile(
        doc,
        file,
        quality,
        doc.space === "spatial" && recipe.target === "webgpu",
      );
    },
    catch: (cause) => cause,
  });
  const assetsDir = relative(project.root, project.assetsDir).replaceAll("\\", "/");
  const capture = yield* inspectVfxFrames(
    snapshot,
    {
      file,
      width,
      height,
      seed,
      quality,
      times,
      layers,
      target: recipe.target,
      trace: recipe.trace,
      transparent: true,
      rendered: true,
      ...(camera && { camera }),
    },
    generated,
  );
  const { contributions, bakeable } = capture.capabilities;
  for (const id of layers) {
    if (!capture.coverage.layers.includes(id))
      return yield* Effect.fail(new Error(file + "#" + id + ": " + capture.frames[0]!.omitted[id]));
    if (doc.space === "planar" && contributions.includes(id) && !bakeable.includes(id))
      return yield* Effect.fail(new Error(file + "#" + id + ": requires its live subject"));
  }
  const paths = new Set([
    file,
    ...[...effect.dependencies, ...capture.sources].map((asset) => assetsDir + "/" + asset),
    ...generated.authoringSources,
    ...(capture.sourceRevisions.length ? capture.projectInputs : []),
  ]);
  const { inputs, consumers } = yield* Effect.tryPromise({
    try: async () => {
      const disk = await ProjectFiles.open(project.root);
      const inputs = Object.fromEntries(
        [...paths].sort().map((path) => {
          const digest = disk.digest(path);
          if (!digest) throw new Error(file + ": missing input " + path);
          return [path, digest];
        }),
      );
      const code = disk
        .list([".ts", ".tsx", ".js", ".jsx", ".scene", ".prefab"])
        .map((file) => ({ file, text: disk.read(file) ?? "" }));
      const users = new Set(
        codeUses(code, file, { assetsDir, isFolder: false }).map((use) => use.file),
      );
      for (const ref of generated.namedByData)
        if (assetsDir + "/" + ref.asset === file) users.add(ref.file);
      return { inputs, consumers: [...users].sort() };
    },
    catch: (cause) => cause,
  });
  const { source, revision } = snapshot.receipt;
  const metadata = {
    recipe: camera ? { ...recipe, camera } : recipe,
    tool: "takten-vfx-bake/1",
    backend: capture.capabilities.backend,
    contributors: capture.coverage.layers,
    bakeable,
    color: "srgb",
    alpha: "straight",
    camera: camera ?? { zoom: 1 },
    viewing: "fixed",
    pivot: [width / 2, height / 2],
    trace: {
      ...recipe.trace,
      ...((recipe.trace?.sourceRevisions || capture.sourceRevisions.length) && {
        sourceRevisions: capture.sourceRevisions,
      }),
    },
    liveInputs: Object.keys(doc.events ?? {}),
    liveLayers: [...doc.layers.map((layer) => layer.id), ...contributions].filter(
      (id) => !layers.includes(id),
    ),
    fallbacks: Object.fromEntries(profile.fallbacks),
    snapshot: snapshot.receipt,
  };
  if (doc.space === "spatial")
    yield* Effect.try({
      try: () =>
        validateSpatialBake(
          new DataReader(metadata, file + "#" + layers.join(",")),
          doc,
          times.length,
        ),
      catch: (cause) => cause,
    });
  const { sequence, comparison, pageCount, bytes } = yield* Effect.tryPromise({
    try: (signal) =>
      packVfxFrames(
        capture.frames,
        {
          times,
          width,
          height,
          compareIndex,
          maxPageSize: recipe.maxPageSize ?? 2048,
          maxPages: recipe.maxPages ?? 4,
        },
        signal,
      ),
    catch: (cause) => cause,
  });
  yield* verify(revision);
  const staged = yield* Effect.tryPromise({
    try: (signal) =>
      stageBake(
        root,
        { slot, previous, inputs, source, revision, requestHash },
        { ...sequence, ...metadata },
        signal,
      ),
    catch: (cause) => cause,
  });
  const frame = capture.frames[compareIndex]!;
  return {
    status: "review" as const,
    source,
    revision,
    manifest,
    slot,
    previous,
    ...staged,
    inputs,
    consumers,
    times,
    readbackBytes,
    limits: capture.capabilities.limits,
    costs: frame.sample.costs.filter((cost) => layers.includes(cost.id)),
    outputs:
      frame.cost.spatial?.particleOutputs?.layers.filter(
        (item) => item.emitter && layers.includes(item.emitter),
      ) ?? [],
    bytes,
    pageCount,
    comparison,
    ...metadata,
  };
});

export const runVfxBake = Effect.fn("Vfx.bake")(function* (
  root: string,
  input: VfxBakeRequest,
  selection: {
    source: "session" | "disk";
    snapshot: Effect.Effect<ProjectSnapshot, unknown, Scope.Scope>;
    verify: (revision: string) => Effect.Effect<unknown, unknown>;
    publish: (request: BakePublication) => Effect.Effect<BakeReceipt, unknown>;
  },
) {
  const { accept, expectedRevision, source = selection.source, ...recipe } = input;
  if (source !== selection.source)
    return yield* Effect.fail(new Error("vfx-bake: project source changed"));
  const requestHash = sha256Hex(commandsFingerprint([{ name: "vfx.bake", input: recipe }]));
  if (accept) {
    if (expectedRevision !== undefined && expectedRevision !== accept.expectedRevision)
      return yield* Effect.fail(new Error("vfx-bake: conflicting revisions"));
    const receipt = yield* selection.publish({ ...accept, source, requestHash });
    return { status: "published" as const, ...receipt };
  }
  const snapshot = yield* selection.snapshot;
  return yield* preview(root, snapshot, recipe, requestHash, selection.verify);
}, Effect.scoped);

export type VfxBakeResult = Effect.Success<ReturnType<typeof runVfxBake>>;
