import { DataError, DataReader } from "@takten/assets";
import {
  MAX_SHADER_UNIFORM_VECTORS,
  type ScalarUniformType,
  type ShaderDef,
  type SurfaceProgram,
  type SpatialMaterialValues,
} from "@takten/render";
import type { VfxGraph, VfxLibrary, Port } from "./library";
import type { VfxDoc, VfxField, VfxSample, VfxValue, VfxValues } from "./types";
import { readValues } from "./document";

export const VFX_SHADER_ATTRIBUTES = {
  time: "float",
  size: "vec2",
  screenUv: "vec2",
  uv: "vec2",
  custom: "vec4",
  localPosition: "vec3",
  viewNormal: "vec3",
  viewDirection: "vec3",
  depthGap: "float",
} as const;

export const VFX_SHADER_NODES = {
  parameter: { inputs: {}, output: "field" },
  event: { inputs: {}, output: "field" },
  swizzle: { inputs: { vector: "vector" }, output: "channels" },
  wave: {
    inputs: { direction: "vec3", contact: "vec3", age: "float", strength: "float", speed: "float" },
    output: "vec4",
  },
  noise: { inputs: { position: "vec3" }, output: "float" },
  viewAngle: { inputs: { normal: "vec3", direction: "vec3" }, output: "float" },
  texture: { inputs: { uv: "vec2" }, output: "vec4" },
  source: { inputs: { uv: "vec2" }, output: "vec4" },
  outline: { inputs: { uv: "vec2", color: "vec4", pixels: "float", ink: "vec3" }, output: "vec4" },
  refraction: { inputs: { uv: "vec2", offset: "vec2", mask: "float" }, output: "vec4" },
  depthFade: { inputs: { distance: "float" }, output: "float" },
  uvFlow: { inputs: { uv: "vec2", velocity: "vec2", time: "float" }, output: "vec2" },
  polar: { inputs: { uv: "vec2" }, output: "vec2" },
  mask: { inputs: { value: "float", low: "float", high: "float" }, output: "float" },
  dissolve: { inputs: { value: "float", threshold: "float", width: "float" }, output: "float" },
  gradient: { inputs: { start: "vec3", end: "vec3", factor: "float" }, output: "vec3" },
  emissive: { inputs: { color: "vec3", alpha: "float" }, output: "vec4" },
  alpha: { inputs: { color: "vec4", alpha: "float" }, output: "vec4" },
  sin: { inputs: { value: "float" }, output: "float" },
  abs: { inputs: { value: "float" }, output: "float" },
  saturate: { inputs: { value: "float" }, output: "float" },
} as const satisfies Readonly<
  Record<string, { inputs: Readonly<Record<string, string>>; output: string }>
>;

type Nodes = typeof VFX_SHADER_NODES;
type Fields = {
  swizzle: { readonly channels: string };
  parameter: { readonly name: string };
  event: { readonly event: string; readonly slot: number; readonly field: string };
};
export type ShaderNode = {
  [K in keyof Nodes]: { readonly op: K } & Readonly<Record<keyof Nodes[K]["inputs"], Port>> &
    (K extends keyof Fields ? Fields[K] : unknown);
}[keyof Nodes];
type Node = VfxGraph["nodes"][string];
type Owner = VfxDoc | VfxLibrary;
type Width = ScalarUniformType;
const widths = ["float", "vec2", "vec3", "vec4"] as const;

export function vfxNodePorts(node: Node): [string, Port][] {
  if ("left" in node)
    return [
      ["left", node.left],
      ["right", node.right],
    ];
  if (node.op === "curve") return [["at", node.at]];
  if (node.op === "normalize") return [["vector", node.vector]];
  if (
    node.op === "input" ||
    node.op === "attribute" ||
    node.op === "call" ||
    node.op === "constant"
  )
    return [];
  const inputs: Record<string, unknown> = node;
  return Object.keys(VFX_SHADER_NODES[node.op].inputs).map((key) => [key, inputs[key] as Port]);
}

function fieldType(field: VfxField): Width {
  switch (field.type) {
    case "boolean":
    case "number":
      return "float";
    case "color":
      return "vec3";
    default:
      return field.type;
  }
}

export type VfxShaderBinding = Extract<ShaderNode, { op: "parameter" | "event" }>;
export type VfxShader = (SurfaceProgram | ShaderDef) & {
  readonly bindings: Readonly<Record<string, VfxShaderBinding>>;
};

