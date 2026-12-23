import {
  CommandError,
  editingRegistry,
  dataEqual,
  type ContentTarget,
  type DataRoot,
  type DocumentOp,
} from "@takten/commands";
import {
  DocumentError,
  normalizeDocument,
  resolveDocument,
  type SourceDocument,
} from "@takten/scene";
import { FileChangedError, hashLogicalTextAsDiskBytes } from "@takten/tools-host";

import { planSafeSave } from "../contentReferences";
import { UnreadableError, type StagedVersion } from "../files";
import type { ProjectListing, saveScope } from "../protocol";
import { changesBetween, withWritten, type Content } from "../merge";
import {
  assertNoLiveUncommittedReferences,
  checkTargetsRemovable,
  readLiveDiskSnapshotForCommit,
  revalidateCommitCriticalSection,
} from "./commitGuards";
import { conflictOf, everyFile, readDisk, takeOver } from "./diskSync";
import {
  changedMeanwhile,
  DISK,
  hashTextSha256,
  inAnyOrder,
  isAuthoringDocument,
  isDataFile,
  kindOf,
  ManagedInSourceEditError,
  ManagedSourceConflictError,
  ManagedVisualDirtyError,
  messageOf,
  NotSavedError,
  parseText,
  readTextWithIdentity,
  serializeContent,
  UNREAD,
  type DocumentsContext,
  type FileRecord,
  type SaveCommitGuard,
  type SaveManagedSourceOptions,
  type SaveManagedSourceResult,
} from "./types";

/** A file can join several pending edits, so include their other files transitively. */
function atomicFiles(
  ctx: DocumentsContext,
  unsaved: readonly string[],
  selected: readonly string[],
) {
  const files = new Set(selected);
  if (!files.size || files.size === unsaved.length) return files;
  const members = new Map<number, string[]>();
  for (const file of unsaved) {
    for (const id of ctx.bySession.get(file)!.pending.keys()) {
      const group = members.get(id);
      if (group) group.push(file);
      else members.set(id, [file]);
    }
  }
  for (const file of files) {
    for (const id of ctx.bySession.get(file)!.pending.keys()) {
      for (const member of members.get(id) ?? []) files.add(member);
      members.delete(id);
    }
  }
  return files;
}

/** Save independent changes while keeping conflicted edits together. */
export async function saveAllCore(ctx: DocumentsContext): Promise<void> {
  const hasTargetKinds = (ctx.authoring.dataKinds ?? []).some(
    (kind) => kind.definedTargets !== undefined,
  );
  for (let isDone = false; !isDone;) {
    ctx.assertNoTransaction();
    const state = ctx.getState();
    const asked = state.conflicts.map(({ file }) => file);
    const editsRegistry = (file: string) =>
      kindOf(ctx.authoring, file)?.editingRegistry !== undefined;
    const opened =
      ctx.getClosed().length > 0 || hasTargetKinds || state.unsaved.some(editsRegistry)
        ? everyFile(ctx)
        : [];
    takeOver(ctx, readDisk(ctx, [...new Set([...state.unsaved, ...asked, ...opened])]));
    const { unsaved, conflicts } = ctx.getState();
    const open = new Set(conflicts.map(({ file }) => file));
    const refused = unsaved.filter((file) => open.has(file));
    // Ordinary files can still be saved independently. A registry change and
    // its consumers must remain in the same revision in either conflict direction.
    if (refused.length && unsaved.some(editsRegistry)) {
      const related = atomicFiles(ctx, unsaved, unsaved.filter(editsRegistry));
      const affected = atomicFiles(
        ctx,
        unsaved,
        refused.filter((file) => related.has(file)),
      );
      for (const file of affected) open.add(file);
    }
    const ready = unsaved.filter((file) => !open.has(file));

    const pendingWrites = new Map<string, Content | undefined>();
    const removedFiles: string[] = [];
    for (const file of ready) {
      const content = ctx.content(file);
      pendingWrites.set(file, content);
      if (content === undefined) removedFiles.push(file);
    }

    if (ready.length > 0) {
      assertNoLiveUncommittedReferences(ctx, pendingWrites, removedFiles);
      // A registry is projected from the complete data set and may also be used
      // by scenes and prefabs in this save. Publish those changes together.
      const joint = ready.length > 1 && ready.some(editsRegistry);
      if (joint || hasTargetKinds) {
        const plan = planSafeSave({
          diskSnapshot: ctx.saved(),
          pendingWrites,
          registry: ctx.authoring.registry,
          kindOf: (file) => kindOf(ctx.authoring, file),
        });
        if (joint || plan.removedTargets.length > 0 || plan.addedTargets.length > 0) {
          await commitDocumentPlan(
            ctx,
            plan,
            {
              pendingWrites,
              removedFiles,
              actionLabel: "cannot save",
            },
            joint ? saveJournal() : undefined,
          );
          if (refused.length > 0) throw new NotSavedError(refused);
          return;
        }
      }
    }

    const targets = new Map<FileRecord, Content | undefined>();
    for (const [file, content] of pendingWrites) {
      const record = ctx.ensureRecord(file);
      ctx.agree(record, record.disk);
      targets.set(record, content);
    }
    const errors: unknown[] = [];
    isDone = await writePlainTargets(ctx, targets, errors, (targetFile) =>
      revalidateCommitCriticalSection(
        ctx,
        pendingWrites,
        removedFiles,
        [],
        "cannot save",
        undefined,
        targetFile,
      ),
    );
    if (errors.length > 0) throw new AggregateError(errors, errors.map(String).join("\n"));
    if (isDone && refused.length > 0) throw new NotSavedError(refused);
  }
}

