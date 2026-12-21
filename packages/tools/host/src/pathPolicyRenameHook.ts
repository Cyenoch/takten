import type { renameAtomicAt } from "./renames";

let renameAtomicAtOverride: typeof renameAtomicAt | undefined;

/** Internal seam read by `pathPolicy.ts`; never exported from `@takten/tools-host`. */
export function getRenameAtomicAtOverride(): typeof renameAtomicAt | undefined {
  return renameAtomicAtOverride;
}

/** Runs `fn` with a scoped `renameAtomicAt` override for atomic rollback fault-injection tests. */
export async function withRenameAtomicAtOverride<T>(
  impl: typeof renameAtomicAt,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = renameAtomicAtOverride;
  renameAtomicAtOverride = impl;
  try {
    return await fn();
  } finally {
    renameAtomicAtOverride = prev;
  }
}
