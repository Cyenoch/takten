import { relative } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  bundleCode,
  editorAuthoringSource,
  isProjectInput,
  scanAssets,
  type GeneratedDocuments,
  type ProjectSnapshot,
} from "@takten/build";
import { openWebView, sha256Hex, stableJson } from "@takten/tools-host";
import { Effect, Schema } from "effect";
import type { VfxInspection, VfxSample } from "@takten/animation/vfx";
import type {
  RenderApi,
  RenderStats,
  RenderFrameDiagnostic,
  RenderDiagnosticSummary,
  effectLimits,
} from "@takten/render";

type Particle = NonNullable<ReturnType<VfxInspection["particle"]>>;
export interface VfxFrame {
  time: number;
  rendered: boolean;
  layers: string[];
  omitted: Record<string, string>;
  png?: string;
  sample: VfxSample;
  cost: {
    cpuMs: number;
    stats: RenderStats;
    backend: RenderApi["backend"];
    deviceGeneration: number;
    quality: RenderApi["quality"];
    gpuMs: number | null;
    overdraw: null;
    shared?: RenderDiagnosticSummary;
    spatial?: RenderFrameDiagnostic["spatial"];
    planar?: RenderFrameDiagnostic["planar"];
    passes?: RenderFrameDiagnostic["passes"];
  };
  particle?: Particle | { state: "expired" | "absent" };
}
export interface VfxReport {
  sourceRevisions: VfxInspection["sourceRevisions"];
  frames: VfxFrame[];
  trajectory: { time: number; position: Particle["position"] }[];
  coverage: { samples: number; rendered: number; layers: string[] };
  capabilities: {
    backend: RenderApi["backend"];
    device: { host: string; renderer: string | null };
    particleLimit: number;
    limits: (typeof effectLimits)[keyof typeof effectLimits];
    hitTest: boolean;
    contributions: readonly string[];
    bakeable: readonly string[];
  };
  unavailable: string[];
}

const point = Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite]);
const time = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 10 }));
const index = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const values = Schema.Record(
  Schema.String,
  Schema.Union([
    Schema.Finite,
    Schema.Boolean,
    Schema.String,
    Schema.Array(Schema.Finite).check(Schema.isMaxLength(4)),
  ]),
);
export const vfxCameraSchema = Schema.Union([
  Schema.Struct({
    position: point,
    target: point,
    fov: Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 179 })),
  }),
  Schema.Struct({
    position: point,
    target: point,
    orthographicHeight: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
]);
export const vfxTraceSchema = Schema.Struct({
  sourceRevisions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        origin: time,
        layer: Schema.NonEmptyString,
        copy: index,
        names: Schema.Array(Schema.NonEmptyString),
        ticks: Schema.Array(Schema.Array(Schema.NonEmptyString)).check(
          Schema.isBetweenLength(1, 601),
        ),
      }),
    ),
  ),
  parameters: Schema.optionalKey(values),
  anchors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        time,
        position: point,
        rotation: Schema.optionalKey(
          Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite, Schema.Finite]),
        ),
      }),
    ).check(Schema.isMaxLength(128)),
  ),
  events: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        time,
        name: Schema.NonEmptyString,
        key: Schema.Union([Schema.Int, Schema.NonEmptyString]),
        step: index,
        occurrence: index,
        values,
        point: Schema.optionalKey(point),
      }),
    ).check(Schema.isMaxLength(128)),
  ),
});
const dimension = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2048 }));
export const vfxInspectionSchema = Schema.Struct({
  file: Schema.NonEmptyString,
  width: dimension,
  height: dimension,
  seed: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff })),
  quality: Schema.Literals(["low", "medium", "high"]),
  target: Schema.optionalKey(Schema.Literals(["webgl2", "webgpu"])),
  times: Schema.Array(time).check(Schema.isBetweenLength(1, 120)),
  camera: Schema.optionalKey(vfxCameraSchema),
  trace: Schema.optionalKey(vfxTraceSchema),
  particle: Schema.optionalKey(
    Schema.Struct({ layer: Schema.NonEmptyString, copy: index, cycle: index, id: index }),
  ),
  layers: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(64))),
  rendered: Schema.optionalKey(Schema.Boolean),
  transparent: Schema.optionalKey(Schema.Boolean),
  maxOutputBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 48 * 1024 * 1024 })),
  ),
});
export type VfxRequest = typeof vfxInspectionSchema.Type;

