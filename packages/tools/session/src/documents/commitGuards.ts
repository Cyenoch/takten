import {
  assetUses,
  CommandError,
  contentRefsInFiles,
  contentTargetKey,
  dataEqual,
  definedTargetsIn,
  formatContentTarget,
  knownTableNames,
  type ContentTarget,
  type DataRoot,
  type Files,
  type TargetRemovalDecision,
} from "@takten/commands";
import {
  DocumentError,
  formatIssue,
  jsonPointer,
  normalizeDocument,
  PREFAB_SUFFIX,
  resolveDocument,
  type Diagnostic,
  type DocumentIssue,
  type SourceDocument,
} from "@takten/scene";
import { FileChangedError } from "@takten/tools-host";

import { planSafeSave } from "../contentReferences";
import type { Content } from "../merge";
import { conflictOf, everyFile, readDisk, takeOver } from "./diskSync";
import {
  changedMeanwhile,
  isAuthoringDocument,
  isUnreadable,
  kindOf,
  ManagedInSourceEditError,
  ManagedVisualDirtyError,
  nameOf,
  parseText,
  readTextWithIdentity,
  sameFileIdentity,
  suffixesOf,
  UNREAD,
  validatedRegistry,
  type DiskSnapshot,
  type DocumentsContext,
  type FileRecord,
  type SupersededManaged,
} from "./types";

/** Verifies disk health (no conflicts/unreadable/invalid files) and code coverage before target removal. */
export function checkTargetsRemovable(
  ctx: DocumentsContext,
  what: string,
  removed: readonly ContentTarget[],
  onDiskRemoved: readonly ContentTarget[],
  allowIncompleteCoverageTargets?: ReadonlySet<string>,
): TargetRemovalDecision {
  if (removed.length === 0) return { ok: true };
  const closed = ctx.getClosed();
  if (closed.length > 0) {
    return {
      ok: false,
      reason: `${what}: unreadable folder(s) on disk (${closed.join(", ")}); cannot prove zero references`,
    };
  }
  const resolvingFile = ctx.getResolvingFile();
  for (const record of ctx.bySession.values()) {
    if (record.issues.length > 0 || (record.disk !== undefined && isUnreadable(record.disk))) {
      return {
        ok: false,
        reason: `${what}: ${record.sessionPath} is invalid or unreadable on disk; cannot prove zero references`,
        issues: record.issues,
      };
    }
    if (record.sessionPath !== resolvingFile && conflictOf(ctx, record.sessionPath) !== null) {
      return {
        ok: false,
        reason: `${what}: ${record.sessionPath} has an unanswered disk conflict; cannot prove zero references`,
        issues: [{ file: record.sessionPath, path: "", message: "has an unanswered conflict" }],
      };
    }
  }
  if (onDiskRemoved.length > 0) {
    if (!ctx.codeGuard) {
      return {
        ok: false,
        reason: `${what}: code reference coverage is unavailable (no LSP code guard attached); cannot remove saved key(s)`,
      };
    }
    return ctx.codeGuard.checkCodeReferences({
      targets: onDiskRemoved,
      ...(allowIncompleteCoverageTargets && allowIncompleteCoverageTargets.size > 0
        ? { allowIncompleteCoverageTargets }
        : {}),
    });
  }
  return { ok: true };
}

/**
 * Re-scans and re-reads all managed documents live from disk (via root-pinned `O_NOFOLLOW` +
 * `(dev, ino)` `readWithIdentity`) inside the `beforeSwap` critical section so commits never rely
 * on stale pre-lock `this.saved()` snapshots.
 */
