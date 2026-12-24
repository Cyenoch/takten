import type { RawResourceDef, World } from "@takten/ecs";
import { logger } from "@takten/log";

const log = logger("replay");

/** What went into one step and what came out. */
export interface RecordedStep {
  /** The input resources as the step saw them, one after the other. Equal neighbours share one array. */
  readonly input: Uint8Array;
  /** `world.stateHash()` after the step. */
  readonly hash: number;
}

export interface RecordedResource {
  readonly name: string;
  readonly byteLength: number;
}

/** A World, packed by `packState`. */
export interface RecordedState {
  /** Size of the World it belongs to. */
  readonly byteLength: number;
  readonly packed: Uint8Array;
}

export interface Recording {
  readonly formatVersion: typeof FORMAT_VERSION;
  /** Identifies the source documents, e.g. `contentHash` of `@takten/scene`. */
  readonly contentHash: string;
  /** Identifies the build of the simulation code. */
  readonly codeHash: string;
  /** Fingerprint of components, relations, resources and `maxEntities`; see `replayPlugin`. */
  readonly layoutHash: string;
  readonly seed: number;
  /** Steps per second. */
  readonly stepRate: number;
  readonly inputs: readonly RecordedResource[];
  /** `app.stepIndex` before the first recorded step. */
  readonly firstStep: number;
  /** State hash before the first recorded step. */
  readonly initialHash: number;
  /** The World before the first recorded step. Null if that is the spawned scene, which a replay spawns itself. */
  readonly state: RecordedState | null;
  /** `steps[i]` is step `firstStep + i`. */
  readonly steps: readonly RecordedStep[];
}

export const FORMAT_VERSION = 3;

export type ReplayErrorCode =
  | "BAD_FORMAT"
  | "LAYOUT_MISMATCH"
  | "SETUP_MISMATCH"
  /** The App cannot go back in time: a backend keeps state that snapshots do not cover. */
  | "CANNOT_RESTORE";

export class ReplayError extends Error {
  readonly code: ReplayErrorCode;

  constructor(code: ReplayErrorCode, message: string) {
    super(`[replay:${code}] ${message}`);
    this.name = "ReplayError";
    this.code = code;
  }
}

export function hex(hash: number): string {
  return hash.toString(16).padStart(8, "0");
}

export function inputByteLength(inputs: readonly RecordedResource[]): number {
  return inputs.reduce((sum, r) => sum + r.byteLength, 0);
}

export function readInputs(
  world: World,
  defs: readonly RawResourceDef[],
  out: Uint8Array = new Uint8Array(inputByteLength(defs)),
): Uint8Array {
  let at = 0;
  for (const def of defs) {
    out.set(world.readRawResource(def), at);
    at += def.byteLength;
  }
  return out;
}

export function writeInputs(
  world: World,
  defs: readonly RawResourceDef[],
  bytes: Uint8Array,
): void {
  let at = 0;
  for (const def of defs) {
    world.rawResource(def).set(bytes.subarray(at, at + def.byteLength));
    at += def.byteLength;
  }
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * Resolves the subset of `defs` that are registered on `world`.
 * When `strict` is true, throws `RESOURCE_NOT_REGISTERED` if any resource in `defs` is missing.
 */
export function resolveInputs(
  world: World,
  defs: readonly RawResourceDef[],
  strict = false,
): readonly RawResourceDef[] {
  if (strict) {
    for (const def of defs) world.readRawResource(def);
    return defs;
  }
  const active = defs.filter((def) => world.hasResource(def));
  if (defs.length > 0 && active.length === 0) {
    log.warn(
      "none of the {count} configured input resources are registered in this World; recording or replaying 0 input bytes",
      { count: defs.length },
    );
  } else if (active.length < defs.length) {
    log.debug("skipping {skipped} unregistered input resources in this World", {
      skipped: defs.length - active.length,
    });
  }
  return active;
}
