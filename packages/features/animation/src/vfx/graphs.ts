import { DataError, DataReader } from "@takten/assets";
import {
  defineEffect3D,
  emitParticleProgram,
  bindParticleProgram,
  type ParticleProgramData,
  validateProgramRoutes,
  emitParticleScalars,
  type ParticleProgram,
  type ProgramMotion,
  type CompiledParticleProgram,
  type ProgramEmitter,
  type ProgramExpression,
  type ProgramModule,
} from "@takten/particles";
import { compileVfxShaders } from "./shader";
import { bindVfxInputs, literal, type Inputs } from "./executable";
import { readValues } from "./document";
import {
  stages,
  type VfxAssignment,
  type VfxEmitter,
  type VfxGraph,
  type VfxLibrary,
  type VfxUse,
} from "./library";
import type { VfxDoc, VfxField, VfxValues } from "./types";

type Owner = VfxLibrary | VfxDoc;
interface Instance {
  readonly owner: Owner;
  readonly file: string;
  readonly path: string;
  readonly values: VfxValues;
  readonly roots: ReadonlyMap<string, string>;
  readonly consumer: string;
  readonly definition: VfxGraph | VfxEmitter;
}

interface CompiledGraphs extends ReturnType<typeof bindVfxInputs> {
  locations: Map<string, string>;
  dependencies: Set<string>;
  definitions: Map<string, Set<string>>;
  inputs: Inputs;
  programData: Map<string, ParticleProgramData>;
}

