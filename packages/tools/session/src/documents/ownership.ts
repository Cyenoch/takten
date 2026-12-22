import { CommandError, type PreparedStep } from "@takten/commands";

import {
  CLEAN_MANAGED_OWNER,
  transitionAcquireSourceLock,
  transitionMarkVisualClean,
  transitionMarkVisualDirty,
  transitionReleaseSourceLock,
  transitionTransferSourceLock,
  type ManagedEditOwner,
} from "../managedOwner";
import { DISK, ManagedInSourceEditError, ManagedVisualDirtyError } from "./types";

/**
 * Per-file mutual-exclusion ownership state for managed documents (`clean` / `visual` / `source`).
 * Mutex serialization is owned by `ProjectDocuments`.
 */
export class ManagedOwnership {
  revision = 0;
  private readonly managedOwners = new Map<string, ManagedEditOwner>();
  private visualOwnerRev = 0;

  /** Returns the current mutual-exclusion edit ownership state for `file`. */
  getManagedOwner(file: string, isUnsaved: (file: string) => boolean): ManagedEditOwner {
    const existing = this.managedOwners.get(file) ?? CLEAN_MANAGED_OWNER;
    if (existing.mode === "source") return existing;
    if (isUnsaved(file)) {
      return existing.mode === "visual"
        ? existing
        : { mode: "visual", sessionRev: this.visualOwnerRev };
    }
    return CLEAN_MANAGED_OWNER;
  }

  /** Returns all managed files currently locked in `source` edit mode. */
  sourceLockedFiles(): ReadonlyMap<string, Extract<ManagedEditOwner, { readonly mode: "source" }>> {
    const out = new Map<string, Extract<ManagedEditOwner, { readonly mode: "source" }>>();
    for (const [file, owner] of this.managedOwners) {
      if (owner.mode === "source") out.set(file, owner);
    }
    return out;
  }

  /** Synchronizes visual ownership for all non-source-locked tracked documents. */
  syncVisualOwnership(
    isUnsaved: (file: string) => boolean,
    allTrackedFiles: () => Iterable<string>,
    files?: Iterable<string>,
  ): void {
    this.visualOwnerRev += 1;
    const targets = files
      ? [...files]
      : [...new Set([...this.managedOwners.keys(), ...allTrackedFiles()])];
    for (const file of targets) {
      const current = this.managedOwners.get(file) ?? CLEAN_MANAGED_OWNER;
      if (current.mode === "source") continue;
      if (isUnsaved(file)) {
        const next = transitionMarkVisualDirty(current, this.visualOwnerRev);
        if (next.ok) this.managedOwners.set(file, next.owner);
      } else {
        const cleaned = transitionMarkVisualClean(current);
        if (cleaned.mode === "clean") this.managedOwners.delete(file);
        else this.managedOwners.set(file, cleaned);
      }
    }
  }

  /** Throws `ManagedInSourceEditError` if any path in `files` is currently locked by a source editor. */
  assertNotSourceLocked(files: Iterable<string>): void {
    for (const file of files) {
      const owner = this.managedOwners.get(file);
      if (owner?.mode === "source") {
        throw new ManagedInSourceEditError(file, owner.ownerSessionId);
      }
    }
  }

  assertStepNotSourceLocked(step: PreparedStep, sessionPathOf: (diskPath: string) => string): void {
    if (step.source === DISK) return;
    const touched = new Set<string>();
    for (const op of step.ops) touched.add(op.file);
    for (const m of step.moves) {
      touched.add(m.from);
      touched.add(m.to);
    }
    for (const m of step.diskMoves) {
      touched.add(sessionPathOf(m.from));
      touched.add(sessionPathOf(m.to));
    }
    for (const f of step.editorRefEdits.keys()) touched.add(f);
    for (const f of step.diskRefEdits.keys()) touched.add(f);
    this.assertNotSourceLocked(touched);
  }

