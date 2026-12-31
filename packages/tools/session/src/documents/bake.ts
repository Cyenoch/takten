import { join } from "node:path";
import { readSpriteGeneration, spriteBundleLimit, spriteManifest } from "@takten/build";
import { CommandError } from "@takten/commands";
import { logger } from "@takten/log";
import {
  deleteProjectRegularFileAtomicAsync,
  readRegularFileBytes,
  sha256Hex,
  vfxBakeStore,
  writeProjectRegularFileAtomicAsync,
} from "@takten/tools-host";
import { Result, Schema } from "effect";

import type { ProjectFiles } from "../files";
import {
  bakePublication,
  type BakePublication,
  type BakeReceipt,
  type ProjectSnapshot,
  type SessionRequest,
} from "../protocol";
import { StaleRevisionError } from "./snapshot";

const { manifest, generationPath, maxBundle } = vfxBakeStore;
const receiptLimit = 256;
const digest = bakePublication.fields.candidateHash;
const header = Schema.Struct({
  slot: digest,
  previous: Schema.NullOr(digest),
  requestHash: digest,
  source: bakePublication.fields.source,
  revision: digest,
  inputs: Schema.Record(Schema.String, digest),
});
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(header));
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      accepted: Schema.Record(digest, digest),
      recent: Schema.Array(bakePublication).check(Schema.isMaxLength(receiptLimit)),
    }),
  ),
);

function conflict(message: string): never {
  throw new CommandError({ code: "CONFLICT", message: "[vfx-bake] " + message });
}

function current(root: string) {
  const read = readRegularFileBytes(join(root, manifest), 1024 * 1024, manifest, {
    boundaryRoot: root,
  });
  if (Result.isFailure(read)) {
    if (read.failure.reason !== "not-found") throw read.failure;
    return { bytes: null, accepted: {} as Record<string, string>, recent: [] };
  }
  return {
    bytes: read.success,
    ...decodeManifest(read.success.toString(), { onExcessProperty: "error" }),
  };
}

export function bakeDestination(root: string, file: string, layers: readonly string[]) {
  const slot = vfxBakeStore.slot(file, layers);
  return { slot, previous: current(root).accepted[slot] ?? null, manifest };
}

/** A generation is self-contained, including its PNG pages. Only the manifest selects one. */
export async function stageBake(
  root: string,
  identity: typeof header.Type,
  sequence: object,
  signal: AbortSignal,
) {
  const bytes = Buffer.from(JSON.stringify({ ...identity, sequence }));
  const candidateHash = sha256Hex(bytes);
  const generation = generationPath(candidateHash);
  signal.throwIfAborted();
  const outcome = await writeProjectRegularFileAtomicAsync(root, generation, bytes, {
    expectedBytes: null,
    maxBytes: maxBundle,
    beforeSwap: () => signal.throwIfAborted(),
  });
  if (outcome.kind === "invalid-target") throw new Error(generation + ": " + outcome.message);
  if (outcome.kind === "conflict" && outcome.baseHash !== candidateHash)
    conflict("damaged generation " + generation);
  return { candidateHash, generation };
}

function receipt(input: BakePublication): BakeReceipt {
  return {
    ...input,
    revision: input.expectedRevision,
    manifest,
    generation: generationPath(input.candidateHash),
  };
}

function verifiedGeneration(root: string, hash: string) {
  const generation = generationPath(hash);
  const read = readRegularFileBytes(join(root, generation), maxBundle, generation, {
    boundaryRoot: root,
  });
  if (Result.isFailure(read)) throw read.failure;
  if (sha256Hex(read.success) !== hash) conflict("generation changed: " + generation);
  return read.success;
}

/** Called inside the live document turn, or with the offline project lock. The operation
 * receipt and the new selection become visible in the same conditional replacement. */
