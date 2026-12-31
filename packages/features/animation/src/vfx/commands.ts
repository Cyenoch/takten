import { DataError } from "@takten/assets";
import {
  CommandError,
  defineCommand,
  dataEqual,
  getData,
  type Command,
  type DataRoot,
  type ProjectView,
  type DependencyImpact,
} from "@takten/commands";
import { jsonPointer } from "@takten/scene";
import { Record as R, Schema as S } from "effect";
import { compileVfxVariants } from "./graphs";
import {
  stages,
  VFX_LIBRARY_SUFFIX,
  vfxAssets,
  type VfxLibrary,
  type VfxEmitter,
  type VfxGraph,
} from "./library";
import { VFX_SHADER_NODES, vfxNodePorts, vfxShaderTypes } from "./shader";
import { VFX_SUFFIX, type VfxDoc } from "./types";

const id = S.NonEmptyString.check(S.isMaxLength(64));
const optional = S.optionalKey;
const positive = S.Int.check(S.isBetween({ minimum: 1, maximum: 65536 }));
const gridSize = S.Int.check(S.isBetween({ minimum: 1, maximum: 1024 }));
const natural = S.Finite.check(S.isGreaterThanOrEqualTo(0));
const value = S.Union([S.Finite, S.Boolean, S.String, S.Array(S.Finite)]);
const input = S.Struct({
  type: S.Literals(["number", "boolean", "color", "vec2", "vec3", "vec4"]),
  default: value,
  min: optional(S.Finite),
  max: optional(S.Finite),
});
const use = S.Struct({
  id,
  library: optional(S.String),
  overrides: optional(S.Record(id, S.Union([value, S.Struct({ input: id })]))),
});
const port = S.Struct({ node: id, port: S.Literal("value") });
const layout = optional(S.Struct({ x: S.Finite, y: S.Finite }));
function shaderPorts<T extends Record<string, string>>(inputs: T) {
  return R.map<keyof T & string, string, typeof port>(inputs, () => port);
}
function shaderNode<Op extends keyof typeof VFX_SHADER_NODES>(op: Op) {
  const fields = shaderPorts<(typeof VFX_SHADER_NODES)[Op]["inputs"]>(VFX_SHADER_NODES[op].inputs);
  return S.Struct({ op: S.Literal(op), ...fields, layout });
}
const node = S.Union([
  S.Struct({ op: S.Literal("constant"), value: S.Union([S.Finite, S.Array(S.Finite)]), layout }),
  S.Struct({ op: S.Literal("input"), input: id, layout }),
  S.Struct({ op: S.Literal("attribute"), attribute: id, layout }),
  S.Struct({ op: S.Literal("curve"), curve: S.String, at: port, layout }),
  S.Struct({ op: S.Literal("call"), graph: use, layout }),
  S.Struct({ op: S.Literal("normalize"), vector: port, layout }),
  S.Struct({ op: S.Literal("parameter"), name: id, layout }),
  S.Struct({ op: S.Literal("event"), event: id, slot: S.Int, field: id, layout }),
  S.Struct({ op: S.Literal("swizzle"), vector: port, channels: id, layout }),
  shaderNode("wave"),
  shaderNode("noise"),
  shaderNode("viewAngle"),
  shaderNode("texture"),
  shaderNode("source"),
  shaderNode("outline"),
  shaderNode("refraction"),
  shaderNode("depthFade"),
  shaderNode("uvFlow"),
  shaderNode("polar"),
  shaderNode("mask"),
  shaderNode("dissolve"),
  shaderNode("gradient"),
  shaderNode("emissive"),
  shaderNode("alpha"),
  shaderNode("sin"),
  shaderNode("abs"),
  shaderNode("saturate"),
  S.Struct({
    op: S.Literals(["add", "subtract", "multiply", "cross", "dot"]),
    left: port,
    right: port,
    layout,
  }),
]);
const header = { id, enabled: optional(S.Boolean) };
const vector = S.Struct({ x: S.Finite, y: S.Finite, z: S.Finite });
const assignment = S.Struct({ ...header, write: id, unit: optional(id), graph: use });
const entry = S.Union([
  assignment,
  S.Struct({ ...header, include: use }),
  S.Struct({ ...header, op: S.Literals(["drag", "orbit"]), rate: S.Finite }),
  S.Struct({ ...header, op: S.Literals(["curl", "attract"]), strength: S.Finite }),
  S.Struct({ ...header, op: S.Literal("gravity"), acceleration: vector }),
  S.Struct({ ...header, op: S.Literal("integrate") }),
  S.Struct({ ...header, op: S.Literal("radius"), radius: natural }),
  S.Struct({ ...header, op: S.Literal("field"), source: id }),
]);
const shape = S.Union([
  S.Struct({ kind: S.Literal("point") }),
  S.Struct({ kind: S.Literal("sphere"), radius: natural }),
  S.Struct({ kind: S.Literal("box"), halfSize: vector }),
  S.Struct({
    kind: S.Literal("cone"),
    halfAngle: S.Finite.check(S.isBetween({ minimum: 0, maximum: Math.PI })),
  }),
  S.Struct({ kind: S.Literals(["spline", "model"]), source: id }),
]);
const pass = {
  id,
  input: id,
  iterations: optional(S.Int.check(S.isBetween({ minimum: 1, maximum: 128 }))),
};
const stage = S.Literals(stages);
const space = optional(S.Literals(["local", "world"]));
const changes = S.Union([
  S.Struct({
    kind: S.Literal("emitter"),
    id,
    settings: S.Struct({
      capacity: optional(positive),
      lifetime: optional(S.Finite.check(S.isGreaterThan(0))),
      space,
      priority: optional(S.Literals(["impact", "ambient", "secondary"])),
      bursts: optional(S.Array(S.Struct({ at: natural, count: positive }))),
      rate: optional(natural),
      speed: optional(natural),
      distance: optional(natural),
      shape: optional(shape),
      transform: optional(S.NullOr(id)),
      mask: optional(id),
      inheritVelocity: optional(S.Finite),
      collision: optional(
        S.Struct({ source: id, bounce: S.Finite.check(S.isBetween({ minimum: 0, maximum: 1 })) }),
      ),
    }),
  }),
  S.Struct({
    kind: S.Literal("profile"),
    id,
    quality: S.Literals(["low", "medium", "high"]),
    rateScale: S.Finite.check(S.isBetween({ minimum: 0, maximum: 1 })),
  }),
  S.Struct({
    kind: S.Literal("graph"),
    id,
    graph: S.Literals(["behavior", "material"]),
    shader: optional(S.Literals(["planar", "spatial", "shared"])),
    space,
    nodes: S.Record(id, node),
    output: port,
    inputs: optional(S.Record(id, input)),
  }),
  S.Struct({ kind: S.Literal("node"), id, node: id, value: S.NullOr(node) }),
  S.Struct({ kind: S.Literal("connect"), id, node: id, input: id, source: port }),
  S.Struct({ kind: S.Literal("output"), id, output: port }),
  S.Struct({ kind: S.Literal("input"), id: optional(id), name: id, field: S.NullOr(input) }),
  S.Struct({
    kind: S.Literal("stack"),
    id,
    stage,
    modules: S.Array(entry).check(S.isMaxLength(128)),
  }),
  S.Struct({ kind: S.Literal("extract"), id, stage, from: id, through: id, as: id }),
  S.Struct({
    kind: S.Literal("simulation"),
    id,
    grids: S.Array(S.Struct({ id, width: gridSize, height: gridSize })),
    passes: S.Array(
      S.Union([
        S.Struct({
          ...pass,
          op: S.Literal("inject"),
          output: id,
          x: S.Int,
          y: S.Int,
          value: S.Finite,
        }),
        S.Struct({ ...pass, op: S.Literal("blur"), output: id }),
        S.Struct({ ...pass, op: S.Literal("sample"), emitter: id, write: id }),
        S.Struct({ ...pass, op: S.Literal("particles"), output: id, modules: S.Array(assignment) }),
      ]),
    ),
  }),
  S.Struct({
    kind: S.Literal("route"),
    id,
    channels: S.Record(id, positive),
    listen: S.Array(id),
    publish: S.Struct({
      birth: optional(id),
      death: optional(id),
      contact: optional(id),
      external: optional(id),
    }),
  }),
  S.Struct({ kind: S.Literal("uniform"), name: id, graph: S.NullOr(use) }),
  S.Struct({
    kind: S.Literal("renderer"),
    id,
    output: S.NullOr(
      S.Struct({
        size: S.Finite.check(S.isGreaterThan(0)),
        color: S.Int.check(S.isBetween({ minimum: 0, maximum: 0xffffff })),
        opacity: optional(S.Finite.check(S.isBetween({ minimum: 0, maximum: 1 }))),
      }),
    ),
  }),
  S.Struct({
    kind: S.Literal("execution"),
    id,
    execution: S.Literals(["cpu", "compute"]),
    fallback: optional(use),
    computeTiers: optional(S.Array(S.Literals(["low", "medium", "high"]))),
  }),
  S.Struct({
    kind: S.Literal("layer"),
    id,
    program: optional(use),
    material: optional(S.NullOr(use)),
    start: optional(natural),
    duration: optional(S.Finite.check(S.isGreaterThan(0))),
  }),
]);
export type VfxChange = typeof changes.Type;
type Owner = VfxDoc | VfxLibrary;