  acquireSourceEdit(
    file: string,
    ownerSessionId: string,
    docVersion: number,
    isDocument: (file: string) => boolean,
    isUnsaved: (file: string) => boolean,
    allTrackedFiles: () => Iterable<string>,
  ): Extract<ManagedEditOwner, { readonly mode: "source" }> {
    if (!isDocument(file)) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${file} is not a managed document`,
        issues: [{ file, path: "", message: "not a managed document" }],
      });
    }
    this.syncVisualOwnership(isUnsaved, allTrackedFiles, [file]);
    const current = this.getManagedOwner(file, isUnsaved);
    const trans = transitionAcquireSourceLock(current, ownerSessionId, docVersion);
    if (!trans.ok) {
      if (trans.reason === "visual-dirty") {
        throw new ManagedVisualDirtyError(file);
      }
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${file} is already being edited in source mode by another session`,
        issues: [{ file, path: "", message: "locked by another source session" }],
      });
    }
    this.revision++;
    this.managedOwners.set(file, trans.owner);
    return trans.owner;
  }

  advanceSourceEditVersion(
    file: string,
    ownerSessionId: string,
    docVersion: number,
    isUnsaved: (file: string) => boolean,
  ): Extract<ManagedEditOwner, { readonly mode: "source" }> | null {
    const current = this.getManagedOwner(file, isUnsaved);
    if (current.mode !== "source" || current.ownerSessionId !== ownerSessionId) {
      return null;
    }
    const trans = transitionAcquireSourceLock(current, ownerSessionId, docVersion);
    if (!trans.ok) return null;
    if (trans.owner.docVersion !== current.docVersion) this.revision++;
    this.managedOwners.set(file, trans.owner);
    return trans.owner;
  }

  transferSourceEdit(
    file: string,
    newOwnerSessionId: string,
    docVersion: number,
    isDocument: (file: string) => boolean,
    isUnsaved: (file: string) => boolean,
    allTrackedFiles: () => Iterable<string>,
  ): Extract<ManagedEditOwner, { readonly mode: "source" }> {
    if (!isDocument(file)) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${file} is not a managed document`,
        issues: [{ file, path: "", message: "not a managed document" }],
      });
    }
    this.syncVisualOwnership(isUnsaved, allTrackedFiles, [file]);
    const current = this.getManagedOwner(file, isUnsaved);
    const trans = transitionTransferSourceLock(current, newOwnerSessionId, docVersion);
    if (!trans.ok) {
      throw new ManagedVisualDirtyError(file);
    }
    this.revision++;
    this.managedOwners.set(file, trans.owner);
    return trans.owner;
  }

  handoffSourceEdit(file: string, ownerSessionId?: string): ManagedEditOwner {
    const current = this.managedOwners.get(file) ?? CLEAN_MANAGED_OWNER;
    const next = transitionReleaseSourceLock(current, ownerSessionId);
    if (current.mode === "source" && next.mode === "clean") this.revision++;
    if (next.mode === "clean") this.managedOwners.delete(file);
    else this.managedOwners.set(file, next);
    return next;
  }

  transferSourceEditSession(
    oldSessionId: string,
    newSessionId: string,
    excludeFiles?: ReadonlySet<string>,
  ): string[] {
    if (oldSessionId === newSessionId) return [];
    const moved: string[] = [];
    for (const [file, owner] of this.managedOwners) {
      if (excludeFiles?.has(file)) continue;
      if (owner.mode === "source" && owner.ownerSessionId === oldSessionId) {
        this.managedOwners.set(file, {
          mode: "source",
          ownerSessionId: newSessionId,
          docVersion: owner.docVersion,
        });
        moved.push(file);
      }
    }
    if (moved.length) this.revision++;
    return moved.sort();
  }

  retainSourceOwnershipAfterSave(
    file: string,
    ownerSessionId: string,
    docVersion: number | undefined,
    isUnsaved: (file: string) => boolean,
  ): void {
    const latestOwner = this.getManagedOwner(file, isUnsaved);
    const nextDocVersion = Math.max(
      docVersion ?? 1,
      latestOwner.mode === "source" && latestOwner.ownerSessionId === ownerSessionId
        ? latestOwner.docVersion
        : 0,
    );
    this.managedOwners.set(file, {
      mode: "source",
      ownerSessionId,
      docVersion: nextDocVersion,
    });
  }

  delete(file: string): void {
    this.managedOwners.delete(file);
  }
}
