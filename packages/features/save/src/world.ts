import { ARENA_FORMAT, EcsError, type World } from "@takten/ecs";
import { Result, Schema as EffectSchema } from "effect";
import { Base64 } from "effect/encoding";

import { saveError } from "./errors";

/**
 * Format version of `WorldSnapshot` (`2`: 31-bit static asset handle partition `0x0000_0001..0x7fff_ffff`).
 * Pre-v2 snapshots (missing `version` or `version < 2`) may embed legacy unmasked 32-bit asset handles
 * (with bit 31 set) in ECS `u32` component fields and are rejected at the save/restore boundary.
 */
export const WORLD_SNAPSHOT_VERSION = 2;

const defineSnapshot = () =>
  EffectSchema.Struct({
    /** Snapshot & embedded asset-handle encoding version (`WORLD_SNAPSHOT_VERSION`). */
    version: EffectSchema.Literal(WORLD_SNAPSHOT_VERSION),
    byteLength: EffectSchema.Int.check(EffectSchema.isGreaterThanOrEqualTo(0)),
    /** Base64 of a snapshot with its runs of zeros packed. */
    bytes: EffectSchema.String,
  });

/** Put this into a save schema to store a whole World. */
// A pure call, so that games without world saves do not ship this module.
export const worldSnapshot = /* @__PURE__ */ defineSnapshot();
export type WorldSnapshot = (typeof worldSnapshot)["Type"];

/** Shorter runs of zeros are cheaper to store as they are. */
const MIN_RUN = 4;

/**
 * Much of a snapshot is zero. The packed form repeats: number of plain bytes, those bytes, number
 * of zeros; numbers are written seven bits at a time, lowest first.
 */
function pack(bytes: Uint8Array): number[] {
  const out: number[] = [];
  const number = (n: number) => {
    for (; n > 127; n >>>= 7) out.push((n & 127) | 128);
    out.push(n);
  };
  let plain = 0;
  let i = 0;
  while (i < bytes.length) {
    let end = i;
    while (end < bytes.length && bytes[end] === 0) end++;
    if (end - i < MIN_RUN && end < bytes.length) {
      i = end + 1;
      continue;
    }
    number(i - plain);
    for (let k = plain; k < i; k++) out.push(bytes[k] as number);
    number(end - i);
    plain = i = end;
  }
  if (plain < bytes.length) {
    number(bytes.length - plain);
    for (let k = plain; k < bytes.length; k++) out.push(bytes[k] as number);
    number(0);
  }
  return out;
}

function unpack(packed: Uint8Array, byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  let at = 0;
  let to = 0;
  const corrupt = () =>
    saveError("CORRUPT", "world snapshot", `the content is not ${byteLength} bytes long`);
  const number = () => {
    let n = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      if (at >= packed.length) throw corrupt();
      const byte = packed[at++] as number;
      if (shift === 28 && byte > 7) throw corrupt();
      n |= (byte & 127) << shift;
      if (byte < 128) return n;
    }
    throw corrupt();
  };
  while (at < packed.length) {
    const plain = number();
    if (plain > packed.length - at || plain > byteLength - to) throw corrupt();
    for (let i = 0; i < plain; i++) bytes[to++] = packed[at++] as number;
    const zeros = number();
    if (zeros > byteLength - to) throw corrupt();
    to += zeros;
  }
  if (at !== packed.length || to !== byteLength) throw corrupt();
  return bytes;
}

/** Everything in the Arena between two steps: entities, components, relations, Arena resources, the RNG. */
export function captureWorld(world: World): WorldSnapshot {
  const bytes = world.snapshot();
  return {
    version: WORLD_SNAPSHOT_VERSION,
    byteLength: bytes.length,
    bytes: Base64.encode(Uint8Array.from(pack(bytes))),
  };
}

/** Puts a captured World back. Throws `WORLD_LAYOUT`, leaving `world` as it is, if its version or layout is not the same. */
export function restoreWorld(world: World, snapshot: WorldSnapshot): void {
  const actualVersion = (snapshot as { readonly version?: unknown }).version;
  if (actualVersion !== WORLD_SNAPSHOT_VERSION) {
    throw saveError(
      "WORLD_LAYOUT",
      "world snapshot",
      `unsupported snapshot version ${String(actualVersion ?? 1)} (expected version ${WORLD_SNAPSHOT_VERSION} for 31-bit partitioned asset handles)`,
    );
  }
  const restoresBefore = world.restoreCount;
  if (snapshot.byteLength <= world.arenaByteLength) {
    const packed = Base64.decode(snapshot.bytes);
    if (Result.isFailure(packed)) {
      throw saveError("CORRUPT", "world snapshot", packed.failure.message);
    }
    const bytes = unpack(packed.success, snapshot.byteLength);
    try {
      world.restore(bytes);
      return;
    } catch (error) {
      if (world.restoreCount !== restoresBefore || !(error instanceof EcsError)) throw error;
      if (error.code === "SNAPSHOT_CORRUPT") {
        throw saveError("CORRUPT", "world snapshot", error.message, error);
      }
      if (error.code !== "SNAPSHOT_MISMATCH") throw error;
      throw saveError("WORLD_LAYOUT", "world snapshot", error.message, error);
    }
  }
  throw saveError(
    "WORLD_LAYOUT",
    "world snapshot",
    `Snapshot of ${snapshot.byteLength} bytes exceeds ${world.arenaByteLength} bytes for expected layout ${world.layoutHash} (Arena v${ARENA_FORMAT}). Regenerate checkpoints and recordings with this build.`,
  );
}