type VerifyRevision = (staged: ReadonlyMap<string, StagedVersion>) => void;

interface SaveJournal {
  readonly versions: Map<string, StagedVersion>;
  readonly restore: Map<FileRecord, { readonly bom: boolean; text: string | null }>;
  readonly finish: Array<() => void>;
  readonly verify: VerifyRevision | undefined;
}

function saveJournal(verify?: VerifyRevision): SaveJournal {
  return { versions: new Map(), restore: new Map(), finish: [], verify };
}

function scopeConflict(files: readonly string[], message: string): never {
  throw new CommandError({
    code: "CONFLICT",
    message: `${files.join(", ")}: ${message}`,
    issues: files.map((file) => ({ file, path: "", message })),
  });
}

/** Reverse only our own writes. An intervening external edit is a recovery conflict. */
async function restoreSave(
  ctx: DocumentsContext,
  journal: SaveJournal,
  cause: unknown,
): Promise<never> {
  const issues = [];
  for (const [record, { bom, text }] of [...journal.restore].reverse()) {
    const { diskPath, sessionPath } = record;
    try {
      const version = journal.versions.get(diskPath)!;
      if ((ctx.project.rawMetaOf(diskPath)?.rawSha256 ?? null) !== version.after) {
        throw new FileChangedError(diskPath);
      }
      const original =
        bom && text === null && record.text !== null ? "\ufeff" + record.text : record.text;
      await ctx.project.write(diskPath, original, text);
      record.identity = ctx.project.identityOf(diskPath);
    } catch (error) {
      issues.push({ file: sessionPath, path: "", message: messageOf(error) });
    }
  }
  if (issues.length > 0) {
    takeOver(ctx, readDisk(ctx, everyFile(ctx)));
    throw new CommandError({
      code: "CONFLICT",
      message: `save failed (${messageOf(cause)}), recovery conflict: ${issues.map((issue) => issue.file).join(", ")}`,
      issues,
    });
  }
  throw cause;
}