/** Lower references to particle operations once per accepted revision, retaining source locations. */
export function compileVfxGraphs(
  doc: VfxDoc,
  file: string,
  libraries: ReadonlyMap<string, VfxLibrary>,
  parameters: VfxValues = {},
  quality: "low" | "medium" | "high" = "high",
): CompiledGraphs {
  const programs = new Map<string, CompiledParticleProgram>();
  const programData = new Map<string, ParticleProgramData>();
  const locations = new Map<string, string>();
  const dependencies = new Set<string>();
  const definitions = new Map<string, Set<string>>();
  const constraints = new Map<string, Map<VfxField, string>>();
  const used = new Set<string>();
  const defaults = Object.fromEntries(
    Object.entries(doc.parameters ?? {}).map(([name, field]) => [name, field.default]),
  );
  const values = readValues(
    new DataReader({ ...defaults, ...parameters }, file + " parameters"),
    doc.parameters ?? {},
    false,
  );
  let work = 0;
  function resolve(
    use: VfxUse,
    parent: Pick<Instance, "owner" | "file" | "values" | "roots" | "consumer">,
    path: string,
  ): Instance {
    const source = use.library ?? parent.file;
    const owner = use.library ? libraries.get(source) : parent.owner;
    if (use.library) dependencies.add(source);
    if (!owner) throw new Error(path + ": missing library " + source);
    const at = source + ".definitions." + use.id;
    if (!owner.definitions || !Object.hasOwn(owner.definitions, use.id))
      throw new Error(path + ": missing " + at);
    const definition = owner.definitions[use.id]!;
    const referenced = definitions.get(source) ?? new Set<string>();
    referenced.add(use.id);
    definitions.set(source, referenced);
    const inputs = definition.inputs ?? {};
    const local = Object.fromEntries(
      Object.entries(inputs).map(([name, field]) => [name, field.default]),
    );
    const roots = new Map<string, string>();
    const ports = path + " -> " + at + ".inputs";
    const consumer = parent.consumer || path;
    for (const [key, value] of Object.entries(use.overrides ?? {})) {
      if (!Object.hasOwn(inputs, key)) throw new Error(ports + ": unknown input port " + key);
      if (typeof value === "object" && "input" in value) {
        local[key] = parent.values[value.input]!;
        const root = parent.roots.get(value.input);
        if (root === undefined) continue;
        roots.set(key, root);
        const fields = constraints.get(root) ?? new Map<VfxField, string>();
        fields.set(
          inputs[key]!,
          consumer + " play.parameters." + root + " -> " + at + ".inputs." + key,
        );
        constraints.set(root, fields);
      } else local[key] = value;
    }
    return {
      owner,
      file: source,
      path: at,
      definition,
      values: readValues(new DataReader(local, ports), inputs, false),
      roots,
      consumer,
    };
  }

  const stack: string[] = [];
  function graph(
    instance: Instance,
    kind: VfxGraph["kind"],
    space: "local" | "world",
    key: string,
  ): ProgramExpression {
    const { definition, path, values } = instance;
    if (definition.kind !== kind) throw new Error(path + ": expected a " + kind + " graph");
    if (definition.shader)
      throw new Error(path + ": a fragment shader cannot write a particle value");
    if (definition.space && definition.space !== space)
      throw new Error(path + ": incompatible space, expected " + space);
    if (stack.includes(path))
      throw new Error("recursive reference: " + [...stack, path].join(" -> "));
    if (stack.length >= 16) throw new Error(path + ": reference depth exceeds 16");
    stack.push(path);
    const nodes = definition.nodes;
    function expression(id: string, depth: number): ProgramExpression {
      const at = path + ".nodes." + id;
      if (++work > 4096 || depth > 32)
        throw new Error(at + ": expanded graph exceeds 4096 operations or depth 32");
      const n = nodes[id]!;
      locations.set(key + "." + id, at);
      switch (n.op) {
        case "constant":
          return literal(n.value, at);
        case "attribute":
          return n.attribute;
        case "input": {
          const initial = literal(values[n.input]!, at);
          const name = instance.roots.get(n.input);
          if (name === undefined) return initial;
          used.add(name);
          return { op: "parameter", name, initial };
        }
        case "curve":
          dependencies.add(n.curve);
          return { op: "curve", source: n.curve, at: expression(n.at.node, depth + 1) };
        case "call":
          return graph(resolve(n.graph, instance, at), kind, space, key + "." + id);
        case "normalize":
          return { op: "normalize", vector: expression(n.vector.node, depth + 1) };
        default:
          if (!("left" in n)) throw new Error(at + ": expected a particle operation");
          return {
            op: n.op,
            left: expression(n.left.node, depth + 1),
            right: expression(n.right.node, depth + 1),
          };
      }
    }
    const output = expression(definition.output.node, 0);
    stack.pop();
    return output;
  }

  const root = {
    owner: doc,
    file,
    values,
    roots: new Map(Object.keys(values).map((name) => [name, name])),
    consumer: "",
  };
  let uniforms: ReturnType<typeof emitParticleScalars> | undefined;
  if (doc.uniforms) {
    try {
      const modules = Object.entries(doc.uniforms).map(([name, use]) => {
        const path = file + ".uniforms." + name;
        const value = graph(resolve(use, root, path), "material", "world", "uniforms." + name);
        return { id: name, write: name, value };
      });
      if (modules.length) uniforms = emitParticleScalars(modules, file + ".uniforms");
      if (dependencies.size > 128) throw new Error("at most 128 graph resources");
    } catch (cause) {
      if (!(cause instanceof Error)) throw cause;
      throw new DataError(file, ["uniforms"], cause.message);
    }
  }
  for (const [index, layer] of doc.layers.entries()) {
    const { id, source, material } = layer;
    if (!("program" in source)) continue;
    const at = file + " layer " + id;
    let program: CompiledParticleProgram;
    try {
      const emitter = resolve(source.program, root, at);
      const space = emitter.definition.space ?? "world";
      const stagesOf: Partial<Record<Exclude<(typeof stages)[number], "update">, ProgramModule[]>> =
        {};
      const update: (ProgramModule | ProgramMotion)[] = [];
      function assignment(
        module: VfxAssignment,
        owner: Instance,
        path: string,
        key: string,
        render: boolean,
      ): ProgramModule {
        const { graph: use, ...header } = module;
        return {
          ...header,
          value: graph(resolve(use, owner, path), render ? "material" : "behavior", space, key),
        };
      }
      function expand(owner: Instance, stage: (typeof stages)[number], prefix: string) {
        const e = owner.definition;
        if (e.kind !== "emitter" || e.recipe)
          throw new Error(owner.path + ": expected an emitter stack");
        if (e.space && e.space !== space)
          throw new Error(owner.path + ": incompatible space, expected " + space);
        if (stack.includes(owner.path) || stack.length >= 16)
          throw new Error(owner.path + ": recursive or excessive stack reference");
        stack.push(owner.path);
        for (const module of e[stage] ?? []) {
          if (module.enabled === false) continue;
          if (++work > 4096)
            throw new Error(owner.path + ": expanded stack exceeds 4096 operations");
          const path = owner.path + "." + stage + "." + module.id;
          const local = prefix + module.id;
          const key = id + "." + stage + "." + local;
          locations.set(key, path);
          if ("include" in module) {
            expand(resolve(module.include, owner, path), stage, local + "/");
          } else if ("op" in module) update.push({ ...module, id: local });
          else {
            const compiled = assignment(
              { ...module, id: local },
              owner,
              path,
              key,
              stage === "render",
            );
            if (stage === "update") update.push(compiled);
            else (stagesOf[stage] ??= []).push(compiled);
          }
        }
        stack.pop();
      }
      const e = emitter.definition;
      if (e.kind !== "emitter") throw new Error(emitter.path + ": expected an emitter");
      if (e.recipe) {
        if (doc.space !== "spatial" || source.output || source.execution === "compute")
          throw new Error(
            emitter.path + ".recipe: requires a spatial CPU program with its own outputs",
          );
        const recipe = defineEffect3D(e.recipe, source.program.id, space);
        const data = emitParticleProgram(recipe, emitter.path, "cpu");
        programData.set(id, data);
        programs.set(id, bindParticleProgram(data));
        continue;
      }
      for (const stage of stages) expand(emitter, stage, "");
      const passes = e.passes?.map((pass) => {
        if (pass.op !== "particles") return pass;
        const path = emitter.path + ".passes." + pass.id;
        return {
          ...pass,
          modules: pass.modules
            .filter((m) => m.enabled !== false)
            .map((m) =>
              assignment(
                m,
                emitter,
                path + "." + m.id,
                id + ".passes." + pass.id + "." + m.id,
                false,
              ),
            ),
        };
      });
      const system: Omit<ParticleProgram, "emitters"> = {
        ...(e.channels && { channels: e.channels }),
        ...(e.grids && { grids: e.grids }),
        ...(passes && { passes }),
      };
      const def: ProgramEmitter = {
        id: source.program.id,
        capacity: e.capacity,
        lifetime: e.lifetime,
        space,
        update,
        ...(e.bursts && { bursts: e.bursts }),
        ...(e.priority && { priority: e.priority }),
        ...(e.rate !== undefined && { rate: e.rate * (e.profiles?.[quality] ?? 1) }),
        ...(e.speed !== undefined && { speed: e.speed }),
        ...(e.distance !== undefined && { distance: e.distance }),
        ...(e.transform && { transform: e.transform }),
        ...(e.inheritVelocity !== undefined && { inheritVelocity: e.inheritVelocity }),
        ...(e.mask && { mask: e.mask }),
        ...(e.shape && { shape: e.shape }),
        ...(e.collision && { collision: e.collision }),
        ...(e.listen && { listen: e.listen }),
        ...(e.publish && { publish: e.publish }),
      };
      if (material) {
        const value = graph(resolve(material, root, at), "material", space, id + ".material");
        (stagesOf.render ??= []).push({ id: "$material", write: "$material", value });
      }
      const data = emitParticleProgram(
        { ...system, emitters: [{ ...def, ...stagesOf }] },
        emitter.path,
        source.execution ?? "cpu",
      );
      programData.set(id, data);
      program = bindParticleProgram(data);
      if (dependencies.size > 128) throw new Error(at + ": at most 128 graph resources");
    } catch (cause) {
      if (!(cause instanceof Error)) throw cause;
      throw new DataError(file, ["layers", index], "layer " + id + ": " + cause.message);
    }
    if (material && program.emitters[0]!.layout.slots.get("$material")?.width !== 1)
      throw new DataError(
        file,
        ["layers", index, "material"],
        `layer "${id}" material "${material.id}" must return scalar opacity`,
      );
    programs.set(id, program);
  }
  try {
    validateProgramRoutes(
      doc.layers.flatMap((layer) => {
        const program = programs.get(layer.id);
        return program ? Array.from({ length: layer.placement?.count ?? 1 }, () => program) : [];
      }),
    );
  } catch (cause) {
    if (!(cause instanceof Error)) throw cause;
    throw new DataError(file, ["layers"], cause.message);
  }
  const inputs = {
    parameters: values,
    constraints: Array.from(constraints, ([name, fields]) => [name, [...fields]] as const),
    used: [...used],
    uniforms,
  };
  return {
    ...bindVfxInputs(file, inputs, programs),
    locations,
    dependencies,
    definitions,
    inputs,
    programData,
  };
}

