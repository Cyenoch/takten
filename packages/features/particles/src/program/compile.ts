import { DataReader } from "@takten/assets";
import { compilePasses, type ProgramGrid, type ProgramPass } from "./passes";
import { validateRoutes, type EventKind } from "./events";
import { compileEmission, HZ, type ProgramShape } from "./emission";
import { Bindings } from "./sources";
import { compileMotion, type Force } from "./motion";
import { hashString, type Vec3 } from "@takten/math";
import type { Instruction } from "./instructions";
import { bindParticleProgram, bindParticleScalars } from "./bind";
import { cloneSourceValue } from "../effect";
import { readCurve, type Curve } from "@takten/tween";
import { validateVisuals, type ParticleVisual3D, type ContactPlane } from "../recipe3D";
import type { ParticlePriority } from "../budget";

export type ProgramExpression =
  | number
  | string
  | Readonly<Vec3>
  | { readonly op: "parameter"; readonly name: string; readonly initial: number | Readonly<Vec3> }
  | { readonly op: "curve"; readonly source: string; readonly at: ProgramExpression }
  | { readonly op: "ageCurve"; readonly keys: Curve }
  | { readonly op: "random"; readonly lane: number }
  | { readonly op: "normalize"; readonly vector: ProgramExpression }
  | {
      readonly op: "add" | "subtract" | "multiply" | "cross" | "dot";
      readonly left: ProgramExpression;
      readonly right: ProgramExpression;
    };

interface ModuleHeader {
  readonly id: string;
  readonly enabled?: boolean;

  readonly unit?: string;
  readonly space?: "world" | "local";
  readonly targets?: readonly ("cpu" | "compute")[];
}

export interface ProgramModule extends ModuleHeader {
  readonly write: string;
  readonly value: ProgramExpression;
}
export type ProgramMotion = ModuleHeader & Force;

interface Stages {
  readonly init?: readonly ProgramModule[];
  readonly update?: readonly ProgramModule[];
}

export interface ProgramEmitter {
  readonly seed?: number;
  readonly outputs?: readonly ParticleVisual3D[];
  readonly collision?: { readonly bounce: number; readonly friction?: number } & (
    | {
        readonly source: string;
        readonly radius?: number;
        readonly layers?: number;
        readonly alternative?: ContactPlane;
      }
    | { readonly plane: ContactPlane }
  );
  readonly listen?: readonly string[];
  readonly publish?: Partial<Readonly<Record<EventKind, string>>>;
  readonly event?: readonly ProgramModule[];
  readonly emitterInit?: readonly ProgramModule[];
  readonly emitterUpdate?: readonly ProgramModule[];
  readonly update?: readonly (ProgramModule | ProgramMotion)[];
  readonly id: string;
  readonly priority?: ParticlePriority;
  readonly rate?: number;
  readonly distance?: number;
  readonly transform?: string;
  readonly mask?: string;
  readonly speed?: number;
  readonly inheritVelocity?: number;
  readonly shape?: ProgramShape;
  readonly capacity: number;
  readonly lifetime: number;
  readonly bursts?: readonly { readonly at: number; readonly count: number }[];
  readonly spawn?: readonly ProgramModule[];
  readonly render?: readonly ProgramModule[];
  readonly space?: "local" | "world";
}

export interface ParticleProgram extends Stages {
  readonly grids?: readonly ProgramGrid[];
  readonly passes?: readonly ProgramPass[];
  readonly channels?: Readonly<Record<string, number>>;
  readonly emitters: readonly ProgramEmitter[];
}

export interface Slot {
  readonly index: number;
  readonly width: number;
  readonly unit?: string;
  readonly space?: string;
}

export class Layout {
  readonly slots = new Map<string, Slot>();
  readonly time: number;
  readonly dt: number;
  size = 0;
  scratch = 0;

  add(name: string, width: number, unit?: string, space?: string) {
    const index = this.size;
    this.slots.set(name, { index, width, unit, space });
    this.size += width;
    return index;
  }

  // A stage skipped on some birth paths can have local intermediates, but only
  // attributes initialized on every path are available to the following stages.
  endLocals(start: number) {
    if (start === this.size) return;
    for (const [name, slot] of this.slots) {
      if (slot.index >= start) this.slots.delete(name);
    }
  }

  constructor(
    readonly bindings: Bindings,
    space?: string,
  ) {
    if (space) {
      this.add("id", 1);
      this.add("age", 1, "s");
      this.add("lifetime", 1, "s");
      this.add("position", 3, "m", space);
      this.add("velocity", 3, "m/s", space);
      this.add("angle", 1, "rad");
      this.add("spin", 1, "rad/s");
    }
    this.time = this.add("time", 1, "s");
    this.dt = this.add("dt", 1, "s");
  }
}