function replace<T>(map: Readonly<Record<string, T>> | undefined, name: string, value: T | null) {
  if (value !== null) return { ...map, [name]: value };
  const next = { ...map };
  delete next[name];
  return next;
}

function edit(doc: Owner, change: VfxChange, file: string): Owner {
  const fail = (reason: string): never => {
    throw new DataError(file, ["definitions"], reason);
  };
  const composition = () => ("layers" in doc ? doc : fail("expected a composition"));
  if (change.kind === "uniform") {
    const current = composition();
    return { ...current, uniforms: replace(current.uniforms, change.name, change.graph) };
  }
  if (change.kind === "renderer" || change.kind === "execution") {
    const current = composition();
    const layers = current.layers.slice();
    const index = layers.findIndex((layer) => layer.id === change.id);
    const layer = layers[index];
    if (!layer || !("program" in layer.source)) return fail("expected program layer " + change.id);
    const source = { ...layer.source };
    if (change.kind === "renderer") {
      if (change.output) source.output = change.output;
      else delete source.output;
    } else {
      source.execution = change.execution;
      delete source.fallbackReason;
      if (change.computeTiers) source.computeTiers = change.computeTiers;
      else delete source.computeTiers;
      if (change.fallback) source.fallback = change.fallback;
      else delete source.fallback;
    }
    layers[index] = { ...layer, source };
    return { ...current, layers };
  }
  if (change.kind === "layer") {
    const current = composition();
    const { id, program, material, start, duration } = change;
    const layers = current.layers.slice();
    const index = layers.findIndex((layer) => layer.id === id);
    const previous = layers[index];
    const source = program
      ? { ...(previous && "program" in previous.source && previous.source), program }
      : (previous?.source ?? fail("layer " + id + " needs a program"));
    const layer = {
      ...previous,
      id,
      source,
      start: start ?? previous?.start ?? 0,
      duration: duration ?? previous?.duration ?? 1,
    };
    if (material === null) delete layer.material;
    else if (material) layer.material = material;
    layers[index < 0 ? layers.length : index] = layer;
    return { ...current, layers };
  }
  if (change.kind === "input" && change.id === undefined) {
    const current = composition();
    return { ...current, parameters: replace(current.parameters, change.name, change.field) };
  }
  const id = change.id!;
  const definitions = { ...doc.definitions };
  const before = Object.hasOwn(definitions, id) ? definitions[id] : undefined;
  const store = (def: VfxEmitter | VfxGraph): Owner => ({
    ...doc,
    definitions: { ...definitions, [id]: def },
  });
  if (change.kind === "graph") {
    if (before) fail("duplicate definition " + id);
    const { graph, nodes, output, inputs, space, shader } = change;
    return store({
      kind: graph,
      ...(shader && { shader }),
      nodes,
      output,
      ...(space && { space }),
      ...(inputs && { inputs }),
    });
  }
  if (change.kind === "emitter") {
    if (before && (before.kind !== "emitter" || before.recipe))
      return fail("expected emitter " + id);
    const { transform, ...settings } = change.settings;
    const emitter = {
      capacity: 128,
      lifetime: 1,
      ...before,
      kind: "emitter" as const,
      ...settings,
    };
    if (transform === null) delete emitter.transform;
    else if (transform !== undefined) emitter.transform = transform;
    return store(emitter);
  }
  const def = before ?? fail("missing definition " + id);
  if (change.kind === "input")
    return store({ ...def, inputs: replace(def.inputs, change.name, change.field) });
  if (change.kind === "connect") {
    if (def.kind === "emitter") return fail("expected graph " + id);
    const { node, input, source } = change;
    const target = Object.hasOwn(def.nodes, node) ? def.nodes[node] : undefined;
    if (!target || !vfxNodePorts(target).some(([name]) => name === input))
      throw new DataError(file, ["definitions", id, "nodes", node, input], "unknown input port");
    return store({ ...def, nodes: replace(def.nodes, node, { ...target, [input]: source }) });
  }
  if (change.kind === "node" || change.kind === "output") {
    if (def.kind === "emitter") return fail("expected graph " + id);
    return store(
      change.kind === "output"
        ? { ...def, output: change.output }
        : { ...def, nodes: replace(def.nodes, change.node, change.value) },
    );
  }
  if (def.kind !== "emitter" || def.recipe) return fail("expected emitter stack " + id);
  switch (change.kind) {
    case "profile":
      return store({ ...def, profiles: { ...def.profiles, [change.quality]: change.rateScale } });
    case "stack":
      return store({ ...def, [change.stage]: change.modules });
    case "simulation":
      return store({ ...def, grids: change.grids, passes: change.passes });
    case "route":
      return store({
        ...def,
        channels: change.channels,
        listen: change.listen,
        publish: change.publish,
      });
    case "extract": {
      const { stage, from, through, as } = change;
      if (Object.hasOwn(definitions, as)) return fail("duplicate definition " + as);
      const stack = def[stage]?.slice() ?? [];
      const start = stack.findIndex((m) => m.id === from);
      const end = stack.findIndex((m) => m.id === through);
      if (start < 0 || end < start) return fail(id + "." + stage + ": invalid extraction range");
      const overrides = Object.fromEntries(
        Object.keys(def.inputs ?? {}).map((input) => [input, { input }]),
      );
      const extracted = stack.splice(start, end - start + 1, {
        id: as,
        include: { id: as, overrides },
      });
      definitions[as] = {
        kind: "emitter",
        capacity: def.capacity,
        lifetime: def.lifetime,
        ...(def.space && { space: def.space }),
        ...(def.inputs && { inputs: def.inputs }),
        [stage]: extracted,
      };
      return store({ ...def, [stage]: stack });
    }
  }
}

