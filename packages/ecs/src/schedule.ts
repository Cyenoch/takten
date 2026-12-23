import { EcsError } from "./types";
import type { World } from "./world";

export type SystemFn = (world: World, dt: number) => void;

type PhaseItem =
  | { readonly kind: "system"; readonly name: string; readonly fn: SystemFn; enabled: boolean }
  | { readonly kind: "flush" };

interface PhaseRecord {
  readonly name: string;
  readonly autoFlush: boolean;
  enabled: boolean;
  readonly items: PhaseItem[];
}

export interface PhaseOptions {
  readonly autoFlush?: boolean;
}

/**
 * Deterministic, explicit-order Phase / System / Flush execution pipeline.
 * Runs completely synchronously with zero per-step heap allocations.
 */
export class Schedule {
  private readonly world: World;
  private readonly phases: PhaseRecord[] = [];
  private readonly phaseByName = new Map<string, PhaseRecord>();

  constructor(world: World) {
    this.world = world;
  }

  addPhase(name: string, options?: PhaseOptions): this {
    if (!name) {
      throw new EcsError("INVALID_CONFIG", "Phase name must be a non-empty string");
    }
    if (this.phaseByName.has(name)) {
      throw new EcsError("INVALID_CONFIG", `Phase "${name}" is already registered`);
    }
    const record: PhaseRecord = {
      name,
      autoFlush: options?.autoFlush ?? false,
      enabled: true,
      items: [],
    };
    this.phases.push(record);
    this.phaseByName.set(name, record);
    return this;
  }

  private requirePhase(name: string): PhaseRecord {
    const phase = this.phaseByName.get(name);
    if (phase === undefined) {
      throw new EcsError("INVALID_CONFIG", `Phase "${name}" is not registered in this Schedule`);
    }
    return phase;
  }

  addSystem(phase: string, name: string, fn: SystemFn): this {
    if (!name) {
      throw new EcsError("INVALID_CONFIG", "System name must be a non-empty string");
    }
    const record = this.requirePhase(phase);
    // `setSystemEnabled` addresses a system by (phase, name), so the pair must be unique.
    if (record.items.some((item) => item.kind === "system" && item.name === name)) {
      throw new EcsError(
        "INVALID_CONFIG",
        `System "${name}" is already registered in phase "${phase}"`,
      );
    }
    record.items.push({ kind: "system", name, fn, enabled: true });
    return this;
  }

  addFlush(phase: string): this {
    const record = this.requirePhase(phase);
    record.items.push({ kind: "flush" });
    return this;
  }

  setPhaseEnabled(name: string, enabled: boolean): this {
    this.requirePhase(name).enabled = enabled;
    return this;
  }

  setSystemEnabled(phase: string, name: string, enabled: boolean): this {
    const record = this.requirePhase(phase);
    let found = false;
    for (let i = 0; i < record.items.length; i++) {
      const item = record.items[i] as PhaseItem;
      if (item.kind === "system" && item.name === name) {
        item.enabled = enabled;
        found = true;
      }
    }
    if (!found) {
      throw new EcsError("INVALID_CONFIG", `System "${name}" not found in phase "${phase}"`);
    }
    return this;
  }

  run(dt: number): void {
    const world = this.world;
    world.assertCanStep();
    const phases = this.phases;
    for (let p = 0; p < phases.length; p++) {
      const phase = phases[p] as PhaseRecord;
      if (!phase.enabled) continue;
      const items = phase.items;
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as PhaseItem;
        if (item.kind === "flush") {
          world.flush();
        } else if (item.enabled) {
          item.fn(world, dt);
        }
      }
      if (phase.autoFlush) {
        world.flush();
      }
    }
  }
}

export function createSchedule(world: World): Schedule {
  return new Schedule(world);
}