function compileStage(
  layout: Layout,
  modules: readonly (ProgramModule | ProgramMotion)[] | undefined,
  path: string,
  space?: string,
  readonlyUntil = 0,
): Instruction[] {
  const operations: Instruction[] = [];
  const ids = new Set<string>();
  for (const module of modules ?? []) {
    const where = path + "." + module.id;
    if (!module.id || ids.has(module.id)) throw new Error(where + ": expected unique module id");
    ids.add(module.id);
    if (module.enabled === false) continue;
    if (module.targets && !module.targets.includes("cpu"))
      throw new Error(where + ": cpu target unavailable");
    if (module.space && module.space !== space)
      throw new Error(where + ": expected space " + space);
    if ("op" in module) {
      if (!space) throw new Error(where + ": motion requires a particle update");
      operations.push({
        op: "motion",
        force: compileMotion(module, where, layout.bindings, space),
        dt: layout.dt,
      });
      continue;
    }
    const name = module.write;
    const previous = layout.slots.get(name);
    if (
      !name ||
      name.includes(".") ||
      name === "time" ||
      name === "dt" ||
      name === "id" ||
      name === "age" ||
      (previous && previous.index < readonlyUntil)
    )
      throw new Error(where + ": invalid write " + name);
    // Each expression is lowered once, in dependency order. Negative offsets
    // address reusable scratch at the end of the finalized register layout.
    let used = 0;
    const temp = (width: number) => {
      used += width;
      return { index: -used, width };
    };
    const read = (expr: ProgramExpression, port: string, depth = 0): Slot => {
      if (depth > 32 || operations.length > 4096)
        throw new Error(port + ": expression limit exceeded");
      if (typeof expr === "string") {
        const slot = layout.slots.get(expr);
        if (!slot) throw new Error(port + ": read before initialization of " + expr);
        return slot;
      }
      if (typeof expr === "number") {
        const number = new DataReader(expr, port).number();
        const out = temp(1);
        operations.push({ op: "constant", out: out.index, value: number });
        return out;
      }
      if (!("op" in expr)) {
        const out = temp(3);
        const vector = [expr.x, expr.y, expr.z].map((n) => new DataReader(n, port).number());
        operations.push({ op: "vector", out: out.index, value: vector });
        return out;
      }
      if (expr.op === "parameter") {
        layout.bindings.parameters.add(expr.name);
        const out = read(expr.initial, port, depth);
        operations.push({ op: "parameter", name: expr.name, out, time: layout.time, port });
        return out;
      }
      if (expr.op === "curve") {
        const at = read(expr.at, port + ".at", depth + 1);
        if (at.width !== 1) throw new Error(port + ": expected scalar curve input");
        const curve = layout.bindings.require(expr.source, "curve", port);
        const out = temp(1);
        operations.push({ op: "curve", curve, at: at.index, out: out.index });
        return out;
      }
      if (expr.op === "ageCurve") {
        const out = temp(1);
        const age = layout.slots.get("age"),
          life = layout.slots.get("lifetime");
        if (!age || !life) throw new Error(port + ": ageCurve requires particle age and lifetime");
        operations.push({
          op: "ageCurve",
          keys: readCurve(new DataReader(expr.keys, port + ".keys")),
          age: age.index,
          life: life.index,
          out: out.index,
        });
        return out;
      }
      if (expr.op === "random") {
        const out = temp(1);
        const lane = new DataReader(expr.lane, port + ".lane").integer(0, 0xffffffff);
        const key = hashString(module.id);
        operations.push({ op: "random", key, lane, out: out.index });
        return out;
      }
      const a = read(
        expr.op === "normalize" ? expr.vector : expr.left,
        port + (expr.op === "normalize" ? ".vector" : ".left"),
        depth + 1,
      );
      if (expr.op === "normalize") {
        if (a.width !== 3) throw new Error(port + ": normalize requires a vector");
        const out = temp(3);
        operations.push({ op: "normalize", a: a.index, out: out.index });
        return { ...out, space: a.space };
      }
      const b = read(expr.right, port + ".right", depth + 1);
      const op = expr.op;
      if (a.space && b.space && a.space !== b.space)
        throw new Error(port + ": incompatible spaces");
      if (op === "cross" || op === "dot") {
        if (a.width !== 3 || b.width !== 3) throw new Error(port + ": expected two vectors");
        const out = temp(op === "cross" ? 3 : 1);
        operations.push({ op, a: a.index, b: b.index, out: out.index });
        return out;
      }
      if (op !== "multiply" && op !== "add" && op !== "subtract")
        throw new Error(port + ": unsupported operation " + op);
      if (op !== "multiply" && (a.width !== b.width || (a.unit && b.unit && a.unit !== b.unit)))
        throw new Error(port + ": incompatible quantities");
      const out = temp(Math.max(a.width, b.width));
      operations.push({ op, a, b, out });
      return {
        ...out,
        unit: op === "multiply" ? undefined : (a.unit ?? b.unit),
        space: a.space ?? b.space,
      };
    };
    const value = read(module.value, where + ".value");
    const unit = module.unit ?? previous?.unit;
    if (
      (previous && previous.width !== value.width) ||
      (previous?.space && value.space && value.space !== previous.space) ||
      (unit && value.unit && unit !== value.unit) ||
      (previous?.unit && unit !== previous.unit)
    )
      throw new Error(
        where +
          ".value: incompatible quantity for " +
          name +
          " (expected " +
          (previous?.unit ?? unit ?? "width " + previous?.width) +
          ", got " +
          (module.unit ?? value.unit ?? "width " + value.width) +
          ")",
      );
    const index =
      previous?.index ??
      layout.add(name, value.width, unit ?? value.unit, module.space ?? value.space);
    layout.scratch = Math.max(layout.scratch, used);
    operations.push({ op: "write", value, index, where, name });
  }
  return operations;
}