export function validateVfxEdit(
  draft: ProjectView,
  file: string,
  original: DataRoot | undefined,
  report?: (impact: DependencyImpact) => void,
) {
  const libraries = new Map<string, VfxLibrary>();
  const root = draft.assetsDir ? draft.assetsDir + "/" : "";
  for (const [path, data] of draft.data) {
    if (path.startsWith(root) && path.endsWith(VFX_LIBRARY_SUFFIX))
      libraries.set(path.slice(root.length), data as unknown as VfxLibrary);
  }
  function check(doc: Owner, owner: string) {
    try {
      // Check the entire editable canvas, including nodes outside the executable path.
      for (const [id, def] of Object.entries(doc.definitions ?? {}))
        if (def.kind === "material" && def.shader) vfxShaderTypes(def, doc, libraries, id, owner);
      if (!("layers" in doc)) return;
      const variants = compileVfxVariants(doc, owner, libraries);
      if (!report || owner === file) return;
      const definitions = new Set<string>();
      const estimated = { capacity: 0, passVisitsPerTick: 0 };
      for (const variant of variants) {
        for (const id of variant.definitions.get(file.slice(root.length)) ?? [])
          definitions.add(id);
        let capacity = 0,
          visits = 0;
        for (const layer of doc.layers) {
          const plan = variant.programs.get(layer.id);
          if (!plan) continue;
          const copies = layer.placement?.count ?? 1;
          for (const emitter of plan.emitters) capacity += copies * emitter.def.capacity;
          visits += copies * plan.maxWork;
        }
        estimated.capacity = Math.max(estimated.capacity, capacity);
        estimated.passVisitsPerTick = Math.max(estimated.passVisitsPerTick, visits);
      }
      const changed = [...definitions].filter((id) => {
        const path = ["definitions", id];
        return !dataEqual(getData(original, path), getData(draft.data.get(file), path));
      });
      if (!changed.length) return;
      report({
        kind: "changed",
        file: owner,
        dependency: file,
        definitions: changed.sort(),
        estimated,
      });
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      const path = jsonPointer(error.path.map(String));
      throw new CommandError({
        code: "INVALID_DOCUMENT",
        message: error.message,
        issues: [{ file: owner, path, message: error.reason }],
      });
    }
  }
  if (file.endsWith(VFX_SUFFIX)) {
    const doc = draft.data.get(file);
    if (doc) check(doc as unknown as VfxDoc, file);
    return;
  }
  const affected = new Set([file.slice(root.length)]);
  for (const library of affected) {
    const definition = libraries.get(library);
    if (definition) check(definition, root + library);
    for (const [name, owner] of libraries) {
      if (!affected.has(name) && vfxAssets(owner).some((ref) => ref.asset === library))
        affected.add(name);
    }
  }
  for (const [path, data] of draft.data) {
    if (!path.endsWith(VFX_SUFFIX)) continue;
    const consumer = data as unknown as VfxDoc;
    if (vfxAssets(consumer).some((ref) => affected.has(ref.asset))) check(consumer, path);
  }
}

