import { ARENA_FORMAT, EcsError, type World } from "@takten/ecs";
import { hashString } from "@takten/math";
import { sceneIdentities, sceneMismatch, type SceneIdentity } from "@takten/scene/runtime";
import { Result, Schema as EffectSchema } from "effect";
import { Base64 } from "effect/encoding";

import { describeIssues, saveError } from "./errors";
import { mark } from "./marks";
import { parse } from "./parse";

/** v2 introduced partitioned asset handles. v3 binds scene identities to the packed image. */
export const WORLD_SNAPSHOT_VERSION = 3;

function sceneChecksum(
  bytes: string,
  byteLength: number,
  targets: readonly SceneIdentity[],
): number {
  const rows = targets.map(({ kind, name, file, revision }) => [kind, name, file, revision]);
  return hashString(bytes, hashString(JSON.stringify([byteLength, rows])));
}

function defineSnapshot() {
  const target = EffectSchema.Struct({
    kind: EffectSchema.Literals(["definition", "layout"]),
    name: EffectSchema.NonEmptyString,
    file: EffectSchema.NullOr(EffectSchema.NonEmptyString),
    revision: EffectSchema.NullOr(
      EffectSchema.String.check(EffectSchema.isPattern(/^[0-9a-f]{16}$/)),
    ),
  });
  const scenes = EffectSchema.Struct({
    targets: EffectSchema.Array(target),
    checksum: EffectSchema.Int,
  });
  const snapshot = EffectSchema.Struct({
    version: EffectSchema.Literals([2, WORLD_SNAPSHOT_VERSION]),
    byteLength: EffectSchema.Int.check(EffectSchema.isGreaterThanOrEqualTo(0)),
    /** Base64 of a snapshot with its runs of zeros packed. */
    bytes: EffectSchema.String,
    scenes: EffectSchema.optionalKey(EffectSchema.NullOr(scenes)),
  }).check(
    EffectSchema.makeFilter(({ version, scenes, bytes, byteLength }) => {
      if ((version === 2) !== (scenes === undefined))
        return { path: ["scenes"], issue: "scene metadata is required only for v3" };
      if (scenes && scenes.checksum !== sceneChecksum(bytes, byteLength, scenes.targets))
        return "scene identities do not match the image";
      return undefined;
    }),
  );
  return mark(snapshot, { atomic: true });
}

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
export function captureWorld(world: World) {
  const snapshot = world.snapshot();
  const bytes = Base64.encode(Uint8Array.from(pack(snapshot)));
  const targets = sceneIdentities(world);
  return {
    version: WORLD_SNAPSHOT_VERSION,
    byteLength: snapshot.length,
    bytes,
    scenes:
      targets === null
        ? null
        : { targets, checksum: sceneChecksum(bytes, snapshot.length, targets) },
  } as const satisfies WorldSnapshot;
}

/** Checks the image and any referenced layouts before publishing state or notifying observers. */
export function restoreWorld(world: World, image: WorldSnapshot): void {
  const actualVersion = image?.version;
  if (actualVersion !== WORLD_SNAPSHOT_VERSION && actualVersion !== 2) {
    throw saveError(
      "WORLD_LAYOUT",
      "world snapshot",
      `unsupported snapshot version ${String(actualVersion ?? 1)} (expected version ${WORLD_SNAPSHOT_VERSION} or a scene-free v2 image)`,
    );
  }
  const valid = parse(worldSnapshot, image);
  if (!valid.success) throw saveError("CORRUPT", "world snapshot", describeIssues(valid.issue));
  const snapshot = valid.data;
  const mismatch = sceneMismatch(world, snapshot.scenes?.targets ?? null);
  if (mismatch)
    throw saveError(
      "WORLD_LAYOUT",
      "world snapshot",
      snapshot.version === 2
        ? "v2 has no verified scene identities. Use the original build."
        : mismatch,
    );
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
