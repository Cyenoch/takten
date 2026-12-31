import type { Member } from "./instances";

/** Resolve provenance from the captured membership, including batches spanning several assets. */
export function batchModelPath(members: readonly Member[]): string | undefined {
  const model = members[0]?.draw.root.userData.modelInstance?.path;
  if (!model) return;
  for (const member of members) if (member.draw.root.userData.modelInstance?.path !== model) return;
  return model;
}
