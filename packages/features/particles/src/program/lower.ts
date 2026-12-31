import { detCos, detSin, detExp, hashString } from "@takten/math";
import type { CompiledParticleProgram, ProgramEmitter } from "./compile";
import type { ParticleComputeOptions } from "./compute";

export interface ComputePlan {
  readonly field?: NonNullable<ParticleComputeOptions["fields"]>[string];
  readonly def: ProgramEmitter;
  readonly config: Float32Array;
  readonly seed: number;
  readonly lifetime: number;
  readonly bursts: ReadonlyMap<number, number>;
  readonly output?: NonNullable<ParticleComputeOptions["outputs"]>[string];
}

/** A composed layer runs in isolation and cannot exchange channels with a CPU scene. */
export function computeLayerIssue(program: CompiledParticleProgram): string | undefined {
  const plans = lowerParticles(program);
  if (typeof plans === "string") return "compute support: " + plans;
  if (program.emitters.some(({ def }) => def.publish || def.listen?.length))
    return "CPU execution for cross-layer channels";
  return undefined;
}

export function lowerParticles(
  program: CompiledParticleProgram,
  options: ParticleComputeOptions = {},
): ComputePlan[] | string {
  const { system, emitters, bindings, passCount } = program;
  if (options.events) return "external event callback requires the CPU";
  if (options.anchorAt) return "moving anchors require CPU sampling";
  if (system.init.length || system.update.length || passCount)
    return "system modules and scheduled passes require the CPU";
  const source = bindings.inputs.find(
    (input) => input.kind !== "field" || !options.fields?.[input.name],
  );
  if (source)
    return (
      source.path + ": " + source.name + " requires a synchronous host " + source.kind + " sample"
    );
  if (emitters.length > 64) return "particle compute exceeds 64 emitters";
  for (const [id, out] of Object.entries(options.outputs ?? {})) {
    if (out.blend === "multiply" || out.blend === "subtract")
      return id + ": resident particle profile requires CPU execution for destination reads";
    if (
      !emitters.some((e) => e.def.id === id) ||
      !(out.size > 0 && Number.isFinite(Math.fround(out.size))) ||
      (out.origin !== undefined &&
        ![out.origin.x, out.origin.y, out.origin.z].every((value) =>
          Number.isFinite(Math.fround(value)),
        )) ||
      !Number.isInteger(out.layer) ||
      out.layer < 0 ||
      !Number.isInteger(out.color) ||
      out.color < 0 ||
      out.color > 0xffffff ||
      !(out.opacity === undefined || (out.opacity >= 0 && out.opacity <= 1))
    )
      throw new Error("invalid compute billboard: " + id);
  }
  const seed = hashString([options.copy ?? 0, options.cycle ?? 0].join("/"), options.seed);
  const plans: ComputePlan[] = [];
  const producers = new Set<string>();
  for (const { def, path, global, spawn, event, render, integrations, emission } of emitters) {
    if (def.outputs || def.collision || emission.axis)
      return path + ": spatial bindings, contacts and directed cones require the CPU";
    const lifetime = def.lifetime * 60;
    if (
      Math.abs(lifetime - Math.round(lifetime)) > 1e-9 ||
      Math.round(lifetime) < 1 ||
      lifetime > 0x7fffffff
    )
      return path + ": lifetime requires whole visual ticks";
    const bursts = new Map<number, number>();
    for (const burst of def.bursts ?? []) {
      const tick = Math.round(burst.at * 60);
      if (Math.abs(burst.at * 60 - tick) > 1e-9 || tick > 0x7fffffff)
        return path + ": burst requires a whole visual tick";
      bursts.set(tick, (bursts.get(tick) ?? 0) + burst.count);
    }
    if (
      def.rate ||
      def.distance ||
      global.init.length ||
      global.update.length ||
      spawn.length ||
      render.length
    )
      return path + ": compute requires bursts without host attribute stages";
    if ((def.listen?.length ?? 0) > 1 || def.publish?.external)
      return path + ": route requires CPU channel merging";
    for (const channel of Object.values(def.publish ?? {})) {
      if (producers.has(channel))
        return path + ": multiple producers on " + channel + " require CPU channel merging";
      producers.add(channel);
    }
    const callback = def.event?.find((e) => e.enabled !== false);
    if (
      event.length &&
      (event.length !== 1 ||
        callback?.write !== "velocity" ||
        callback.value !== "event.velocity" ||
        (callback.targets && !callback.targets.includes("compute")))
    )
      return path + ": event stage requires CPU";
    const config = new Float32Array(72);
    const { shape, speed } = emission;
    if (shape.kind === "sphere") config.set([shape.radius, 2, 0, 2]);
    if (shape.kind === "cone") config.set([0, 1 - detCos(shape.halfAngle), 0, 3]);
    if (shape.kind === "box") config.set([shape.halfSize.x, shape.halfSize.y, shape.halfSize.z, 1]);
    const forces = def.update?.filter((f) => f.enabled !== false) ?? [];
    const fieldOp = forces.find((f) => "op" in f && f.op === "field");
    const field =
      fieldOp && "op" in fieldOp && fieldOp.op === "field"
        ? options.fields?.[fieldOp.source]
        : undefined;
    if (field) {
      const reset = forces[0];
      const integrate = forces[2];
      if (
        !reset ||
        !("write" in reset) ||
        reset.write !== "velocity" ||
        typeof reset.value !== "object" ||
        "op" in reset.value ||
        reset.value.x !== 0 ||
        reset.value.y !== 0 ||
        reset.value.z !== 0 ||
        forces[1] !== fieldOp ||
        (integrate && (!("op" in integrate) || integrate.op !== "integrate")) ||
        forces.length > 3 ||
        forces.some((f) => f.targets && !f.targets.includes("compute"))
      )
        return path + ": device tracer requires zero velocity, field and integration";
      forces.length = 0;
    }
    const count = forces.length + (integrations ? 0 : 1);
    if (count > 16) return path + ": compute exceeds 16 motion operations";
    config.set([speed, count, event.length ? 1 : 0], 4);
    for (const [index, force] of forces.entries()) {
      const at = 8 + index * 4;
      const mismatch = path + ".update." + force.id + " requires CPU";
      if (!("op" in force) || (force.targets && !force.targets.includes("compute")))
        return mismatch;
      switch (force.op) {
        case "integrate":
          break;
        case "gravity":
          config.set([force.acceleration.x, force.acceleration.y, force.acceleration.z, 1], at);
          break;
        case "drag":
          config.set([detExp(Math.max(-708, -force.rate / 60)), 0, 0, 2], at);
          break;
        case "attract":
          config.set([force.strength, 0, 0, 3], at);
          break;
        case "orbit":
          config.set([detCos(force.rate / 60), detSin(force.rate / 60), 0, 4], at);
          break;
        case "radius":
          config.set([force.radius, 0, 0, 5], at);
          break;
        default:
          return mismatch;
      }
    }
    if (!config.every(Number.isFinite)) return path + ": value outside compute f32 range";
    plans.push({
      def,
      field,
      config,
      lifetime: Math.round(lifetime),
      bursts,
      seed: hashString(def.id, seed),
      output: options.outputs?.[def.id],
    });
  }
  for (const { def } of plans) {
    const input = def.listen?.[0];
    if (input && !producers.has(input))
      return def.id + ": route " + input + " requires an external producer";
  }
  return plans;
}