export const editVfx: Command = defineCommand(
  "vfx.edit",
  "Edits one composition or library atomically. Use stable IDs. Libraries own shared definitions and overrides belong to each use. Motion runs in update, material graphs in render. Velocity is m/s, position m, times s and angles rad. CPU passes cost iterations × cells or particle capacity, up to 4194304 visits per tick. Program output draws a planar quad (game units) or spatial billboard (m) with size, RGB (0–16777215) and opacity. A CPU layer material multiplies opacity by its scalar result clamped to [0, 1]. Omit output and material to simulate only. Compute requires spatial WebGPU with particleCompute. Supply a fallback program for other targets.",
  S.Struct({
    file: S.String.check(S.isPattern(/\.vfx(lib)?\.json$/)),
    create: optional(S.Literals(["planar", "spatial", "library"])),
    changes: S.Array(changes).check(S.isBetweenLength(1, 512)).annotate({
      description:
        "Apply in order. A stack replaces one stage. Omit the input ID to expose a composition parameter. Set shader on a material graph to export its vec4 output under the definition ID. Use connect to replace a named input with a node's value port. Set a graph node to null to remove it. Profiles scale birth rate by quality",
    }),
  }).annotate({
    examples: [
      {
        file: "assets/glass.vfx.json",
        create: "spatial",
        changes: [
          {
            kind: "graph",
            id: "glass",
            graph: "material",
            shader: "spatial",
            nodes: {
              uv: { op: "attribute", attribute: "screenUv" },
              offset: { op: "constant", value: [0.02, 0] },
              mask: { op: "constant", value: 1 },
              fade: { op: "depthFade", distance: { node: "mask", port: "value" } },
              lens: {
                op: "refraction",
                uv: { node: "uv", port: "value" },
                offset: { node: "offset", port: "value" },
                mask: { node: "mask", port: "value" },
              },
            },
            output: { node: "lens", port: "value" },
          },
          {
            kind: "connect",
            id: "glass",
            node: "lens",
            input: "mask",
            source: { node: "fade", port: "value" },
          },
        ],
      },
      {
        file: "assets/fire.vfx.json",
        create: "spatial",
        changes: [
          {
            kind: "graph",
            id: "launch",
            graph: "behavior",
            nodes: { speed: { op: "constant", value: [0, 2, 0] } },
            output: { node: "speed", port: "value" },
          },
          {
            kind: "graph",
            id: "display",
            graph: "material",
            nodes: { speed: { op: "attribute", attribute: "velocity" } },
            output: { node: "speed", port: "value" },
          },
          { kind: "emitter", id: "fire", settings: { rate: 30, capacity: 128, lifetime: 1 } },
          {
            kind: "stack",
            id: "fire",
            stage: "spawn",
            modules: [{ id: "rise", write: "velocity", unit: "m/s", graph: { id: "launch" } }],
          },
          {
            kind: "stack",
            id: "fire",
            stage: "render",
            modules: [{ id: "trail", write: "direction", graph: { id: "display" } }],
          },
          { kind: "layer", id: "flame", program: { id: "fire" } },
          { kind: "renderer", id: "flame", output: { size: 0.12, color: 16753920 } },
        ],
      },
    ],
  }),
  (draft, { file, create, changes }) => {
    const library = file.endsWith(VFX_LIBRARY_SUFFIX);
    if (
      draft.kindOf(file)?.suffix !== (library ? VFX_LIBRARY_SUFFIX : VFX_SUFFIX) ||
      (create && library !== (create === "library"))
    )
      throw new CommandError({ code: "INVALID_INPUT", message: file + ": wrong effect format" });
    if (create && draft.data.has(file))
      throw new CommandError({ code: "TARGET_EXISTS", message: file + " already exists" });
    let doc: Owner =
      create === undefined
        ? (draft.dataFile(file) as unknown as Owner)
        : create === "library"
          ? { formatVersion: 1, definitions: {} }
          : { formatVersion: 2, space: create, layers: [] };
    try {
      for (const change of changes) doc = edit(doc, change, file);
      draft.replaceData(file, doc as unknown as DataRoot);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      const path = jsonPointer(error.path.map(String));
      throw new CommandError({
        code: "INVALID_DOCUMENT",
        message: error.message,
        issues: [{ file, path, message: error.message }],
      });
    }
  },
  { kinds: [VFX_SUFFIX] },
);