/** Prepare the same isolated presentation stage as the editor against one pinned input tree. */
export const inspectVfxFrames = Effect.fn("Vfx.inspectFrames")(function* (
  snapshot: ProjectSnapshot,
  request: VfxRequest,
  generated?: GeneratedDocuments,
) {
  const { host, receipt } = snapshot;
  const project = yield* host.project.current;
  const input = JSON.stringify(request);
  const { width, height, times, target = "webgl2", camera } = request;
  const readbackBytes = request.rendered ? width * height * 4 * times.length : 0;
  const fail = (reason: string) =>
    Effect.fail(new Error("[vfx.inspect] incomplete evidence: " + reason));
  if (Buffer.byteLength(input) > 256 * 1024) return yield* fail("trace input exceeds 256 KiB");
  if (readbackBytes > 32 * 1024 * 1024) return yield* fail("readback exceeds 32 MiB");
  if (times.some((time, i) => i > 0 && time < times[i - 1]!))
    return yield* fail("request sample times in ascending order");
  if (camera && camera.position.every((x, i) => x === camera.target[i]))
    return yield* fail("camera must face a distinct target");
  const assets = yield* host.service(AssetsServiceKey);
  const build = yield* host.service(BuildServiceKey);
  const files = yield* Effect.try({ try: () => scanAssets(project), catch: (cause) => cause });
  const selected = files.find(
    (asset) => relative(project.root, asset.file).replaceAll("\\", "/") === request.file,
  );
  if (!selected?.path.endsWith(".vfx.json")) return yield* fail("unknown effect " + request.file);
  const documents = generated ?? (yield* build.generate());
  const modules = new Map(documents.modules);
  const composition = documents.effects.get(selected.path);
  const bundle = yield* Effect.tryPromise({
    try: async () => {
      modules.set("editorAuthoring", editorAuthoringSource(project));
      const configuration = composition?.doc.layers.some(({ source }) => "program" in source)
        ? `import * as game from ${JSON.stringify(project.entry)};
           import {navigation3D} from "@project/documents";
           const project = {game, navigation3D, tables: ${!!project.config.tables}};`
        : "const project = {};";
      const entry = `import {capture} from ${JSON.stringify(Bun.resolveSync("./plugins/particles/vfxCapture", import.meta.dir))};
        import {particleEffects,vfxSubjects} from "@project/editorAuthoring";
        ${configuration}
        globalThis.inspectFrames=(request)=>capture(request,${JSON.stringify(selected.path)},${JSON.stringify(files.map((f) => f.path))},particleEffects,vfxSubjects,project);`;
      return bundleCode(project, "web-dev", entry, {
        modules,
        toolModules: new Set(["editorAuthoring"]),
        graphics3D: true,
        transform3D: true,
        webGPU: target === "webgpu",
      });
    },
    catch: (cause) => cause,
  });
  const code = new Map(bundle.files.map((file) => [file.path.replace(/^\.\//, ""), file]));
  const dependencies = new Set<string>();
  const names = new Set(files.map((f) => f.path));
  yield* host.server.route(
    "/*",
    async (_request, path) => {
      if (!path)
        return new Response('<!doctype html><body style="margin:0"></body>', {
          headers: { "Content-Type": "text/html" },
        });
      if (path.startsWith("code/")) {
        const file = code.get(path.slice(5));
        if (file) return new Response(file, { headers: { "Content-Type": "text/javascript" } });
      }
      if (path.startsWith("assets/") && names.has(path.slice(7))) {
        const name = path.slice(7);
        const data = await assets.read(project, name);
        if (data) {
          dependencies.add(name);
          return new Response(data);
        }
      }
      return new Response(null, { status: 404 });
    },
    "vfx-inspection",
  );
  const server = yield* host.server.listen({ port: 0, hostname: "localhost" });
  const view = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => openWebView({ width, height }), catch: (cause) => cause }),
    (v) => Effect.sync(() => v.close()),
  );
  const report = yield* Effect.tryPromise({
    try: async () => {
      await view.navigate(server.url);
      const name = bundle.entry.path.replace(/^\.\//, "");
      const answer = await view.evaluate(
        `import(${JSON.stringify("/code/" + name)}).then(()=>globalThis.inspectFrames(JSON.parse(${JSON.stringify(input)}))).then(JSON.stringify).catch(e=>JSON.stringify({error:String(e),stack:e.stack}))`,
      );
      const result = JSON.parse(String(answer)) as VfxReport | { error: string; stack: string };
      if ("error" in result) throw new Error(result.error + " " + result.stack);
      return result;
    },
    catch: (cause) =>
      new Error("[vfx.inspect] incomplete " + target + " evidence: " + String(cause)),
  }).pipe(Effect.timeout("30 seconds"));
  const digest = sha256Hex(stableJson([receipt, request, report.sourceRevisions]));
  const result = {
    ...receipt,
    digest,
    request,
    readbackBytes,
    sources: [...dependencies].sort(),
    projectInputs: bundle.inputs
      .map((path) => relative(project.root, path).replaceAll("\\", "/"))
      .filter(isProjectInput)
      .sort(),
    ...report,
    frames: report.frames.map((frame) => ({
      ...frame,
      revision: receipt.revision,
      digest,
      target,
    })),
  };
  if (Buffer.byteLength(JSON.stringify(result)) > (request.maxOutputBytes ?? 48 * 1024 * 1024))
    return yield* fail("output byte limit exceeded");
  return result;
}, Effect.scoped);