function globals(bindings: Bindings, owner: Stages, path: string, parent?: Layout) {
  const layout = new Layout(bindings);
  const parentOffset = parent ? inherit(layout, parent, "system.") : 0;
  const init = compileStage(layout, owner.init, path + ".init");
  const update = compileStage(layout, owner.update, path + ".update");
  return { layout, init, update, parentOffset };
}

function inherit(layout: Layout, parent: Layout, prefix: string) {
  const start = layout.size;
  for (const [name, slot] of parent.slots)
    layout.add(prefix + name, slot.width, slot.unit, slot.space);
  return start;
}

function registers({ slots, size, scratch, time, dt }: Layout) {
  return { slots: [...slots], size, scratch, time, dt };
}

function globalData(global: ReturnType<typeof globals>) {
  return { ...global, layout: registers(global.layout) };
}

export function emitParticleProgram(
  input: ParticleProgram,
  source: string,
  target: "cpu" | "compute" | "both",
) {
  const program = cloneSourceValue(input);
  const bindings = new Bindings();
  const system = globals(bindings, program, source);
  const ids = new Set<string>();
  let capacity = 0;
  const emitters = program.emitters.map((def) => {
    const path = source + ".emitters." + def.id;
    if (!def.id || ids.has(def.id)) throw new Error(path + ": expected unique emitter id");
    ids.add(def.id);
    const reader = new DataReader(def, path);
    reader.optional("priority", (r) => r.oneOf(["ambient", "secondary", "impact"]), undefined);
    reader.optional("space", (r) => r.oneOf(["local", "world"]), undefined);
    capacity += reader.at("capacity").integer(1, 65536);
    if (capacity > 65536) reader.fail("program capacity exceeds 65536");
    reader.at("lifetime").number(Number.MIN_VALUE);
    const requested = new Map<number, number>();
    for (const burst of reader.optional("bursts", (r) => r.list(), [])) {
      const tick = Math.ceil(burst.at("at").number(0) * HZ - 1e-9);
      const total = (requested.get(tick) ?? 0) + burst.at("count").integer(1, 65536);
      if (total > 65536) burst.fail("burst requests exceed 65536 per tick");
      requested.set(tick, total);
    }
    const global = globals(
      bindings,
      { init: def.emitterInit, update: def.emitterUpdate },
      path + ".emitter",
      system.layout,
    );
    const space = def.space ?? "world";
    const layout = new Layout(bindings, space);
    // Emitter registers already include the system. Copy only one shared block per tick.
    const emitterOffset = layout.size;
    for (const [name, attr] of global.layout.slots) {
      const key = name.startsWith("system.") ? name : "emitter." + name;
      layout.add(key, attr.width, attr.unit, attr.space);
    }
    const customOffset = layout.size;
    const spawn = compileStage(layout, def.spawn, path + ".spawn", space);
    const eventOffset = layout.size;
    if (def.listen?.length || def.event?.length) {
      layout.add("event.position", 3, "m", "world");
      layout.add("event.velocity", 3, "m/s", "world");
      layout.add("event.normal", 3, undefined, "world");
      layout.add("event.time", 1, "s");
    }
    const event = compileStage(layout, def.event, path + ".event", space);
    if (def.bursts?.length || def.rate || def.distance) layout.endLocals(eventOffset);
    const contacted = def.collision ? layout.add("contact.recorded", 1) : -1;
    const contacts =
      def.collision && "source" in def.collision
        ? bindings.require(
            def.collision.source,
            "contacts",
            path + ".collision",
            space,
            !!def.collision.alternative,
          )
        : undefined;
    if (def.collision) {
      const hit = reader.at("collision");
      hit.at("bounce").number(0, 1);
      hit.optional("friction", (v) => v.number(0, 1), 0);
    }
    if (def.publish?.contact && !def.collision)
      reader.at("publish").fail("contact requires collision");
    const updateOffset = layout.size;
    const update = compileStage(layout, def.update, path + ".update", space);
    layout.endLocals(updateOffset);
    const integrations =
      def.update?.filter((m) => m.enabled !== false && "op" in m && m.op === "integrate").length ??
      0;
    if (integrations > 1) reader.at("update").fail("expected at most one integration");
    const render: Instruction[] = [];
    const emission = compileEmission(def, path, bindings);
    return {
      def,
      global,
      layout,
      emission,
      eventOffset,
      event,
      contacted,
      contacts,
      integrations,
      customOffset,
      persistent: [] as number[],
      emitterOffset,
      spawn,
      update,
      render,
      path,
    };
  });
  const { steps, gridBytes, maxWork } = compilePasses(
    program.grids ?? [],
    program.passes ?? [],
    emitters,
    source,
    compileStage,
  );
  const frameSize = (layout: Layout) => layout.size + layout.scratch;
  let scalars = frameSize(system.layout);
  for (const emitter of emitters) {
    const { layout, path, def } = emitter;
    emitter.render = compileStage(
      layout,
      def.render,
      path + ".render",
      def.space ?? "world",
      layout.size,
    );
    if (def.outputs)
      validateVisuals(
        new DataReader(def.outputs, path + ".outputs"),
        layout.slots,
        def.space ?? "world",
      );
    if (layout.size > 256) throw new Error(path + ": attribute limit exceeds 256");
    for (const { index, width } of layout.slots.values()) {
      if (index >= layout.time && index < emitter.customOffset) continue;
      for (let i = index; i < index + width; i++) emitter.persistent.push(i);
    }
    scalars +=
      frameSize(layout) +
      frameSize(emitter.global.layout) +
      emitter.persistent.length * def.capacity;
  }
  const channels = program.channels ?? {};
  validateRoutes([{ emitters, channels }]);
  return {
    system: globalData(system),
    emitters: emitters.map(({ global, layout, def, ...emitter }) => {
      // Device lowering also needs the supported force sequence and event route.
      const {
        spawn: _spawn,
        render: _render,
        emitterInit: _init,
        emitterUpdate: _update,
        update,
        event,
        ...settings
      } = def;
      const runtime: ProgramEmitter =
        target === "both" ? def : target === "compute" ? { ...settings, update, event } : settings;
      return {
        ...emitter,
        def: runtime,
        global: globalData(global),
        layout: registers(layout),
      };
    }),
    inputs: bindings.inputs,
    parameters: [...bindings.parameters],
    channels,
    grids: program.grids ?? [],
    steps,
    maxWork,
    allocatedBytes: gridBytes + scalars * Float64Array.BYTES_PER_ELEMENT,
  };
}

export type ParticleProgramData = ReturnType<typeof emitParticleProgram>;

export function compileParticleProgram(input: ParticleProgram, source = "particle program") {
  return bindParticleProgram(emitParticleProgram(input, source, "both"));
}

export type CompiledParticleProgram = ReturnType<typeof bindParticleProgram>;
export type CompiledEmitter = CompiledParticleProgram["emitters"][number];

/** A material reads time and curve inputs using the same operations as a particle stage. */
export function emitParticleScalars(modules: readonly ProgramModule[], path: string) {
  const bindings = new Bindings();
  const { layout, update } = globals(bindings, { update: modules }, path);
  const outputs = modules.map(({ write }) => {
    const slot = layout.slots.get(write)!;
    if (slot.width !== 1) throw new Error(path + "." + write + ": expected a scalar uniform");
    return { write, index: slot.index };
  });
  return {
    inputs: bindings.inputs,
    parameters: [...bindings.parameters],
    layout: registers(layout),
    update,
    outputs,
  };
}

export type ParticleScalarData = ReturnType<typeof emitParticleScalars>;

export function compileParticleScalars(modules: readonly ProgramModule[], path: string) {
  return bindParticleScalars(emitParticleScalars(modules, path));
}
