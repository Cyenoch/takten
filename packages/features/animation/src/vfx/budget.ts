import { DataError } from "@takten/assets";
import {
  MAX_DEPTH,
  authoredPlacement,
  prewarmTicks,
  type ParticleEffect,
  type ParticleEffectDef,
  type CompiledParticleProgram,
} from "@takten/particles";

import { effectLimits, type QualityTier } from "@takten/render";
import type { VfxDoc, VfxOptions } from "./types";

// Per play, before tier admission. Repeated bursts also cost work in ticks with no births.
const MAX_CAPACITY = 16_384;
const MAX_BIRTHS = 65_536;
const MAX_TRAIL_POINTS = 262_144;
const MAX_BURSTS = 1_024;
const MAX_PREWARM_STEPS = 16_384;

/** Bound one complete generation without expanding the burst schedule or allocating playbacks. */
export function validateVfxBudget(
  doc: VfxDoc,
  file: string,
  resolve: (source: string | ParticleEffectDef, layerIndex: number) => ParticleEffect,
  overrides?: VfxOptions["overrides"],
  programs?: ReadonlyMap<string, CompiledParticleProgram>,
  quality: QualityTier = "high",
): void {
  const limits = effectLimits[quality];
  const changes: {
    time: number;
    sign: 1 | -1;
    plan: CompiledParticleProgram;
    fail: (reason: string) => never;
  }[] = [];
  let programCapacity = 0;
  let capacity = 0;
  let births = 0;
  let points = 0;
  let bursts = 0;
  let warmSteps = 0;
  for (const [index, layer] of doc.layers.entries()) {
    const { source } = layer;
    if ("program" in source) {
      const copies = layer.placement?.count ?? 1;
      const fail = (reason: string): never => {
        throw new DataError(
          file,
          ["layers", index, "source", "program"],
          `layer "${layer.id}" (${source.program.id}): ${reason}`,
        );
      };
      const plan = programs?.get(layer.id) ?? fail("missing compiled emitter");
      // Compute storage depends on the device layout and is reserved by that backend.
      if (source.execution !== "compute") {
        for (let slot = 0; slot < copies; slot++) {
          const time = layer.start + slot * (layer.placement?.stagger ?? 0);
          changes.push(
            { time, sign: 1, plan, fail },
            { time: time + layer.duration, sign: -1, plan, fail },
          );
        }
      }
      for (const { def } of plan.emitters) {
        programCapacity += copies * def.capacity;
        if (programCapacity > 65_536) fail("expanded program capacity exceeds 65536");
        const scale = def.outputs ? (overrides?.[layer.id]?.countScale ?? 1) : 1;
        if (!Number.isFinite(scale) || scale < 0) fail("expected a finite non-negative countScale");
        const rate = (def.rate ?? 0) * scale;
        if (rate > MAX_BIRTHS * 60)
          fail(`scaled emission exceeds ${MAX_BIRTHS} particles per tick`);
        births += copies * Math.ceil(rate * layer.duration);
        if (births > MAX_BIRTHS) fail(`expanded emission exceeds ${MAX_BIRTHS} particles`);
        for (const burst of def.bursts ?? []) {
          bursts += copies;
          births += copies * Math.round(burst.count * scale);
          if (bursts > MAX_BURSTS || births > MAX_BIRTHS) fail("expanded burst budget exceeded");
        }
      }
      continue;
    }
    if (!("recipe" in source || "particle" in source)) continue;
    const field = "recipe" in source ? "recipe" : "particle";
    const root = "recipe" in source ? source.recipe : source.particle;
    const fail = (message: string): never => {
      throw new DataError(
        file,
        ["layers", index, "source", field],
        `layer "${layer.id}" (${root}): ${message}`,
      );
    };
    const copies = layer.placement?.count ?? 1;
    const scale = (layer.countScale ?? 1) * (overrides?.[layer.id]?.countScale ?? 1);
    if (!Number.isFinite(scale) || scale < 0) fail("expected a finite non-negative countScale");
    const seen = new Set<string | ParticleEffectDef>();
    let next: string | ParticleEffectDef = root;
    let count = 0;
    for (;;) {
      if (seen.has(next)) fail(`onDeath.effect cycle at "${next}"`);
      if (seen.size > MAX_DEPTH) fail(`onDeath chain exceeds ${MAX_DEPTH} children`);
      seen.add(next);
      let effect: ParticleEffect;
      try {
        effect = resolve(next, index);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return fail(error.message);
      }
      if (effect.walls) fail("collision.walls requires scene history");
      if (effect.loop) fail("loop must be false for a finite effect");
      capacity += effect.max * copies;
      if (capacity > MAX_CAPACITY) fail(`expanded particle capacity exceeds ${MAX_CAPACITY}`);
      if (seen.size === 1) {
        if (effect.prewarm > 10) fail("prewarm exceeds 10 seconds");
        // Prewarm runs synchronously on entry, including when seeking backwards.
        warmSteps += prewarmTicks(effect.prewarm) * effect.max * copies;
        if (warmSteps > MAX_PREWARM_STEPS)
          fail(`expanded prewarm exceeds ${MAX_PREWARM_STEPS} particle steps`);
        const seconds = Math.min(layer.duration + effect.prewarm, effect.duration);
        count = Math.ceil(effect.rate * seconds * scale);
        for (const burst of effect.bursts) {
          bursts += burst.times * copies;
          if (bursts > MAX_BURSTS) fail(`expanded bursts exceed ${MAX_BURSTS}`);
          count += Math.round(burst.count * scale) * burst.times;
        }
      } else {
        // A death child emits only through emitAt, once per death, with no independent schedule.
        const unsupported = authoredPlacement(effect);
        if (unsupported) fail(`onDeath cannot play a child with authored ${unsupported}`);
      }
      births += count * copies;
      if (!(births <= MAX_BIRTHS)) fail(`expanded emission exceeds ${MAX_BIRTHS} particles`);
      points += count * copies * (effect.trail?.points ?? 0);
      if (points > MAX_TRAIL_POINTS) fail(`expanded trail points exceed ${MAX_TRAIL_POINTS}`);
      if (!effect.onDeath) break;
      count *= effect.onDeath.count;
      next = effect.onDeath.effect;
    }
  }
  // An ending window relinquishes its buffers before another starts at the same time.
  changes.sort((a, b) => a.time - b.time || a.sign - b.sign);
  let bytes = 0,
    work = 0;
  for (const { sign, plan, fail } of changes) {
    bytes += sign * plan.allocatedBytes;
    work += sign * plan.maxWork;
    if (bytes > limits.programBytes) fail(quality + " program bytes exceed " + limits.programBytes);
    if (work > limits.workPerTick)
      fail(quality + " pass work exceeds " + limits.workPerTick + " visits per tick");
  }
}