/** Commit one reviewed subset without advancing any save or undo metadata before the final swap. */
export async function saveReviewedCore(
  ctx: DocumentsContext,
  scope: typeof saveScope.Type,
  contributors: ProjectListing["contributors"],
  verify: VerifyRevision,
): Promise<void> {
  const pendingWrites = new Map<string, Content | undefined>();
  const removedFiles = [];
  for (const file of scope.files) {
    if (!ctx.isUnsaved(file) || pendingWrites.has(file))
      scopeConflict([file], "expected one pending file");
    const pending = contributors[file]!;
    const reviewed = scope.contributors?.[file];
    if (
      (pending.length > 1 || reviewed) &&
      JSON.stringify(pending) !== JSON.stringify(reviewed?.toSorted())
    ) {
      scopeConflict([file], `review all contributors: ${pending.join(", ")}`);
    }
    const record = ctx.bySession.get(file)!;
    const content = ctx.content(file);
    pendingWrites.set(file, content);
    if (content === undefined) removedFiles.push(file);
    ctx.project.assertWritable(record.diskPath, file);
  }
  const { unsaved } = ctx.getState();
  const required = atomicFiles(ctx, unsaved, scope.files);
  const missing = unsaved.filter((file) => required.has(file) && !pendingWrites.has(file));
  if (missing.length) scopeConflict(missing, "include all files of the same atomic edit");
  assertNoLiveUncommittedReferences(ctx, pendingWrites, removedFiles, {
    checkOrphanPrefabOverrides: true,
  });
  const plan = planSafeSave({
    diskSnapshot: ctx.saved(),
    pendingWrites,
    registry: ctx.authoring.registry,
    kindOf: (file) => kindOf(ctx.authoring, file),
  });
  await commitDocumentPlan(
    ctx,
    plan,
    {
      pendingWrites,
      removedFiles,
      actionLabel: "cannot save",
      checkOrphanPrefabOverrides: true,
    },
    saveJournal(verify),
  );
}

async function commitDocumentPlan(
  ctx: DocumentsContext,
  plan: ReturnType<typeof planSafeSave>,
  guard: SaveCommitGuard,
  journal?: SaveJournal,
): Promise<void> {
  const applied = new Map([...ctx.records.values()].map((r) => [r.diskPath, r.text]));
  if (plan.removedTargets.length) {
    if (ctx.prepareCodeGuard) await ctx.prepareCodeGuard();
    const decision = checkTargetsRemovable(
      ctx,
      "cannot save",
      plan.removedTargets,
      plan.removedTargets,
      ctx.allowedIncompleteTargets,
    );
    if (!decision.ok)
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: decision.reason ?? "cannot save removed targets",
        issues: decision.issues ?? [],
      });
  }
  if (!journal) return executeSavePlan(ctx, plan, applied, guard);
  try {
    await executeSavePlan(ctx, plan, applied, guard, journal);
    journal.verify?.(journal.versions);
  } catch (cause) {
    return restoreSave(ctx, journal, cause);
  }
  for (const finish of journal.finish) finish();
}