export async function publishBake(
  project: ProjectFiles,
  input: BakePublication,
  capture: () => ProjectSnapshot,
  signal: AbortSignal,
) {
  const { root } = project;
  const { bytes, accepted, recent } = current(root);
  const previous = recent.find((entry) => entry.idempotencyKey === input.idempotencyKey);
  if (previous) {
    if (
      previous.candidateHash !== input.candidateHash ||
      previous.requestHash !== input.requestHash ||
      previous.expectedRevision !== input.expectedRevision ||
      previous.source !== input.source
    )
      conflict("idempotencyKey already used for a different bake");
    return receipt(previous);
  }
  const review = decodeHeader(verifiedGeneration(root, input.candidateHash).toString());
  if (
    review.requestHash !== input.requestHash ||
    review.source !== input.source ||
    review.revision !== input.expectedRevision
  )
    conflict("request differs from the reviewed bake");
  if ((accepted[review.slot] ?? null) !== review.previous)
    conflict("another bake replaced the reviewed destination");
  const next = {
    accepted: { ...accepted, [review.slot]: input.candidateHash },
    recent: [...recent, input].slice(-receiptLimit),
  };
  const outcome = await writeProjectRegularFileAtomicAsync(root, manifest, JSON.stringify(next), {
    expectedBytes: bytes,
    requireWritable: true,
    maxBytes: 1024 * 1024,
    beforeSwap() {
      signal.throwIfAborted();
      verifiedGeneration(root, input.candidateHash);
      const snapshot = capture();
      if (snapshot.source !== review.source) conflict("project source changed");
      const changed = Object.keys(review.inputs).filter(
        (file) =>
          snapshot.deleted.includes(file) ||
          project.digest(file, snapshot.files[file]) !== review.inputs[file],
      );
      if (snapshot.revision !== review.revision || changed.length) {
        throw new StaleRevisionError(snapshot.revision, changed);
      }
      signal.throwIfAborted();
    },
  });
  if (outcome.kind === "invalid-target") throw new Error(manifest + ": " + outcome.message);
  if (outcome.kind === "conflict") conflict("another writer changed " + manifest);
  // Readers pin their bytes. Keep every selectable generation and every retriable receipt.
  const expired = recent.length === receiptLimit && recent[0]?.candidateHash;
  if (
    expired &&
    !Object.values(next.accepted).includes(expired) &&
    !next.recent.some((entry) => entry.candidateHash === expired)
  ) {
    const path = generationPath(expired);
    try {
      await deleteProjectRegularFileAtomicAsync(root, path, verifiedGeneration(root, expired));
    } catch (error) {
      logger("session").warn("Could not retire superseded bake {path}: {error}", { path, error });
    }
  }
  return receipt(input);
}

/** A single project input contains the regeneration record and every image and clip. */
export async function publishSprites(
  project: ProjectFiles,
  assetsDir: string,
  input: Extract<SessionRequest, { type: "publishSprites" }>,
  capture: () => ProjectSnapshot,
  signal: AbortSignal,
) {
  const { root } = project;
  const { digest, name, previous, expectedRevision } = input;
  const staged = ".takten/exports/models/" + input.stage + "-" + digest + ".json";
  const path = spriteManifest(name);
  const read = readRegularFileBytes(join(root, staged), spriteBundleLimit, staged, {
    boundaryRoot: root,
  });
  if (Result.isFailure(read)) throw read.failure;
  if (sha256Hex(read.success) !== digest)
    throw new CommandError({ code: "CONFLICT", message: "Changed staged generation " + staged });
  const bundle = readSpriteGeneration(read.success, name);
  const outcome = await writeProjectRegularFileAtomicAsync(root, path, read.success, {
    expectedHash: previous,
    maxBytes: spriteBundleLimit,
    requireWritable: true,
    beforeSwap() {
      signal.throwIfAborted();
      const snapshot = capture();
      const generated = new Set(
        bundle.files.map((entry) => (assetsDir + "/" + entry.path).toLowerCase()),
      );
      const collision = project.scan().files.find((file) => generated.has(file.toLowerCase()));
      if (collision)
        throw new CommandError({
          code: "CONFLICT",
          message: "Sprite output conflicts with " + collision,
        });
      if (snapshot.revision !== expectedRevision)
        throw new StaleRevisionError(snapshot.revision, [path]);
      signal.throwIfAborted();
    },
  });
  if (outcome.kind === "invalid-target")
    throw new CommandError({ code: "NOT_ALLOWED", message: path + ": " + outcome.message });
  if (outcome.kind === "conflict" && outcome.baseHash !== digest)
    throw new CommandError({ code: "CONFLICT", message: "Changed output " + path });
  return { path, digest, frames: bundle.frames.length };
}
