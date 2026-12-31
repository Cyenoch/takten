import { DataError, DataReader } from "@takten/assets";
import { defineEffect3D, type Effect3DRecipe } from "@takten/particles";
import type {
  ProgramEmitter,
  ProgramGrid,
  ProgramMotion,
  ProgramPass,
  ParticleProgram,
} from "@takten/particles";
import { VFX_SHADER_NODES, vfxNodePorts, type ShaderNode } from "./shader";
import { fields } from "./document";
import type { VfxDoc, VfxField, VfxValue } from "./types";

export const VFX_LIBRARY_SUFFIX = ".vfxlib.json";

export interface VfxUse {
  readonly library?: string;
  readonly id: string;
  readonly overrides?: Readonly<Record<string, VfxValue | { readonly input: string }>>;
}

export interface Port {
  readonly node: string;
  readonly port: "value";
}

type GraphNode = { readonly layout?: { readonly x: number; readonly y: number } } & (
  | ShaderNode
  | { readonly op: "constant"; readonly value: number | readonly number[] }
  | { readonly op: "input"; readonly input: string }
  | { readonly op: "attribute"; readonly attribute: string }
  | { readonly op: "curve"; readonly curve: string; readonly at: Port }
  | { readonly op: "call"; readonly graph: VfxUse }
  | { readonly op: "normalize"; readonly vector: Port }
  | {
      readonly op: "add" | "subtract" | "multiply" | "cross" | "dot";
      readonly left: Port;
      readonly right: Port;
    }
);

interface Definition {
  readonly inputs?: Readonly<Record<string, VfxField & { readonly default: VfxValue }>>;
  readonly space?: "local" | "world";
}

export interface VfxGraph extends Definition {
  readonly kind: "behavior" | "material";
  readonly shader?: "planar" | "spatial" | "shared";
  readonly nodes: Readonly<Record<string, GraphNode>>;
  readonly output: Port;
}

export interface VfxAssignment {
  readonly id: string;
  readonly enabled?: boolean;
  readonly write: string;
  readonly unit?: string;
  readonly graph: VfxUse;
}

export type VfxModule =
  | VfxAssignment
  | ProgramMotion
  | {
      readonly id: string;
      readonly enabled?: boolean;
      readonly include: VfxUse;
    };

export type VfxPass =
  | Exclude<ProgramPass, { op: "particles" }>
  | {
      readonly id: string;
      readonly op: "particles";
      readonly input: string;
      readonly output: string;
      readonly iterations?: number;
      readonly modules: readonly VfxAssignment[];
    };

export const stages = [
  "emitterInit",
  "emitterUpdate",
  "spawn",
  "update",
  "event",
  "render",
] as const;

interface EmitterFields
  extends
    Definition,
    Pick<
      ProgramEmitter,
      | "priority"
      | "bursts"
      | "rate"
      | "speed"
      | "transform"
      | "distance"
      | "mask"
      | "shape"
      | "inheritVelocity"
      | "collision"
      | "listen"
      | "publish"
    >,
    Pick<ParticleProgram, "channels">,
    Partial<Record<(typeof stages)[number], readonly VfxModule[]>> {
  readonly kind: "emitter";
  readonly profiles?: Partial<Record<"low" | "medium" | "high", number>>;
  readonly grids?: readonly ProgramGrid[];
  readonly passes?: readonly VfxPass[];
}

export type VfxEmitter = EmitterFields &
  (
    | { readonly recipe: Effect3DRecipe; readonly capacity?: never; readonly lifetime?: never }
    | { readonly recipe?: never; readonly capacity: number; readonly lifetime: number }
  );

export type VfxDefinitions = Readonly<Record<string, VfxEmitter | VfxGraph>>;

export interface VfxLibrary {
  readonly formatVersion: 1;
  readonly definitions: VfxDefinitions;
}

function identifier(r: DataReader) {
  const id = r.string();
  return id.trim() && id.length <= 64 ? id : r.fail("expected an ID of 1–64 characters");
}

function keys(r: DataReader, limit: number) {
  const names = Object.keys(r.value ?? {});
  if (names.length > limit) r.fail("at most " + limit + " entries");
  r.only(...names);
  for (const name of names) if (!name.trim() || name.length > 64) r.at(name).fail("invalid ID");
  return names;
}

