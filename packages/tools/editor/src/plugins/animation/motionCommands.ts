import { motionKind, type MotionChange, type MotionDocument } from "@takten/animation/motion";
import { freeName, type CommandCall, type DataRoot } from "@takten/commands";

/** Rename keeps the stable document key. A later take can reuse the old public name. */
export function newTakeId(doc: MotionDocument, name: string) {
  return freeName(name, (id) => Object.hasOwn(doc.clips, id));
}

export function takeNameInUse(doc: MotionDocument, name: string) {
  return (
    (doc.rig.kind === "imported" && doc.rig.supplied?.includes(name)) ||
    Object.values(doc.clips).some((take) => take.name === name)
  );
}

export type Dependencies = Record<string, string | null>;

export async function motionDependencies(
  asset: string,
  digest: string,
  file: string,
  source?: DataRoot,
): Promise<Dependencies> {
  if (!source) return { [asset]: digest, [file]: null };
  const bytes = new TextEncoder().encode(motionKind.serialize(source));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const value = Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, "0")).join("");
  return { [asset]: digest, [file]: value };
}

interface Destination {
  file: string;
  digest: string;
  doc: MotionDocument;
  dependencies: Dependencies;
  rebind: MotionChange | null;
}

/** Guard the absent destination on creation, then validate source dependencies against the same draft. */
export function motionCommands(
  target: Destination,
  changes: MotionChange[],
  source?: Dependencies,
): CommandCall[] {
  const { file, digest, dependencies, doc, rebind } = target;
  const expected = dependencies[file]!;
  const reviewed = { ...source, [file]: expected };
  const args = { file, expectedModelDigest: digest };
  const commands: CommandCall[] = [];
  if (expected === null)
    commands.push({
      name: "motion.edit",
      input: { ...args, expectedDependencies: reviewed, create: doc },
    });
  const guards = expected === null ? source : reviewed;
  commands.push({
    name: "motion.edit",
    input: {
      ...args,
      ...(guards && { expectedDependencies: guards }),
      changes: rebind ? [rebind, ...changes] : changes,
    },
  });
  return commands;
}
