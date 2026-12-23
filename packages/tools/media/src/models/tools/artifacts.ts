import { join } from "node:path";
import {
  readRegularFileBytes,
  sha256Hex,
  writeProjectRegularFileAtomicAsync,
} from "@takten/tools-host";
import { Result, Schema } from "effect";

const folder = ".takten/exports/models/";
export const artifactReceipt = Schema.Struct({
  path: Schema.String.check(
    Schema.isPattern(
      /^\.takten\/exports\/models\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}-[a-f0-9]{64}\.(glb|png|json)$/,
    ),
  ),
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export function readArtifact(root: string, receipt: typeof artifactReceipt.Type) {
  const { path, digest } = artifactReceipt.make(receipt);
  const result = readRegularFileBytes(join(root, path), Number.MAX_SAFE_INTEGER, path, {
    boundaryRoot: root,
  });
  if (Result.isFailure(result)) throw result.failure;
  if (
    !path.endsWith("-" + digest + path.slice(path.lastIndexOf("."))) ||
    sha256Hex(result.success) !== digest
  ) {
    throw new Error("[CONFLICT] Model artifact digest mismatch: " + path);
  }
  return result.success;
}

export async function publishArtifact(
  root: string,
  name: string,
  ext: "glb" | "png" | "json",
  bytes: Uint8Array,
  recheck: () => Promise<void>,
) {
  const digest = sha256Hex(bytes);
  const receipt = artifactReceipt.make({ path: folder + name + "-" + digest + "." + ext, digest });
  const outcome = await writeProjectRegularFileAtomicAsync(root, receipt.path, bytes, {
    expectedBytes: null,
    maxBytes: bytes.length,
    beforeSwap: recheck,
  });
  if (outcome.kind === "invalid-target") throw new Error("[INVALID_TARGET] " + outcome.message);
  if (outcome.kind === "conflict") {
    await recheck();
    if (outcome.baseHash !== digest)
      throw new Error("[CONFLICT] Existing artifact differs: " + receipt.path);
  }
  return { ...receipt, bytes: bytes.length };
}
