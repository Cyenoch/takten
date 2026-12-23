import { commandsFingerprint } from "@takten/commands";
import { ProblemError, sha256Hex } from "@takten/tools-host";
import { deliverModel } from "../deliver";
import { VoxelBudgetError } from "../voxel";
import { publishArtifact } from "./artifacts";
import { identity, type ModelInput, type Selection } from "./input";
import { checkSize, conflict } from "./report";

export function budgetDiagnostic(error: VoxelBudgetError, comparison: object = {}) {
  const { attempts, alternatives, ...base } = error.report;
  const report = {
    ...base,
    ...comparison,
    attempts: attempts.slice(0, 8),
    alternatives: alternatives.slice(0, 4),
    coverage: { attempts: attempts.length, alternatives: alternatives.length },
  };
  const diagnostic = {
    severity: "error" as const,
    code: error.code,
    message: error.message,
    report,
  };
  return new ProblemError(error.message, [diagnostic], { cause: error });
}

export async function deliver(input: ModelInput, signal: AbortSignal) {
  const source = input.voxel ?? input.bytes;
  const output = await deliverModel(input.model, source, input.motion, signal);
  signal.throwIfAborted();
  const candidateHash = sha256Hex(
    commandsFingerprint([
      {
        name: "takten-model-v1",
        input: {
          model: input.model,
          modelDigest: input.modelDigest,
          motionDigest: input.motionDigest,
          profile: "profile" in output ? output.profile : undefined,
          glb: sha256Hex(output.bytes),
        },
      },
    ]),
  );
  return { ...output, candidateHash };
}

export async function publish(
  selection: Selection,
  request: { name: string; expectedCandidateHash?: string },
  measured: { candidateHash: string },
  bytes: Uint8Array,
  ext: "png" | "glb" | "json",
) {
  if (
    request.expectedCandidateHash !== undefined &&
    request.expectedCandidateHash !== measured.candidateHash
  ) {
    conflict("The reviewed candidate changed. Preview again before export.", selection.revision);
  }
  checkSize({ ...identity(selection), ...measured }, 512);
  await selection.recheck();
  return publishArtifact(selection.root, request.name, ext, bytes, selection.recheck);
}
