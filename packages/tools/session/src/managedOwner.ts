/**
 * Pure per-file edit ownership state machine for managed authoring documents
 * (`.scene`, `.prefab`, `.messages`, `.csv`), enforcing strict mutual exclusion between
 * visual/MCP edits and source-mode code edits.
 */
export type ManagedEditOwner =
  | { readonly mode: "clean" }
  | { readonly mode: "visual"; readonly sessionRev: number }
  | { readonly mode: "source"; readonly ownerSessionId: string; readonly docVersion: number };

export const CLEAN_MANAGED_OWNER: ManagedEditOwner = { mode: "clean" };

function assertNever(value: never): never {
  throw new Error(`Unhandled ManagedEditOwner mode: ${JSON.stringify(value)}`);
}

export type MarkVisualDirtyResult =
  | { readonly ok: true; readonly owner: ManagedEditOwner }
  | {
      readonly ok: false;
      readonly reason: "managed-in-source-edit";
      readonly ownerSessionId: string;
    };

export function transitionMarkVisualDirty(
  owner: ManagedEditOwner,
  sessionRev: number,
): MarkVisualDirtyResult {
  switch (owner.mode) {
    case "clean":
    case "visual":
      return { ok: true, owner: { mode: "visual", sessionRev } };
    case "source":
      return {
        ok: false,
        reason: "managed-in-source-edit",
        ownerSessionId: owner.ownerSessionId,
      };
    default:
      return assertNever(owner);
  }
}

export function transitionMarkVisualClean(owner: ManagedEditOwner): ManagedEditOwner {
  switch (owner.mode) {
    case "clean":
    case "source":
      return owner;
    case "visual":
      return CLEAN_MANAGED_OWNER;
    default:
      return assertNever(owner);
  }
}

export type AcquireSourceLockResult =
  | { readonly ok: true; readonly owner: Extract<ManagedEditOwner, { readonly mode: "source" }> }
  | { readonly ok: false; readonly reason: "visual-dirty" }
  | {
      readonly ok: false;
      readonly reason: "owned-by-other-source";
      readonly ownerSessionId: string;
    };

export function transitionAcquireSourceLock(
  owner: ManagedEditOwner,
  ownerSessionId: string,
  docVersion: number,
): AcquireSourceLockResult {
  switch (owner.mode) {
    case "clean":
      return {
        ok: true,
        owner: { mode: "source", ownerSessionId, docVersion },
      };
    case "visual":
      return { ok: false, reason: "visual-dirty" };
    case "source":
      if (owner.ownerSessionId !== ownerSessionId) {
        return {
          ok: false,
          reason: "owned-by-other-source",
          ownerSessionId: owner.ownerSessionId,
        };
      }
      return {
        ok: true,
        owner: {
          mode: "source",
          ownerSessionId,
          docVersion: Math.max(owner.docVersion, docVersion),
        },
      };
    default:
      return assertNever(owner);
  }
}

export type TransferSourceLockResult =
  | { readonly ok: true; readonly owner: Extract<ManagedEditOwner, { readonly mode: "source" }> }
  | { readonly ok: false; readonly reason: "visual-dirty" };

export function transitionTransferSourceLock(
  owner: ManagedEditOwner,
  newOwnerSessionId: string,
  docVersion: number,
): TransferSourceLockResult {
  switch (owner.mode) {
    case "clean":
      return {
        ok: true,
        owner: { mode: "source", ownerSessionId: newOwnerSessionId, docVersion },
      };
    case "visual":
      return { ok: false, reason: "visual-dirty" };
    case "source":
      return {
        ok: true,
        owner: {
          mode: "source",
          ownerSessionId: newOwnerSessionId,
          docVersion: Math.max(owner.docVersion, docVersion),
        },
      };
    default:
      return assertNever(owner);
  }
}

export function transitionReleaseSourceLock(
  owner: ManagedEditOwner,
  ownerSessionId?: string,
): ManagedEditOwner {
  switch (owner.mode) {
    case "clean":
    case "visual":
      return owner;
    case "source":
      if (ownerSessionId !== undefined && owner.ownerSessionId !== ownerSessionId) {
        return owner;
      }
      return CLEAN_MANAGED_OWNER;
    default:
      return assertNever(owner);
  }
}

export function canEditVisually(owner: ManagedEditOwner): boolean {
  switch (owner.mode) {
    case "clean":
    case "visual":
      return true;
    case "source":
      return false;
    default:
      return assertNever(owner);
  }
}

export function canWriteFromSource(owner: ManagedEditOwner, ownerSessionId: string): boolean {
  switch (owner.mode) {
    case "clean":
      return true;
    case "visual":
      return false;
    case "source":
      return owner.ownerSessionId === ownerSessionId;
    default:
      return assertNever(owner);
  }
}