/** Check the authored alternatives together, even when only one will be shipped. */
export function compileVfxVariants(
  doc: VfxDoc,
  file: string,
  libraries: ReadonlyMap<string, VfxLibrary>,
) {
  const primary = compileVfxGraphs(doc, file, libraries);
  compileVfxShaders(doc, file, libraries, primary.definitions);
  const layers = doc.layers.map((layer) => {
    const { source } = layer;
    if (!("program" in source) || !source.fallback) return layer;
    return { ...layer, source: { program: source.fallback, output: source.output } };
  });
  if (layers.every((layer, i) => layer === doc.layers[i])) return [primary];
  const portable = compileVfxGraphs({ ...doc, layers }, file, libraries);
  for (const [index, layer] of layers.entries()) {
    if (layer === doc.layers[index]) continue;
    const original = primary.programs.get(layer.id)!.emitters[0]!.def;
    const alternate = portable.programs.get(layer.id)!.emitters[0]!.def;
    for (const channel of original.listen ?? []) {
      if (!alternate.listen?.includes(channel))
        throw new DataError(
          file,
          ["layers", index, "source", "fallback"],
          layer.id + ": fallback must listen to " + channel,
        );
    }
    for (const [event, channel] of Object.entries(original.publish ?? {})) {
      if (alternate.publish?.[event as keyof typeof alternate.publish] !== channel)
        throw new DataError(
          file,
          ["layers", index, "source", "fallback"],
          layer.id + ": fallback must publish " + event + " on " + channel,
        );
    }
  }
  return [primary, portable];
}