export function readLiveDiskSnapshotForCommit(
  ctx: DocumentsContext,
  pendingWrites: ReadonlyMap<string, Content | undefined>,
  options?: {
    readonly currentTargetFile?: string;
    readonly expectedDiskTexts?: ReadonlyMap<string, string | null>;
    readonly originalTexts?: ReadonlyMap<string, string | null>;
    readonly checkDependents?: boolean;
  },
): {
  readonly documents: Map<string, SourceDocument>;
  readonly data: Map<string, DataRoot>;
} {
  const scanNow = ctx.project.scan(suffixesOf(ctx.authoring));
  if (
    scanNow.closed.length > 0 &&
    (options?.checkDependents || options?.expectedDiskTexts !== undefined)
  ) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `cannot commit: unreadable folder(s) on disk (${scanNow.closed.join(", ")})`,
    });
  }

  const candidates = new Map<
    string,
    {
      readonly sessionPath: string;
      readonly diskPath: string;
      readonly record: FileRecord | undefined;
    }
  >();
  const addCandidate = (rawPath: string) => {
    if (!isAuthoringDocument(ctx.authoring, rawPath)) return;
    const record = ctx.resolveRecord(rawPath);
    const sessionPath = record?.sessionPath ?? rawPath;
    const diskPath = record?.diskPath ?? rawPath;
    const key = ctx.project.sameName(diskPath);
    if (!candidates.has(key)) {
      candidates.set(key, { sessionPath, diskPath, record });
    }
  };
  for (const file of scanNow.files) addCandidate(file);
  for (const record of ctx.bySession.values()) {
    addCandidate(record.sessionPath);
    addCandidate(record.diskPath);
  }
  for (const file of pendingWrites.keys()) addCandidate(file);
  if (options?.expectedDiskTexts) {
    for (const diskPath of options.expectedDiskTexts.keys()) addCandidate(diskPath);
  }

  const drifted: string[] = [];
  const documents = new Map<string, SourceDocument>();
  const data = new Map<string, DataRoot>();
  const brokenIssues = new Map<string, readonly DocumentIssue[]>();
  const checkTargetSet =
    options?.currentTargetFile !== undefined ? new Set([options.currentTargetFile]) : pendingWrites;

  for (const { sessionPath, diskPath, record } of candidates.values()) {
    const live = readTextWithIdentity(ctx.project, diskPath);
    const originalText = options?.originalTexts?.get(diskPath);
    const wasStepped = originalText !== undefined;

    if (checkTargetSet.has(sessionPath)) {
      const expectedText =
        options?.expectedDiskTexts !== undefined
          ? (options.expectedDiskTexts.get(diskPath) ?? null)
          : (record?.text ?? null);
      const identityDrifted =
        !wasStepped &&
        record !== undefined &&
        record.identity !== undefined &&
        !sameFileIdentity(live.identity, record.identity);
      if (
        (live.text !== null && live.text.startsWith(UNREAD)) ||
        live.text !== expectedText ||
        identityDrifted
      ) {
        throw new FileChangedError(diskPath);
      }
    } else if (options?.expectedDiskTexts !== undefined) {
      if (options.expectedDiskTexts.has(diskPath)) {
        const expectedOther = options.expectedDiskTexts.get(diskPath) ?? null;
        const identityDrifted =
          !wasStepped &&
          record !== undefined &&
          record.identity !== undefined &&
          !sameFileIdentity(live.identity, record.identity);
        if (
          (live.text !== null && live.text.startsWith(UNREAD)) ||
          live.text !== expectedOther ||
          identityDrifted
        ) {
          drifted.push(diskPath);
        }
      } else if (live.text !== null) {
        drifted.push(diskPath);
      }
    }

    // A partially swapped set may not form a valid registry. After checking
    // the applied bytes, compare the original revision to the complete plan.
    const text = wasStepped && options?.expectedDiskTexts ? originalText : live.text;
    if (text === null) continue;
    try {
      const parsed = parseText(ctx.authoring, sessionPath, text);
      if (kindOf(ctx.authoring, sessionPath)) {
        data.set(sessionPath, parsed as DataRoot);
      } else {
        documents.set(sessionPath, parsed as SourceDocument);
      }
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      brokenIssues.set(sessionPath, error.issues);
      if (
        !pendingWrites.has(sessionPath) &&
        options?.checkDependents &&
        !(record && record.issues.length > 0 && record.text === text)
      ) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `cannot commit while ${sessionPath} on disk has validation errors`,
          issues: error.issues,
        });
      }
    }
  }

  if (drifted.length > 0) {
    throw changedMeanwhile(drifted.sort());
  }

  const cyclicDocs: string[] = [];
  for (const docFile of documents.keys()) {
    try {
      resolveDocument(documents, ctx.authoring.registry, docFile);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      cyclicDocs.push(docFile);
      const rec = ctx.resolveRecord(docFile);
      if (!pendingWrites.has(docFile) && options?.checkDependents && !rec?.issues.length) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `cannot commit while ${docFile} on disk has prefab cycle errors`,
          issues: error.issues,
        });
      }
    }
  }
  for (const docFile of cyclicDocs) documents.delete(docFile);

  return { documents, data };
}