function asset(r: DataReader, suffix: string) {
  const file = r.string();
  if (
    !file.endsWith(suffix) ||
    file.includes("\\") ||
    file.includes(":") ||
    file.split("/").some((part) => !part || part === "." || part === "..")
  )
    r.fail("expected an asset path ending in " + suffix);
}

export function readUse(r: DataReader, inputs: Definition["inputs"]) {
  r.only("id", "library", "overrides");
  identifier(r.at("id"));
  if (r.has("library")) asset(r.at("library"), VFX_LIBRARY_SUFFIX);
  if (!r.has("overrides")) return;
  const overrides = r.at("overrides");
  for (const key of keys(overrides, 32)) {
    const value = overrides.at(key);
    if (typeof value.value === "object" && !Array.isArray(value.value)) {
      const input = identifier(value.only("input").at("input"));
      if (!Object.hasOwn(inputs ?? {}, input)) value.fail("unknown input " + input);
    } else if (Array.isArray(value.value)) {
      if (value.value.length < 2 || value.value.length > 4) value.fail("expected a vector");
      for (const n of value.list()) n.number();
    } else if (typeof value.value === "string") {
      if (!/^#[0-9a-f]{6}$/i.test(value.value)) value.fail("expected #rrggbb");
    } else if (typeof value.value !== "boolean") value.number();
  }
}

function readGraph(r: DataReader, inputs: Definition["inputs"]) {
  r.only("kind", "inputs", "space", "nodes", "output", "shader");
  if (r.has("shader")) {
    if (r.at("kind").string() !== "material") r.at("shader").fail("expected a material graph");
    r.at("shader").oneOf(["planar", "spatial", "shared"]);
  }
  const nodes = r.at("nodes");
  const ids = keys(nodes, 256);
  const done = new Set<string>();
  const active = new Set<string>();
  function port(p: DataReader) {
    p.only("node", "port");
    p.at("port").oneOf(["value"]);
    const id = identifier(p.at("node"));
    if (!nodes.has(id)) p.at("node").fail("unknown node " + id);
    visit(id);
  }
  function visit(id: string) {
    if (done.has(id)) return;
    const n = nodes.at(id);
    if (active.has(id)) n.fail("recursive graph: " + [...active, id].join(" -> "));
    if (active.size >= 32) n.fail("graph depth exceeds 32");
    active.add(id);
    const op = n
      .at("op")
      .oneOf([
        "constant",
        "input",
        "attribute",
        "curve",
        "call",
        "normalize",
        "add",
        "subtract",
        "multiply",
        "cross",
        "dot",
        ...(r.has("shader") ? Object.keys(VFX_SHADER_NODES) : []),
      ]);
    if (n.has("layout")) {
      const layout = n.at("layout").only("x", "y");
      layout.at("x").number();
      layout.at("y").number();
    }
    const only = (...names: string[]) => n.only("op", "layout", ...names);
    switch (op) {
      case "constant": {
        const v = only("value").at("value");
        if (Array.isArray(v.value)) {
          if (r.has("shader")) {
            if (v.value.length < 2 || v.value.length > 4) v.fail("expected vec2, vec3 or vec4");
          } else if (v.value.length !== 3) v.fail("expected vec3");
          for (const c of v.list()) c.number();
        } else v.number();
        break;
      }
      case "input": {
        const input = identifier(only("input").at("input"));
        if (!Object.hasOwn(inputs ?? {}, input)) n.at("input").fail("unknown input " + input);
        break;
      }
      case "attribute":
        identifier(only("attribute").at("attribute"));
        break;
      case "curve":
        asset(only("curve", "at").at("curve"), ".curve.json");
        port(n.at("at"));
        break;
      case "call":
        readUse(only("graph").at("graph"), inputs);
        break;
      case "normalize":
        port(only("vector").at("vector"));
        break;
      case "parameter":
        identifier(only("name").at("name"));
        break;
      case "event":
        only("event", "slot", "field");
        identifier(n.at("event"));
        n.at("slot").integer(0, 127);
        identifier(n.at("field"));
        break;
      case "swizzle":
        if (!/^[xyzw]{1,4}$/.test(only("channels", "vector").at("channels").string()))
          n.at("channels").fail("expected one to four xyzw channels");
        port(n.at("vector"));
        break;
      default:
        if (Object.hasOwn(VFX_SHADER_NODES, op)) {
          const names = Object.keys(VFX_SHADER_NODES[op as keyof typeof VFX_SHADER_NODES].inputs);
          only(...names);
          for (const name of names) port(n.at(name));
          break;
        }
        only("left", "right");
        port(n.at("left"));
        port(n.at("right"));
    }
    active.delete(id);
    done.add(id);
  }
  port(r.at("output"));
  for (const id of ids) visit(id);
}

function assignment(m: DataReader, inputs: Definition["inputs"]) {
  m.only("id", "write", "unit", "enabled", "graph");
  identifier(m.at("write"));
  m.optional("unit", identifier, undefined);
  readUse(m.at("graph"), inputs);
}

function emitterFields(r: DataReader, inputs: Definition["inputs"]) {
  r.only(
    "kind",
    "inputs",
    "space",
    "capacity",
    "lifetime",
    "priority",
    "bursts",
    "rate",
    "distance",
    "speed",
    "transform",
    "inheritVelocity",
    "mask",
    "shape",
    "collision",
    "channels",
    "listen",
    "publish",
    "grids",
    "passes",
    "profiles",
    ...stages,
  );
  if (r.has("profiles")) {
    const profiles = r.at("profiles").only("low", "medium", "high");
    for (const key of Object.keys(profiles.value!)) profiles.at(key).number(0, 1);
  }
  for (const name of ["rate", "distance", "speed"]) r.optional(name, (v) => v.number(0), 0);
  r.optional("inheritVelocity", (v) => v.number(), 0);
  for (const name of ["transform", "mask"]) r.optional(name, identifier, undefined);
  if (r.has("shape")) {
    const shape = r.at("shape");
    switch (shape.at("kind").oneOf(["point", "sphere", "cone", "box", "spline", "model"])) {
      case "point":
        shape.only("kind");
        break;
      case "sphere":
        shape.only("kind", "radius").at("radius").number(0);
        break;
      case "cone":
        shape.only("kind", "halfAngle").at("halfAngle").number(0, Math.PI);
        break;
      case "box": {
        const size = shape.only("kind", "halfSize").at("halfSize").only("x", "y", "z");
        for (const axis of ["x", "y", "z"]) size.at(axis).number(0);
        break;
      }
      default:
        identifier(shape.only("kind", "source").at("source"));
    }
  }
  if (r.has("collision")) {
    const collision = r.at("collision").only("source", "bounce");
    identifier(collision.at("source"));
    collision.at("bounce").number(0, 1);
  }
  if (r.has("channels")) {
    const channels = r.at("channels");
    for (const key of keys(channels, 128)) channels.at(key).integer(1, 65536);
  }
  if (r.has("publish")) {
    const publish = r.at("publish").only("birth", "death", "contact", "external");
    for (const key of Object.keys(publish.value!)) identifier(publish.at(key));
  }
  for (const name of r.optional("listen", (v) => v.list(), [])) identifier(name);
  for (const grid of r.optional("grids", (v) => v.list(), [])) {
    identifier(grid.only("id", "width", "height").at("id"));
    grid.at("width").integer(1, 1024);
    grid.at("height").integer(1, 1024);
  }
  for (const pass of r.optional("passes", (v) => v.list(), [])) {
    const header = ["id", "op", "input", "iterations"];
    identifier(pass.at("id"));
    identifier(pass.at("input"));
    pass.optional("iterations", (v) => v.integer(1, 128), 1);
    const op = pass.at("op").oneOf(["inject", "blur", "sample", "particles"]);
    if (op === "sample") {
      pass.only(...header, "emitter", "write");
      identifier(pass.at("emitter"));
      identifier(pass.at("write"));
      continue;
    }
    identifier(pass.at("output"));
    if (op === "particles") {
      for (const m of pass
        .only(...header, "output", "modules")
        .at("modules")
        .list()) {
        identifier(m.at("id"));
        m.optional("enabled", (v) => v.boolean(), true);
        assignment(m, inputs);
      }
    } else if (op === "inject") {
      pass.only(...header, "output", "x", "y", "value");
      pass.at("x").integer(0);
      pass.at("y").integer(0);
      pass.at("value").number();
    } else pass.only(...header, "output");
  }
}

function motion(m: DataReader) {
  const header = ["id", "enabled", "op"];
  switch (
    m
      .at("op")
      .oneOf(["drag", "orbit", "curl", "attract", "radius", "integrate", "field", "gravity"])
  ) {
    case "integrate":
      m.only(...header);
      break;
    case "drag":
    case "orbit":
      m.only(...header, "rate")
        .at("rate")
        .number();
      break;
    case "curl":
    case "attract":
      m.only(...header, "strength")
        .at("strength")
        .number();
      break;
    case "radius":
      m.only(...header, "radius")
        .at("radius")
        .number(0);
      break;
    case "field":
      identifier(m.only(...header, "source").at("source"));
      break;
    case "gravity": {
      const vector = m
        .only(...header, "acceleration")
        .at("acceleration")
        .only("x", "y", "z");
      for (const axis of ["x", "y", "z"]) vector.at(axis).number();
      break;
    }
  }
}

export function readDefinitions(definitions: DataReader) {
  for (const id of keys(definitions, 128)) {
    const r = definitions.at(id);
    const kind = r.at("kind").oneOf(["emitter", "behavior", "material"]);
    if (r.has("inputs")) fields(r.at("inputs"), true);
    const inputs = (r.value as Definition).inputs;
    r.optional("space", (s) => s.oneOf(["local", "world"]), undefined);
    if (kind !== "emitter") {
      readGraph(r, inputs);
      continue;
    }
    if (r.has("recipe")) {
      r.only("kind", "space", "recipe");
      try {
        defineEffect3D(r.at("recipe").value as Effect3DRecipe, id);
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        let at = r.at("recipe");
        for (const key of error.path) at = typeof key === "number" ? at.item(key) : at.at(key);
        at.fail(error.reason);
      }
      continue;
    }
    emitterFields(r, inputs);
    r.at("capacity").integer(1, 65536);
    r.at("lifetime").number(Number.MIN_VALUE);
    r.optional("priority", (p) => p.oneOf(["impact", "ambient", "secondary"]), undefined);
    const bursts = r.optional("bursts", (b) => b.list(), []);
    if (bursts.length > 1024) r.at("bursts").fail("at most 1024 bursts");
    for (const b of bursts) {
      b.only("at", "count");
      b.at("at").number(0);
      b.at("count").integer(1, 65536);
    }
    for (const stage of stages) {
      const ids = new Set<string>();
      for (const m of r.optional(stage, (s) => s.list(), [])) {
        const key = identifier(m.at("id"));
        if (ids.has(key)) m.at("id").fail("duplicate module " + key);
        ids.add(key);
        if (ids.size > 128) m.fail("at most 128 modules per stage");
        m.optional("enabled", (e) => e.boolean(), true);
        if (m.has("include")) readUse(m.only("id", "enabled", "include").at("include"), inputs);
        else if (stage === "update" && m.has("op")) motion(m);
        else assignment(m, inputs);
      }
    }
  }
}

export function readVfxLibrary(r: DataReader): VfxLibrary {
  r.only("formatVersion", "definitions");
  r.at("formatVersion").integer(1, 1);
  readDefinitions(r.at("definitions"));
  return r.value as VfxLibrary;
}

/** File owners for editing and rename include unconnected nodes and disabled modules. */
export function vfxAssets(doc: VfxDoc | VfxLibrary) {
  const assets: { path: string[]; asset: string }[] = [];
  function use(ref: VfxUse, path: string[]) {
    if (ref.library) assets.push({ path: [...path, "library"], asset: ref.library });
  }
  if ("layers" in doc)
    for (const [name, ref] of Object.entries(doc.uniforms ?? {})) use(ref, ["uniforms", name]);
  if ("layers" in doc)
    doc.layers.forEach(({ source, material }, i) => {
      const path = ["layers", String(i)];
      if ("program" in source) {
        use(source.program, [...path, "source", "program"]);
        if (source.fallback) use(source.fallback, [...path, "source", "fallback"]);
      } else if ("billboard" in source && typeof source.billboard !== "string") {
        source.billboard.frames.forEach((asset, frame) =>
          assets.push({ path: [...path, "source", "billboard", "frames", String(frame)], asset }),
        );
      } else
        for (const [key, asset] of Object.entries(source)) {
          if (
            typeof asset === "string" &&
            ["particle", "plane", "billboard", "model", "texture"].includes(key)
          )
            assets.push({ path: [...path, "source", key], asset });
        }
      if (material) use(material, [...path, "material"]);
    });
  for (const [id, def] of Object.entries(doc.definitions ?? {})) {
    const path = ["definitions", id];
    if (def.kind === "emitter") {
      def.recipe?.outputs.forEach((output, i) => {
        const asset = output.kind === "mesh" ? output.model : output.texture;
        if (asset)
          assets.push({
            path: [
              ...path,
              "recipe",
              "outputs",
              String(i),
              output.kind === "mesh" ? "model" : "texture",
            ],
            asset,
          });
      });
      for (const stage of stages)
        def[stage]?.forEach((m, i) => {
          if ("graph" in m) use(m.graph, [...path, stage, String(i), "graph"]);
          if ("include" in m) use(m.include, [...path, stage, String(i), "include"]);
        });
      def.passes?.forEach((p, i) => {
        if (p.op === "particles")
          p.modules.forEach((m, j) =>
            use(m.graph, [...path, "passes", String(i), "modules", String(j), "graph"]),
          );
      });
    } else
      for (const [node, n] of Object.entries(def.nodes)) {
        const at = [...path, "nodes", node];
        if (n.op === "call") use(n.graph, [...at, "graph"]);
        if (n.op === "curve") assets.push({ path: [...at, "curve"], asset: n.curve });
      }
  }
  return assets;
}

/** Layout-only and disconnected nodes never contribute to runtime bindings. */
export function reachableVfxNodes(def: VfxGraph) {
  const reachable = new Set([def.output.node]);
  for (const id of reachable) {
    const node = def.nodes[id]!;
    for (const [, port] of vfxNodePorts(node)) reachable.add(port.node);
  }
  return reachable;
}

/** Each yielded library is supplied by the caller before traversal resumes. */
export function* vfxLibraryFiles(
  doc: VfxDoc,
  libraries: ReadonlyMap<string, VfxLibrary>,
  shaderRoots?: readonly string[],
) {
  type Stage = (typeof stages)[number];
  const pending: { ref: VfxUse; owner: VfxDoc | VfxLibrary; stage?: Stage }[] = [];
  if (shaderRoots) {
    for (const id of shaderRoots) pending.push({ ref: { id }, owner: doc });
  } else {
    for (const ref of Object.values(doc.uniforms ?? {})) pending.push({ ref, owner: doc });
    for (const { source, material } of doc.layers) {
      if ("program" in source) pending.push({ ref: source.program, owner: doc });
      if (material) pending.push({ ref: material, owner: doc });
    }
  }
  const seen = new Map<VfxGraph | VfxEmitter, Set<Stage | undefined>>();
  for (const { ref, owner, stage } of pending) {
    let source = owner;
    if (ref.library) {
      if (!libraries.has(ref.library)) {
        if (libraries.size >= 128) throw new Error("at most 128 graph resources");
        yield ref.library;
      }
      source = libraries.get(ref.library)!;
    }
    if (!source.definitions || !Object.hasOwn(source.definitions, ref.id)) continue;
    const def = source.definitions[ref.id]!;
    const visited = seen.get(def) ?? new Set<Stage | undefined>();
    if (visited.has(stage) || visited.has(undefined)) continue;
    visited.add(stage);
    seen.set(def, visited);
    if (def.kind === "emitter") {
      for (const name of stage ? [stage] : stages) {
        for (const module of def[name] ?? []) {
          if (module.enabled === false) continue;
          if ("graph" in module) pending.push({ ref: module.graph, owner: source });
          if ("include" in module)
            pending.push({ ref: module.include, owner: source, stage: name });
        }
      }
      if (!stage)
        for (const pass of def.passes ?? []) {
          if (pass.op === "particles")
            for (const module of pass.modules)
              if (module.enabled !== false) pending.push({ ref: module.graph, owner: source });
        }
      continue;
    }
    for (const id of reachableVfxNodes(def)) {
      const node = def.nodes[id]!;
      if (node.op === "call") pending.push({ ref: node.graph, owner: source });
    }
  }
}