function numeric(value: VfxValue): number | readonly number[] {
  if (typeof value === "boolean") return Number(value);
  if (typeof value !== "string") return value;
  const rgb = Number.parseInt(value.slice(1), 16);
  return [(rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255];
}

/** The generated binding table belongs to the shader revision, including an unsaved preview. */
export function vfxMaterialValues(
  shader: VfxShader,
  sample: Pick<VfxSample, "age" | "parameters" | "events">,
): SpatialMaterialValues {
  const uniforms: Record<string, number | readonly number[]> = {};
  for (const [key, binding] of Object.entries(shader.bindings)) {
    if (binding.op === "parameter") {
      const value = sample.parameters[binding.name];
      if (value === undefined) throw new Error(shader.name + ": missing parameter " + binding.name);
      uniforms[key] = numeric(value);
      continue;
    }
    let slot = binding.slot;
    const event = sample.events.find((e) => e.name === binding.event && slot-- === 0);
    if (binding.field === "age") uniforms[key] = event?.age ?? -1;
    else if (event) uniforms[key] = numeric(event.values[binding.field]!);
    else {
      const type = shader.uniforms[key];
      uniforms[key] =
        type === "vec4" ? [0, 0, 0, 0] : type === "vec3" ? [0, 0, 0] : type === "vec2" ? [0, 0] : 0;
    }
  }
  return { time: sample.age, uniforms };
}

export interface VfxShaderInstruction {
  readonly node: Exclude<Node, { op: "input" | "call" }>;
  readonly args: Readonly<Record<string, number>>;
  readonly type: Width;
  readonly location: string;
}

export function vfxShaderSupports(
  target: NonNullable<VfxGraph["shader"]>,
  op: string,
  attribute?: string,
) {
  if (op === "attribute" && attribute === "custom") return target === "planar";
  if (op === "outline") return target === "planar";
  if (
    op === "wave" ||
    op === "depthFade" ||
    (op === "attribute" &&
      ["localPosition", "viewNormal", "viewDirection", "depthGap"].includes(attribute ?? ""))
  )
    return target === "spatial";
  return true;
}

function lowerShader(
  root: VfxGraph,
  rootId: string,
  file: string,
  doc: Owner,
  libraries: ReadonlyMap<string, VfxLibrary>,
  inspect: boolean,
  definitions?: Map<string, Set<string>>,
) {
  const instructions: VfxShaderInstruction[] = [];
  const types = new Map<string, Width>();
  const stack = new Set<VfxGraph>();
  const target = root.shader!;
  const curves = new Set<string>();
  let work = 0;
  let uniformFloats = 0;

  function expand(
    graph: VfxGraph,
    id: string,
    owner: Owner,
    source: string,
    values: VfxValues,
  ): number {
    const slots = new Map<string, number>();
    if (definitions) {
      const used = definitions.get(source) ?? new Set<string>();
      used.add(id);
      definitions.set(source, used);
    }
    stack.add(graph);
    function visit(key: string): number {
      const saved = slots.get(key);
      if (saved !== undefined) return saved;
      const path = ["definitions", id, "nodes", key];
      const fail = (port: string, reason: string): never => {
        throw new DataError(source, [...path, port], reason);
      };
      if (++work > 4096) fail("op", "expanded shader exceeds 4096 nodes");
      const n = graph.nodes[key]!;
      const args: Record<string, number> = {};
      for (const [port, edge] of vfxNodePorts(n)) args[port] = visit(edge.node);
      const input = (port: string) => instructions[args[port]!]!.type;
      function requirePort(port: string, expected: string) {
        const actual = input(port);
        if (expected === "vector" ? actual === "float" : actual !== expected)
          fail(port, "expected " + expected + ", received " + actual);
      }
      function save(slot: number) {
        slots.set(key, slot);
        if (graph === root) types.set(key, instructions[slot]!.type);
        return slot;
      }
      const location = source + "." + path.join(".");
      function emit(node: VfxShaderInstruction["node"], type: Width) {
        if (!inspect && (node.op === "parameter" || node.op === "event")) {
          // Planar parameters share packed vectors. Each spatial uniform owns a vector.
          uniformFloats += target === "planar" ? widths.indexOf(type) + 1 : 4;
          if (uniformFloats > MAX_SHADER_UNIFORM_VECTORS * 4)
            fail("op", "shader exceeds " + MAX_SHADER_UNIFORM_VECTORS + " uniform vectors");
        }
        instructions.push({ node, args, type, location });
        return save(instructions.length - 1);
      }
      if (n.op === "call") {
        const lib = n.graph.library;
        const childOwner =
          (lib ? libraries.get(lib) : owner) ?? fail("graph", "missing library " + lib);
        const child = childOwner.definitions?.[n.graph.id];
        if (!child || child.kind !== "material")
          return fail("graph", "expected material " + n.graph.id);
        if (stack.has(child) || stack.size >= 16)
          fail("graph", "recursive or excessive shader reference " + n.graph.id);
        if (child.shader && child.shader !== "shared" && child.shader !== target)
          fail("graph", "incompatible shader target " + child.shader);
        if (child.space && child.space !== (root.space ?? "world"))
          fail("graph", "incompatible space " + child.space);
        const fields = child.inputs ?? {};
        const local = Object.fromEntries(
          Object.entries(fields).map(([name, field]) => [name, field.default]),
        );
        for (const [name, override] of Object.entries(n.graph.overrides ?? {})) {
          if (!Object.hasOwn(fields, name)) fail("graph", "unknown input " + name);
          local[name] =
            typeof override === "object" && "input" in override
              ? values[override.input]!
              : override;
        }
        return save(
          expand(
            child,
            n.graph.id,
            childOwner,
            lib ?? source,
            readValues(new DataReader(local, location), fields, false),
          ),
        );
      }
      if (n.op === "input" || n.op === "constant") {
        const value = n.op === "input" ? numeric(values[n.input]!) : n.value;
        for (const x of typeof value === "number" ? [value] : value)
          if (!Number.isFinite(Math.fround(x)))
            fail(n.op === "input" ? "input" : "value", "expected finite float32");
        return emit(
          { op: "constant", value },
          typeof value === "number" ? "float" : widths[value.length - 1]!,
        );
      }
      if (n.op === "attribute") {
        const attr = n.attribute;
        if (!Object.hasOwn(VFX_SHADER_ATTRIBUTES, attr))
          fail("attribute", "unknown shader attribute " + attr);
        if (!vfxShaderSupports(target, n.op, attr))
          fail("attribute", attr + " unavailable on " + target);
        return emit(n, VFX_SHADER_ATTRIBUTES[attr as keyof typeof VFX_SHADER_ATTRIBUTES]);
      }
      if (n.op === "curve") {
        requirePort("at", "float");
        curves.add(n.curve);
        if (curves.size > 128) fail("curve", "at most 128 curve resources");
        return emit(n, "float");
      }
      if (n.op === "normalize") {
        requirePort("vector", "vector");
        return emit(n, input("vector"));
      }
      if ("left" in n) {
        const left = input("left"),
          right = input("right");
        if (n.op === "cross") requirePort("left", "vec3");
        if (n.op === "dot") requirePort("left", "vector");
        if (n.op !== "multiply" || (left !== "float" && right !== "float"))
          requirePort("right", left);
        return emit(n, n.op === "dot" ? "float" : left === "float" ? right : left);
      }
      const spec = VFX_SHADER_NODES[n.op];
      for (const [port, type] of Object.entries(spec.inputs)) requirePort(port, type);
      if (!vfxShaderSupports(target, n.op))
        fail(
          "op",
          n.op + (n.op === "outline" ? " requires a planar shader" : " requires a spatial shader"),
        );
      if (n.op === "swizzle") {
        const width = widths.indexOf(input("vector")) + 1;
        if ([...n.channels].some((c) => "xyzw".indexOf(c) >= width))
          fail("channels", "channel outside " + input("vector"));
        return emit(n, widths[n.channels.length - 1]!);
      }
      if (n.op === "parameter") {
        if (!("layers" in owner) || !Object.hasOwn(owner.parameters ?? {}, n.name))
          return fail("name", "unknown parameter " + n.name);
        return emit(n, fieldType(owner.parameters![n.name]!));
      }
      if (n.op === "event") {
        const event =
          "layers" in owner && Object.hasOwn(owner.events ?? {}, n.event) && owner.events![n.event];
        if (!event) return fail("event", "unknown event " + n.event);
        if (n.slot >= event.capacity)
          fail("slot", "slot exceeds " + n.event + " capacity " + event.capacity);
        if (n.field === "age") return emit(n, "float");
        if (!Object.hasOwn(event.fields, n.field))
          fail("field", "unknown " + n.event + " field " + n.field);
        return emit(n, fieldType(event.fields[n.field]!));
      }
      return emit(n, VFX_SHADER_NODES[n.op].output);
    }
    const output = visit(graph.output.node);
    if (inspect && graph === root) for (const key of Object.keys(graph.nodes)) visit(key);
    stack.delete(graph);
    return output;
  }
  const defaults = Object.fromEntries(
    Object.entries(root.inputs ?? {}).map(([k, v]) => [k, v.default]),
  );
  const output = expand(root, rootId, doc, file, defaults);
  return { target, instructions, output, types, curves };
}

export function vfxShaderTypes(
  graph: VfxGraph,
  doc: Owner = { formatVersion: 1, definitions: {} },
  libraries: ReadonlyMap<string, VfxLibrary> = new Map(),
  rootId = "graph",
  file = "preview",
): Map<string, string> {
  return lowerShader(graph, rootId, file, doc, libraries, true).types;
}

export type VfxShaderProgram = ReturnType<typeof lowerShader>;

/** Validate executable ports at the same boundary as particle graphs. */
export function compileVfxShaders(
  doc: VfxDoc,
  file: string,
  libraries: ReadonlyMap<string, VfxLibrary>,
  definitions?: Map<string, Set<string>>,
) {
  const shaders = new Map<string, VfxShaderProgram>();
  for (const [id, graph] of Object.entries(doc.definitions ?? {})) {
    if (graph.kind !== "material" || !graph.shader) continue;
    if (!/^[A-Za-z][A-Za-z0-9_-]*(?:\/[A-Za-z0-9_-]+)*$/.test(id))
      throw new DataError(file, ["definitions", id], "invalid shader name");
    const shader = lowerShader(graph, id, file, doc, libraries, false, definitions);
    if (shader.instructions[shader.output]!.type !== "vec4")
      throw new DataError(
        file,
        ["definitions", id, "nodes", graph.output.node],
        "shader output must be vec4",
      );
    shaders.set(id, shader);
  }
  return shaders;
}