/** Single-file managed source commit core. */
export async function saveManagedSourceCore(
  ctx: DocumentsContext,
  file: string,
  rawText: string,
  expectedDiskHash: string | null,
  options?: SaveManagedSourceOptions,
): Promise<SaveManagedSourceResult> {
  ctx.assertNoTransaction();
  if (!isAuthoringDocument(ctx.authoring, file)) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${file} is not a managed document`,
      issues: [{ file, path: "", message: "not a managed document" }],
    });
  }
  ctx.syncVisualOwnership([file]);
  const currentOwner = ctx.getManagedOwner(file);
  if (currentOwner.mode === "visual") {
    throw new ManagedVisualDirtyError(file);
  }
  if (
    currentOwner.mode === "source" &&
    options?.ownerSessionId !== undefined &&
    currentOwner.ownerSessionId !== options.ownerSessionId
  ) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${file} is locked by another source editing session`,
      issues: [{ file, path: "", message: "locked by another source session" }],
    });
  }

  // Refresh disk view without writing or touching other unsaved visual documents.
  takeOver(ctx, readDisk(ctx, everyFile(ctx)));
  const record = ctx.ensureRecord(file);
  const diskText = record.text;
  if (diskText !== null && diskText.startsWith(UNREAD)) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${file}: ${diskText.slice(1)}`,
      issues: [{ file, path: "", message: diskText.slice(1) }],
    });
  }
  const actualDiskHash =
    diskText === null
      ? null
      : (ctx.project.rawMetaOf(record.diskPath)?.rawSha256 ?? hashTextSha256(diskText));
  if (expectedDiskHash !== actualDiskHash) {
    throw new ManagedSourceConflictError(file, diskText, actualDiskHash);
  }

  // Parse & validate raw text against document / data kind schema.
  let parsed: Content;
  try {
    parsed = parseText(ctx.authoring, file, rawText);
    const kind = kindOf(ctx.authoring, file);
    if (kind) {
      parsed = kind.normalize(parsed as DataRoot, file);
    } else {
      parsed = normalizeDocument(parsed as SourceDocument, file, ctx.authoring.registry);
      const saved = ctx.saved();
      const nextDocs = new Map(saved.documents);
      nextDocs.set(file, parsed as SourceDocument);
      const resolved = resolveDocument(
        nextDocs,
        editingRegistry(ctx.authoring.registry, saved.data, ctx.authoring.dataKinds),
        file,
      );
      const errors = resolved.diagnostics.filter((d) => d.file === file && d.severity === "error");
      if (errors.length > 0) {
        throw new DocumentError({ issues: errors });
      }
    }
  } catch (error) {
    if (error instanceof DocumentError) {
      throw new CommandError({
        code: "INVALID_DOCUMENT",
        message: `${file}: ${error.message}`,
        issues: error.issues,
      });
    }
    throw error;
  }

  const normalizedText = serializeContent(ctx.authoring, file, parsed);
  const pendingWrites = new Map<string, Content | undefined>([[file, parsed]]);
  const allowSupersededManaged =
    options?.ownerSessionId !== undefined && options.docVersion !== undefined
      ? {
          file,
          ownerSessionId: options.ownerSessionId,
          savedVersion: options.docVersion,
        }
      : undefined;
  assertNoLiveUncommittedReferences(ctx, pendingWrites, [], {
    ...(allowSupersededManaged !== undefined ? { allowSupersededManaged } : {}),
    checkOrphanPrefabOverrides: true,
  });

  const commitRecheck = () =>
    revalidateCommitCriticalSection(
      ctx,
      pendingWrites,
      [],
      [],
      "cannot save",
      allowSupersededManaged,
      undefined,
      true,
    );

  const hasTargetKinds = (ctx.authoring.dataKinds ?? []).some(
    (kind) => kind.definedTargets !== undefined,
  );

  if (hasTargetKinds) {
    const frozenAppliedDisk = new Map<string, string | null>();
    for (const rec of ctx.records.values()) {
      frozenAppliedDisk.set(rec.diskPath, rec.text);
    }
    const plan = planSafeSave({
      diskSnapshot: ctx.saved(),
      pendingWrites,
      registry: ctx.authoring.registry,
      kindOf: (f) => kindOf(ctx.authoring, f),
    });
    if (plan.removedTargets.length > 0 || plan.addedTargets.length > 0) {
      if (plan.removedTargets.length > 0) {
        if (ctx.prepareCodeGuard) await ctx.prepareCodeGuard();
        const decision = checkTargetsRemovable(
          ctx,
          "cannot save",
          plan.removedTargets,
          plan.removedTargets,
        );
        if (!decision.ok) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: decision.reason ?? "cannot save: target removal preconditions not met",
            issues: decision.issues ?? [],
          });
        }
      }
      await executeSavePlan(ctx, plan, frozenAppliedDisk, {
        pendingWrites,
        removedFiles: [],
        actionLabel: "cannot save",
        ...(allowSupersededManaged !== undefined ? { allowSupersededManaged } : {}),
        checkOrphanPrefabOverrides: true,
      });
    } else {
      await writeSingleManagedFile(ctx, record, parsed, normalizedText, commitRecheck);
    }
  } else {
    await writeSingleManagedFile(ctx, record, parsed, normalizedText, commitRecheck);
  }

  // Sync ONLY `file` into the live session so visual views see the newly saved state without
  // touching any other unsaved visual documents.
  if (!dataEqual(ctx.content(file), parsed)) {
    ctx.session.run("document.write", ctx.writing(file, parsed), DISK);
  }
  const synced = ctx.content(file) ?? parsed;
  ctx.texts.set(synced, normalizedText);
  record.text = normalizedText;
  record.identity = ctx.project.identityOf(record.diskPath);
  record.disk = synced;
  record.theirs = synced;
  record.base = synced;
  record.issues = [];
  record.failure = undefined;
  record.step = ctx.session.history.at(-1)?.id ?? -1;
  ctx.invalidateState();

  // Retain `source` write ownership until explicit handoff / close, preserving any newer
  // monotonic `docVersion` that arrived while disk I/O was in flight.
  if (options?.ownerSessionId !== undefined) {
    ctx.retainSourceOwnershipAfterSave(file, options.ownerSessionId, options.docVersion);
  }

  return {
    file,
    normalizedText,
    baseHash: ctx.project.rawMetaOf(record.diskPath)?.rawSha256 ?? hashTextSha256(normalizedText),
  };
}

/**
 * Atomically deletes one or more managed documents (`.scene`, `.prefab`, `.csv`, `.messages`)
 * through `planSafeSave` + `checkTargetsRemovable` + `executeSavePlan`, preserving unrelated
 * unsaved visual documents.
 */
export async function deleteManagedFilesCore(
  ctx: DocumentsContext,
  files: readonly string[],
): Promise<void> {
  ctx.assertNoTransaction();
  const sorted = [...new Set(files)].sort();
  if (sorted.length === 0) return;
  for (const file of sorted) {
    if (!isAuthoringDocument(ctx.authoring, file)) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${file} is not a managed document`,
        issues: [{ file, path: "", message: "not a managed document" }],
      });
    }
  }
  takeOver(ctx, readDisk(ctx, everyFile(ctx)));
  ctx.syncVisualOwnership(sorted);
  for (const file of sorted) {
    const ownerMsg = ctx.sessionDisk.ownerOf?.(file);
    if (ownerMsg !== undefined) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot delete ${file}: ${ownerMsg}`,
        issues: [{ file, path: "", message: ownerMsg }],
      });
    }
    const owner = ctx.getManagedOwner(file);
    if (owner.mode === "visual") {
      throw new CommandError({
        code: "UNSAVED_FILE",
        message: `save ${file} first`,
        issues: [{ file, path: "", message: "has unsaved visual edits" }],
      });
    }
    if (owner.mode === "source") {
      throw new ManagedInSourceEditError(file, owner.ownerSessionId);
    }
    const conflict = conflictOf(ctx, file);
    if (conflict !== null) {
      throw new CommandError({
        code: "CONFLICT",
        message: `${file} has an unanswered conflict`,
        issues: conflict.issues,
      });
    }
  }

  const pendingWrites = new Map<string, Content | undefined>(
    sorted.map((file) => [file, undefined]),
  );
  assertNoLiveUncommittedReferences(ctx, pendingWrites, sorted);

  const frozenAppliedDisk = new Map<string, string | null>();
  for (const rec of ctx.records.values()) {
    frozenAppliedDisk.set(rec.diskPath, rec.text);
  }
  const plan = planSafeSave({
    diskSnapshot: ctx.saved(),
    pendingWrites,
    registry: ctx.authoring.registry,
    kindOf: (f) => kindOf(ctx.authoring, f),
  });
  if (plan.removedTargets.length > 0) {
    if (ctx.prepareCodeGuard) await ctx.prepareCodeGuard();
    const decision = checkTargetsRemovable(
      ctx,
      "cannot delete",
      plan.removedTargets,
      plan.removedTargets,
    );
    if (!decision.ok) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: decision.reason ?? "cannot delete: target removal preconditions not met",
        issues: decision.issues ?? [],
      });
    }
  }
  await executeSavePlan(ctx, plan, frozenAppliedDisk, {
    pendingWrites,
    removedFiles: sorted,
    actionLabel: "cannot delete",
  });

  const inMemory = sorted.filter((file) => ctx.content(file) !== undefined);
  if (inMemory.length > 0) {
    const tx = ctx.session.begin(DISK, "document.write");
    try {
      const refused = inAnyOrder(inMemory, (file) =>
        tx.run("document.write", ctx.writing(file, undefined)),
      );
      if (refused.size > 0) {
        const firstErr = refused.values().next().value;
        if (firstErr) throw firstErr;
      }
      tx.commit();
    } catch (error) {
      if (tx.open) tx.bail();
      throw error;
    }
  }
  const latestStep = ctx.session.history.at(-1)?.id ?? -1;
  for (const file of sorted) {
    const rec = ctx.bySession.get(file);
    if (rec) {
      rec.text = null;
      rec.identity = null;
      rec.disk = undefined;
      rec.theirs = undefined;
      rec.base = undefined;
      rec.issues = [];
      rec.failure = undefined;
      rec.step = latestStep;
    }
    ctx.deleteManagedOwner(file);
  }
  ctx.invalidateState();
}

export async function writeSingleManagedFile(
  ctx: DocumentsContext,
  record: FileRecord,
  parsed: Content,
  normalizedText: string,
  beforeSwap?: () => Promise<void> | void,
): Promise<void> {
  try {
    if (normalizedText !== record.text) {
      await ctx.project.write(
        record.diskPath,
        normalizedText,
        record.text,
        beforeSwap ? { beforeSwap } : undefined,
      );
    } else if (beforeSwap) {
      await beforeSwap();
    }
  } catch (error) {
    if (error instanceof CommandError) throw error;
    if (error instanceof FileChangedError) {
      let cleanText: string | null = null;
      let diskHash: string | null = null;
      try {
        const snapshot = ctx.project.readRawSnapshot(record.diskPath);
        if (snapshot !== null) {
          cleanText = snapshot.text;
          diskHash = snapshot.rawSha256;
        }
      } catch (readError) {
        if (!(readError instanceof UnreadableError)) throw readError;
      }
      throw new ManagedSourceConflictError(record.sessionPath, cleanText, diskHash);
    }
    if (error instanceof UnreadableError) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: error.message,
        issues: [{ file: record.sessionPath, path: "", message: error.reason }],
      });
    }
    record.failure = messageOf(error);
    ctx.invalidateState();
    throw error;
  }
  ctx.texts.set(parsed, normalizedText);
  record.text = normalizedText;
  record.identity = readTextWithIdentity(ctx.project, record.diskPath).identity;
  record.disk = parsed;
  record.theirs = parsed;
  record.base = parsed;
  record.issues = [];
  record.failure = undefined;
  ctx.invalidateState();
}

/**
 * Executes a pre-validated multi-step save plan inside the write lock, advancing `appliedDisk`
 * (frozen from the exact `this.records` used to build `plan`) after each step and re-checking
 * source hashes + all potential referencing files against `appliedDisk` immediately before the
 * atomic swap of any step that removes keys/rows.
 */
export async function executeSavePlan(
  ctx: DocumentsContext,
  plan: ReturnType<typeof planSafeSave>,
  appliedDisk: Map<string, string | null>,
  commitGuard?: SaveCommitGuard,
  journal?: SaveJournal,
): Promise<void> {
  const last = ctx.session.history.at(-1)?.id ?? -1;
  const originalTexts = new Map<string, string | null>();

  const origMeta = new Map<
    string,
    {
      readonly record: FileRecord;
      readonly origDisk: Content | undefined;
      readonly step: number;
    }
  >();
  for (const step of plan.steps) {
    if (origMeta.has(step.file)) continue;
    const record = ctx.ensureRecord(step.file);
    if (!journal) ctx.agree(record, record.disk);
    origMeta.set(step.file, {
      record,
      origDisk: record.disk,
      step: last,
    });
  }

  const verifyCodeGuardBeforeDeletion = (targets: readonly ContentTarget[]) => {
    if (!ctx.codeGuard) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message:
          "cannot complete deletion step: code reference coverage is unavailable (no LSP code guard attached)",
      });
    }
    const recheck = ctx.codeGuard.checkCodeReferences({
      targets,
      skipManagedFiles: true,
      allowIncompleteCoverageTargets: ctx.allowedIncompleteTargets,
    });
    if (!recheck.ok) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: recheck.reason ?? "cannot complete deletion step: source files changed on disk",
        issues: recheck.issues ?? [],
      });
    }
  };

  for (const step of plan.steps) {
    const meta = origMeta.get(step.file)!;
    const { record } = meta;
    const expectedText = appliedDisk.get(record.diskPath) ?? null;
    const known =
      step.isFinal && record.theirs && dataEqual(step.content, record.theirs)
        ? record.theirs
        : step.content;
    const nextText = known
      ? (ctx.texts.get(known) ?? serializeContent(ctx.authoring, step.file, known))
      : null;

    const stepBeforeSwap = async () => {
      if (commitGuard?.allowSupersededManaged !== undefined) {
        const sup = commitGuard.allowSupersededManaged;
        const ownerNow = ctx.getManagedOwner(sup.file);
        if (ownerNow.mode === "visual") {
          throw new ManagedVisualDirtyError(sup.file);
        }
        if (ownerNow.mode === "source" && ownerNow.ownerSessionId !== sup.ownerSessionId) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `${sup.file} is locked by another source editing session`,
            issues: [{ file: sup.file, path: "", message: "locked by another source session" }],
          });
        }
      }

      if (step.isDeletion && plan.removedTargets.length > 0 && ctx.prepareCodeGuard) {
        await ctx.prepareCodeGuard();
      }
      if (step.isDeletion) {
        verifyCodeGuardBeforeDeletion(plan.removedTargets);
      }

      const effectivePending =
        commitGuard?.pendingWrites ??
        new Map<string, Content | undefined>([[step.file, step.content]]);
      const liveDisk = readLiveDiskSnapshotForCommit(ctx, effectivePending, {
        currentTargetFile: step.file,
        ...(step.isDeletion || journal ? { expectedDiskTexts: appliedDisk } : {}),
        originalTexts,
        checkDependents: true,
      });

      if (commitGuard && (step.isDeletion || step.isFinal)) {
        assertNoLiveUncommittedReferences(
          ctx,
          commitGuard.pendingWrites,
          commitGuard.removedFiles,
          {
            liveDisk,
            ...(commitGuard.allowSupersededManaged !== undefined
              ? { allowSupersededManaged: commitGuard.allowSupersededManaged }
              : {}),
            ...(commitGuard.checkOrphanPrefabOverrides !== undefined
              ? { checkOrphanPrefabOverrides: commitGuard.checkOrphanPrefabOverrides }
              : {}),
          },
        );
      }
      journal?.verify?.(journal.versions);
    };

    try {
      if (nextText !== expectedText) {
        const prior = journal ? ctx.project.rawMetaOf(record.diskPath) : null;
        await ctx.project.write(
          record.diskPath,
          nextText,
          expectedText,
          journal || step.isDeletion || (commitGuard && step.isFinal)
            ? { beforeSwap: stepBeforeSwap }
            : undefined,
        );
        if (journal) {
          const bom = prior?.hasBom ?? false;
          const staged = journal.versions.get(record.diskPath);
          journal.versions.set(record.diskPath, {
            before: staged ? staged.before : (prior?.rawSha256 ?? null),
            after: nextText === null ? null : hashLogicalTextAsDiskBytes(nextText, bom),
          });
          journal.restore.set(record, { bom, text: nextText });
        }
      } else if (step.isDeletion || (commitGuard && step.isFinal)) {
        await stepBeforeSwap();
      }
    } catch (error) {
      if (error instanceof FileChangedError) throw changedMeanwhile([step.file]);
      if (error instanceof UnreadableError) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: error.message,
          issues: [{ file: step.file, path: "", message: error.reason }],
        });
      }
      if (error instanceof CommandError) throw error;
      record.failure = messageOf(error);
      ctx.invalidateState();
      if (journal) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `cannot write ${step.file}: ${record.failure}`,
          issues: [{ file: step.file, path: "", message: record.failure }],
        });
      }
      throw error;
    }

    appliedDisk.set(record.diskPath, nextText);
    if (!originalTexts.has(record.diskPath)) originalTexts.set(record.diskPath, expectedText);
    if (step.isFinal) {
      const fullChanges = changesBetween(
        step.file,
        isDataFile(ctx.authoring, step.file),
        meta.origDisk,
        step.content,
      );
      const finish = () => {
        if (journal) ctx.agree(record, record.disk);
        const noteSaved = ctx.session.prepareSave(step.file, fullChanges);
        markWritten(ctx, record, step.content, nextText, meta.step, fullChanges);
        noteSaved();
      };
      if (journal) journal.finish.push(finish);
      else finish();
    } else if (!journal) {
      if (step.content && nextText !== null) ctx.texts.set(step.content, nextText);
      record.text = nextText;
      record.identity = nextText === null ? null : ctx.project.identityOf(record.diskPath);
      record.disk = step.content;
      record.issues = [];
      record.failure = undefined;
      ctx.invalidateState();
    }
  }
}

/**
 * Writes these files at their actual on-disk spelling. Whatever happens in the session meanwhile belongs to the next save.
 * Returns false if somebody else has written one of them since it was read: it is left as it is.
 */
export async function writePlainTargets(
  ctx: DocumentsContext,
  contents: ReadonlyMap<FileRecord, Content | undefined>,
  errors: unknown[] = [],
  beforeSwap?: (sessionPath: string) => Promise<void> | void,
): Promise<boolean> {
  const last = ctx.session.history.at(-1)?.id ?? -1;
  const work = [...contents].map(([record, content]) => {
    const { text: expected, theirs, step, sessionPath, diskPath } = record;
    const known = theirs && dataEqual(content, theirs) ? theirs : content;
    const text = known
      ? (ctx.texts.get(known) ?? serializeContent(ctx.authoring, sessionPath, known))
      : null;
    const isOurs = content === ctx.content(sessionPath);
    const changes = changesBetween(
      sessionPath,
      isDataFile(ctx.authoring, sessionPath),
      record.disk,
      content,
    );
    return {
      record,
      path: diskPath,
      content,
      text,
      expected,
      step: isOurs ? last : step,
      changes,
      noteSaved: ctx.session.prepareSave(sessionPath, changes),
    };
  });
  let isDone = true;
  for (const { record, path, content, text, expected, step, changes, noteSaved } of work) {
    const runBeforeSwap = beforeSwap ? () => beforeSwap(record.sessionPath) : undefined;
    try {
      if (text !== expected) {
        await ctx.project.write(
          path,
          text,
          expected,
          runBeforeSwap ? { beforeSwap: runBeforeSwap } : undefined,
        );
      } else if (runBeforeSwap) {
        await runBeforeSwap();
      }
    } catch (error) {
      if (error instanceof CommandError) throw error;
      const isOther = error instanceof FileChangedError || error instanceof UnreadableError;
      if (isOther) isDone = false;
      else {
        errors.push(error);
        record.failure = messageOf(error);
        ctx.invalidateState();
      }
      continue;
    }
    markWritten(ctx, record, content, text, step, changes);
    noteSaved();
  }
  return isDone;
}

/** The same has changed in `base` as on disk: what else is open there stays open, also if it has only been since. */
export function markWritten(
  ctx: DocumentsContext,
  record: FileRecord,
  disk: Content | undefined,
  text: string | null,
  step: number,
  changes: readonly DocumentOp[],
): void {
  const file = record.sessionPath;
  const isData = isDataFile(ctx.authoring, file);
  const beforeDisk = record.disk;
  const beforeBase = record.base;
  const isSettled = beforeBase === beforeDisk || dataEqual(ctx.content(file), disk);
  const base = isSettled ? disk : withWritten(isData, beforeBase, disk, changes);
  if (disk && text !== null) ctx.texts.set(disk, text);
  record.text = text;
  record.identity = text === null ? null : ctx.project.identityOf(record.diskPath);
  record.disk = disk;
  record.base = base;
  record.step = step;
  if (!ctx.isUnsaved(file)) record.pending.clear();
  record.issues = [];
  record.failure = undefined;
  if (isSettled) record.gone = undefined;
  if (text === null) record.diskPath = record.sessionPath;
  ctx.invalidateState();
  ctx.forget(record, changes);
  ctx.syncVisualOwnership([file]);
}