function changesDocumentDependencies(
  ctx: DocumentsContext,
  pending: ReadonlyMap<string, Content | undefined>,
): boolean {
  for (const file of pending.keys()) {
    if (file.endsWith(PREFAB_SUFFIX) || kindOf(ctx.authoring, file)?.editingRegistry) return true;
  }
  return false;
}

function activeManagedBuffers(ctx: DocumentsContext) {
  const activeEntries = new Map<string, string>();
  for (const [file, buffer] of ctx.getLiveManagedBuffers?.() ?? [])
    activeEntries.set(file, buffer.text);
  for (const [file, buffer] of ctx.getLiveSourceBuffers?.() ?? []) {
    if (isAuthoringDocument(ctx.authoring, file)) activeEntries.set(file, buffer.text);
  }
  return activeEntries;
}

/** Only the editor can rewrite its source buffers. Saved and visual references have their own edits. */
export function assertSourceReferencesSurvive(
  ctx: DocumentsContext,
  gone: readonly string[],
): void {
  if (gone.length === 0) return;
  for (const [file, text] of activeManagedBuffers(ctx)) {
    if (!isAuthoringDocument(ctx.authoring, file)) continue;
    let content: Content;
    try {
      content = parseText(ctx.authoring, file, text);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot move files while active source buffer ${file} has validation errors`,
        issues: error.issues,
      });
    }
    const users = ctx.users(file, content);
    for (const name of gone) {
      const uses = assetUses(users, name, ctx.project.sameName);
      if (uses.length) {
        throw new CommandError({
          code: "UNSAVED_FILE",
          message: `${name} is referenced in unsaved source buffer ${file}`,
          issues: uses.map(({ path }) => ({ file, path, message: `names ${name}` })),
        });
      }
    }
  }
}

/**
 * Check the complete pending write set against disk, visual edits and active source drafts.
 * Each view must have a valid editing registry and preserve content, prefab and asset references.
 */
export function assertNoLiveUncommittedReferences(
  ctx: DocumentsContext,
  pendingWrites: ReadonlyMap<string, Content | undefined>,
  removedFiles: readonly string[] = [],
  options?: {
    readonly liveDisk?: DiskSnapshot;
    readonly allowSupersededManaged?: SupersededManaged;
    readonly checkOrphanPrefabOverrides?: boolean;
  },
): void {
  const kindOfFn = (f: string) => kindOf(ctx.authoring, f);
  const { registry } = ctx.authoring;
  const applyPending = (state: {
    documents: Map<string, SourceDocument>;
    data: Map<string, DataRoot>;
  }) => {
    for (const [file, content] of pendingWrites) {
      if (kindOfFn(file)) {
        if (content !== undefined) state.data.set(file, content as DataRoot);
        else state.data.delete(file);
      } else {
        if (content !== undefined) state.documents.set(file, content as SourceDocument);
        else state.documents.delete(file);
      }
    }
  };

  const diskBefore = options?.liveDisk ?? ctx.saved();
  const diskAfter = {
    documents: new Map(diskBefore.documents),
    data: new Map(diskBefore.data),
  };
  applyPending(diskAfter);

  const projectedVisual = {
    documents: new Map(ctx.session.documents),
    data: new Map(ctx.session.data),
  };
  applyPending(projectedVisual);

  const diskBeforeTargets = definedTargetsIn(diskBefore.data, kindOfFn);
  const diskAfterTargets = definedTargetsIn(diskAfter.data, kindOfFn);
  const visualBeforeTargets = definedTargetsIn(ctx.session.data, kindOfFn);
  const visualAfterTargets = definedTargetsIn(projectedVisual.data, kindOfFn);

  const removedTargetMap = new Map<string, ContentTarget>();
  for (const [key, entry] of diskBeforeTargets) {
    if (!diskAfterTargets.has(key)) removedTargetMap.set(key, entry.target);
  }
  for (const [key, entry] of visualBeforeTargets) {
    if (!visualAfterTargets.has(key)) removedTargetMap.set(key, entry.target);
  }

  const validateProjection = (before: Files, state: Files, where: string) => {
    const projected = validatedRegistry(ctx.authoring, state.data);
    for (const [file, data] of state.data) {
      const kind = kindOfFn(file);
      if (!kind?.documentSaveIssue) continue;
      // An accepted edit is already present in the visual view. Compare writes to disk.
      const previous = pendingWrites.has(file) ? diskBefore.data.get(file) : data;
      const issue = kind.documentSaveIssue(data, previous, before.documents, state.documents);
      if (issue)
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `cannot save: ${file} in ${where} references ${formatIssue(issue)}`,
          issues: [issue],
        });
    }
    if (removedFiles.length === 0) return;
    const removedSet = new Set(removedFiles);
    const users = {
      ...state,
      registry: projected,
      kindOf: kindOfFn,
      assetsDir: ctx.assetsDir,
    };
    for (const targetFile of removedFiles) {
      const uses = assetUses(users, targetFile, ctx.project.sameName).filter(
        (u) => !removedSet.has(u.file),
      );
      if (uses.length > 0) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `${targetFile} is referenced in ${where} (${[...new Set(uses.map((u) => u.file))].join(", ")})`,
          issues: uses.map((u) => ({
            file: u.file,
            path: u.path,
            message: `names ${targetFile}`,
          })),
        });
      }
    }
  };

  validateProjection(diskBefore, diskAfter, "saved files");
  validateProjection(ctx.session, projectedVisual, "unsaved editor state");

  const resolve = ({ documents, data }: Files, file: string) =>
    resolveDocument(documents, validatedRegistry(ctx.authoring, data), file);
  const affectsDependents = changesDocumentDependencies(ctx, pendingWrites);
  const blocking = (d: Diagnostic) =>
    d.severity === "error" ||
    ((affectsDependents || options?.checkOrphanPrefabOverrides) &&
      /^(?:orphan|dangling)-/.test(d.code));
  const hasRegistry = ctx.authoring.dataKinds?.some((kind) => kind.editingRegistry);
  const checkDocuments = (before: Files, after: Files, where: string) => {
    for (const file of after.documents.keys()) {
      if (pendingWrites.has(file) ? !hasRegistry : !affectsDependents) continue;
      const diagnostics = resolve(after, file).diagnostics.filter(
        (d) => d.file === file && blocking(d),
      );
      if (!diagnostics.length) continue;
      const known = new Set(
        before.documents.has(file)
          ? resolve(before, file)
              .diagnostics.filter((d) => d.file === file && blocking(d))
              .map(nameOf)
          : [],
      );
      const newlyBroken = diagnostics.filter((d) => !known.has(nameOf(d)));
      if (newlyBroken.length > 0) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `cannot save: ${where} document ${file} would become invalid (${newlyBroken[0]!.message})`,
          issues: newlyBroken,
        });
      }
    }
  };
  if (affectsDependents || hasRegistry) {
    checkDocuments(diskBefore, diskAfter, "saved");
    checkDocuments(ctx.session, projectedVisual, "unsaved");
  }

  if (removedTargetMap.size > 0) {
    const tableNames = knownTableNames(projectedVisual.data, kindOfFn, [
      ...removedTargetMap.values(),
    ]);
    for (const t of knownTableNames(diskBefore.data, kindOfFn)) tableNames.add(t);
    for (const t of knownTableNames(diskAfter.data, kindOfFn)) tableNames.add(t);

    const diskRefs = contentRefsInFiles(diskAfter, registry, kindOfFn, tableNames);
    const danglingDisk = diskRefs.filter((ref) => {
      const k = contentTargetKey(ref.target);
      return removedTargetMap.has(k) && !diskAfterTargets.has(k);
    });
    if (danglingDisk.length > 0) {
      const issues: DocumentIssue[] = danglingDisk.map((ref) => ({
        file: ref.file,
        path: jsonPointer(ref.path),
        message: `referenced in saved files: ${formatContentTarget(ref.target)}`,
      }));
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot save: unresolved references in saved files (${issues.map((i) => `${i.file}#${i.path}: ${i.message}`).join("; ")})`,
        issues,
      });
    }

    const visualRefs = contentRefsInFiles(projectedVisual, registry, kindOfFn, tableNames);
    const danglingVisual = visualRefs.filter((ref) => {
      const k = contentTargetKey(ref.target);
      return removedTargetMap.has(k) && !visualAfterTargets.has(k);
    });
    if (danglingVisual.length > 0) {
      const issues: DocumentIssue[] = danglingVisual.map((ref) => ({
        file: ref.file,
        path: jsonPointer(ref.path),
        message: `referenced in unsaved editor state: ${formatContentTarget(ref.target)}`,
      }));
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot save: unresolved references in unsaved editor state (${issues.map((i) => `${i.file}#${i.path}: ${i.message}`).join("; ")})`,
        issues,
      });
    }
  }

  const activeEntries = activeManagedBuffers(ctx);
  if (activeEntries.size > 0) {
    const removedSet = new Set(removedFiles);
    const projectedSourceBefore = {
      documents: new Map(diskBefore.documents),
      data: new Map(diskBefore.data),
    };
    const projectedSource = {
      documents: new Map(diskAfter.documents),
      data: new Map(diskAfter.data),
    };
    const supersededSelfDrafts = new Map<string, Content>();
    const activeDocFiles: string[] = [];

    for (const [dirtyFile, dirtyText] of activeEntries) {
      if (!isAuthoringDocument(ctx.authoring, dirtyFile)) continue;
      if (removedSet.has(dirtyFile)) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `cannot delete ${dirtyFile} while it has an active source draft`,
          issues: [{ file: dirtyFile, path: "", message: "has an active source draft" }],
        });
      }
      try {
        let parsedDirty = parseText(ctx.authoring, dirtyFile, dirtyText);
        const dk = kindOfFn(dirtyFile);
        if (dk) {
          parsedDirty = dk.normalize(parsedDirty as DataRoot, dirtyFile);
        } else {
          parsedDirty = normalizeDocument(parsedDirty as SourceDocument, dirtyFile, registry);
        }

        if (pendingWrites.has(dirtyFile)) {
          const committedContent = pendingWrites.get(dirtyFile);
          if (committedContent === undefined) {
            throw new CommandError({
              code: "NOT_ALLOWED",
              message: `cannot delete ${dirtyFile} while it has an active source draft`,
              issues: [{ file: dirtyFile, path: "", message: "has an active source draft" }],
            });
          }
          if (!dataEqual(parsedDirty, committedContent)) {
            const currentOwner = ctx.getManagedOwner(dirtyFile);
            const allowed = options?.allowSupersededManaged;
            const isAuthorizedSuperseded =
              allowed !== undefined &&
              allowed.file === dirtyFile &&
              currentOwner.mode === "source" &&
              currentOwner.ownerSessionId === allowed.ownerSessionId &&
              currentOwner.docVersion > allowed.savedVersion;
            if (!isAuthorizedSuperseded) {
              throw new CommandError({
                code: "NOT_ALLOWED",
                message: `cannot commit ${dirtyFile}: active source draft has diverged from the content being committed`,
                issues: [{ file: dirtyFile, path: "", message: "active source draft diverged" }],
              });
            }
            supersededSelfDrafts.set(dirtyFile, parsedDirty);
          }
          if (!dk) activeDocFiles.push(dirtyFile);
          continue;
        }

        if (dk) {
          projectedSourceBefore.data.set(dirtyFile, parsedDirty as DataRoot);
          projectedSource.data.set(dirtyFile, parsedDirty as DataRoot);
        } else {
          projectedSourceBefore.documents.set(dirtyFile, parsedDirty as SourceDocument);
          projectedSource.documents.set(dirtyFile, parsedDirty as SourceDocument);
          activeDocFiles.push(dirtyFile);
        }
      } catch (error) {
        if (error instanceof DocumentError) {
          if (
            pendingWrites.has(dirtyFile) ||
            removedTargetMap.size > 0 ||
            removedFiles.length > 0 ||
            affectsDependents
          ) {
            throw new CommandError({
              code: "NOT_ALLOWED",
              message: `cannot commit while active source buffer ${dirtyFile} has validation errors`,
              issues: error.issues,
            });
          }
          continue;
        }
        throw error;
      }
    }

    const validateProjectedSourceView = (view: Files) => {
      validateProjection(projectedSourceBefore, view, "unsaved source buffers");

      const docsToVerify = new Set<string>(activeDocFiles);
      for (const [writtenFile, writtenContent] of pendingWrites) {
        if (writtenContent !== undefined && !kindOfFn(writtenFile)) {
          docsToVerify.add(writtenFile);
        }
      }
      for (const docFile of docsToVerify) {
        if (!view.documents.has(docFile)) continue;
        const hadDocBefore = projectedSourceBefore.documents.has(docFile);
        const beforeKnown = new Set(
          hadDocBefore && !pendingWrites.has(docFile)
            ? resolve(projectedSourceBefore, docFile)
                .diagnostics.filter(
                  (d) =>
                    d.file === docFile &&
                    (d.severity === "error" || /^(?:orphan|dangling)-/.test(d.code)),
                )
                .map(nameOf)
            : [],
        );
        const afterDiags = resolve(view, docFile).diagnostics.filter(
          (d) =>
            d.file === docFile && (d.severity === "error" || /^(?:orphan|dangling)-/.test(d.code)),
        );
        const newlyBroken = afterDiags.filter((d) => !beforeKnown.has(nameOf(d)));
        if (newlyBroken.length > 0) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot save: active source draft ${docFile} conflicts with committed prefab/scene changes (${newlyBroken[0]!.message})`,
            issues: newlyBroken,
          });
        }
      }

      const sourceBeforeTargets = definedTargetsIn(projectedSourceBefore.data, kindOfFn);
      const sourceAfterTargets = definedTargetsIn(view.data, kindOfFn);
      const draftRemovedTargets = new Map<string, ContentTarget>(removedTargetMap);
      for (const [key, entry] of diskBeforeTargets) {
        if (!sourceAfterTargets.has(key)) draftRemovedTargets.set(key, entry.target);
      }
      for (const [key, entry] of sourceBeforeTargets) {
        if (!sourceAfterTargets.has(key)) draftRemovedTargets.set(key, entry.target);
      }

      if (draftRemovedTargets.size > 0) {
        const tableNames = knownTableNames(view.data, kindOfFn, [...draftRemovedTargets.values()]);
        for (const t of knownTableNames(diskBefore.data, kindOfFn)) tableNames.add(t);
        const beforeRefs = new Set(
          contentRefsInFiles(projectedSourceBefore, registry, kindOfFn, tableNames)
            .filter((ref) => !sourceBeforeTargets.has(contentTargetKey(ref.target)))
            .map((ref) => `${ref.file}#${jsonPointer(ref.path)}=>${contentTargetKey(ref.target)}`),
        );
        const sourceRefs = contentRefsInFiles(view, registry, kindOfFn, tableNames);
        const danglingSource = sourceRefs.filter((ref) => {
          const k = contentTargetKey(ref.target);
          if (sourceAfterTargets.has(k) || !draftRemovedTargets.has(k)) return false;
          const sig = `${ref.file}#${jsonPointer(ref.path)}=>${k}`;
          return pendingWrites.has(ref.file) || !beforeRefs.has(sig);
        });
        if (danglingSource.length > 0) {
          const issues: DocumentIssue[] = danglingSource.map((ref) => ({
            file: ref.file,
            path: jsonPointer(ref.path),
            message: `referenced in active source buffer: ${formatContentTarget(ref.target)}`,
          }));
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot save: unresolved references across active source buffers (${issues.map((i) => `${i.file}#${i.path}: ${i.message}`).join("; ")})`,
            issues,
          });
        }
      }
    };

    validateProjectedSourceView(projectedSource);

    if (supersededSelfDrafts.size > 0) {
      const projectedWithSelfDrafts = {
        documents: new Map(projectedSource.documents),
        data: new Map(projectedSource.data),
      };
      for (const [file, draftContent] of supersededSelfDrafts) {
        if (kindOfFn(file)) {
          projectedWithSelfDrafts.data.set(file, draftContent as DataRoot);
        } else {
          projectedWithSelfDrafts.documents.set(file, draftContent as SourceDocument);
        }
      }
      validateProjectedSourceView(projectedWithSelfDrafts);
    }
  }
}

/**
 * Re-verifies live disk `(dev, ino)` & content, ALL active source drafts (including the committing
 * file's own active draft), visual edits, and live TS overlays right inside the `beforeSwap` critical section.
 */
export async function revalidateCommitCriticalSection(
  ctx: DocumentsContext,
  pendingWrites: ReadonlyMap<string, Content | undefined>,
  removedFiles: readonly string[],
  removedTargets: readonly ContentTarget[],
  actionLabel: string,
  allowSupersededManaged?: SupersededManaged,
  currentTargetFile?: string,
  checkOrphanPrefabOverrides?: boolean,
): Promise<void> {
  if (allowSupersededManaged !== undefined) {
    const ownerNow = ctx.getManagedOwner(allowSupersededManaged.file);
    if (ownerNow.mode === "visual") {
      throw new ManagedVisualDirtyError(allowSupersededManaged.file);
    }
    if (
      ownerNow.mode === "source" &&
      ownerNow.ownerSessionId !== allowSupersededManaged.ownerSessionId
    ) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${allowSupersededManaged.file} is locked by another source editing session`,
        issues: [
          {
            file: allowSupersededManaged.file,
            path: "",
            message: "locked by another source session",
          },
        ],
      });
    }
  }

  if (removedTargets.length > 0 && ctx.prepareCodeGuard) {
    await ctx.prepareCodeGuard();
  }

  const liveDisk = readLiveDiskSnapshotForCommit(ctx, pendingWrites, {
    ...(currentTargetFile !== undefined ? { currentTargetFile } : {}),
    checkDependents:
      removedTargets.length > 0 ||
      removedFiles.length > 0 ||
      changesDocumentDependencies(ctx, pendingWrites),
  });

  const hasTargetKinds = (ctx.authoring.dataKinds ?? []).some(
    (kind) => kind.definedTargets !== undefined,
  );
  const mergedRemovedTargets = new Map<string, ContentTarget>();
  for (const t of removedTargets) mergedRemovedTargets.set(contentTargetKey(t), t);
  if (hasTargetKinds) {
    const livePlan = planSafeSave({
      diskSnapshot: liveDisk,
      pendingWrites,
      registry: ctx.authoring.registry,
      kindOf: (f) => kindOf(ctx.authoring, f),
    });
    for (const t of livePlan.removedTargets) {
      mergedRemovedTargets.set(contentTargetKey(t), t);
    }
  }
  const effectiveRemovedTargets = [...mergedRemovedTargets.values()];

  if (effectiveRemovedTargets.length > removedTargets.length && ctx.prepareCodeGuard) {
    await ctx.prepareCodeGuard();
  }
  assertNoLiveUncommittedReferences(ctx, pendingWrites, removedFiles, {
    liveDisk,
    ...(allowSupersededManaged !== undefined ? { allowSupersededManaged } : {}),
    ...(checkOrphanPrefabOverrides !== undefined ? { checkOrphanPrefabOverrides } : {}),
  });
  if (effectiveRemovedTargets.length > 0) {
    if (!ctx.codeGuard) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${actionLabel}: code reference coverage is unavailable (no LSP code guard attached)`,
      });
    }
    const guardResult = ctx.codeGuard.checkCodeReferences({
      targets: effectiveRemovedTargets,
      skipManagedFiles: true,
      allowIncompleteCoverageTargets: ctx.allowedIncompleteTargets,
    });
    if (!guardResult.ok) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${actionLabel}: ${guardResult.reason ?? "blocked by live code references"}`,
        issues: guardResult.issues ?? [],
      });
    }
  }
}

/**
 * Preflights whether an entire set of files (managed documents, plain assets, or code files in a
 * directory impact set) can be deleted without violating `ownerOf`, `ManagedEditOwner`, disk/live
 * `assetUses`, or disk/live `ContentTarget` & TypeScript code reference invariants.
 */
export async function assertFilesDeletableCore(
  ctx: DocumentsContext,
  files: readonly string[],
): Promise<void> {
  ctx.assertNoTransaction();
  if (files.length === 0) return;
  takeOver(ctx, readDisk(ctx, everyFile(ctx)));
  ctx.syncVisualOwnership();
  const pendingManaged = new Map<string, Content | undefined>();
  for (const file of files) {
    const ownerMsg = ctx.sessionDisk.ownerOf?.(file);
    if (ownerMsg !== undefined) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot delete ${file}: ${ownerMsg}`,
        issues: [{ file, path: "", message: ownerMsg }],
      });
    }
    if (isAuthoringDocument(ctx.authoring, file)) {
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
      pendingManaged.set(file, undefined);
    }
  }

  assertNoLiveUncommittedReferences(ctx, pendingManaged, files);

  if (pendingManaged.size > 0) {
    const plan = planSafeSave({
      diskSnapshot: ctx.saved(),
      pendingWrites: pendingManaged,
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
  }
}
