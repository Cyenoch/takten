import {
  applyRefEdits,
  assetUses,
  checkRefEdits,
  codeUses,
  CommandError,
  dataEqual,
  diskMoves,
  findRefEdits,
  invertRefEdits,
  isStaged,
  partAfterEdits,
  readVersions,
  stepFailure,
  type Files,
  type HistoryEntry,
  type PreparedStep,
  type RefEdit,
  type Stuck,
} from "@takten/commands";
import { DocumentError, jsonPointer, type DocumentIssue } from "@takten/scene";
import { FileChangedError, type Replaced } from "@takten/tools-host";
import { Effect } from "effect";

import type { Content } from "../merge";
import { assertSourceReferencesSurvive } from "./commitGuards";
import { conflictOf, everyFile, openIn, parseDiskText, readDisk, take, takeOver } from "./diskSync";
import {
  changedMeanwhile,
  isAuthoringDocument,
  isUnreadable,
  messageOf,
  readText,
  serializeContent,
  suffixesOf,
  UNREAD,
  type DocumentsContext,
  type FileRecord,
  type Kept,
  type Landed,
  type PlannedRenameWrite,
  type Renaming,
  type TheirsRenamed,
} from "./types";

export function stepOnDiskEffect(
  ctx: DocumentsContext,
  prepare: () => PreparedStep | null,
): Effect.Effect<HistoryEntry | null, unknown> {
  return Effect.gen(function* () {
    ctx.assertNoTransaction();
    takeOver(ctx, readDisk(ctx, everyFile(ctx)));
    const step = prepare();
    if (!step) return null;
    ctx.assertStepNotSourceLocked(step);
    const { versions, plannedWrites } = validateStepOnDisk(ctx, step);
    const tidy = yield* changeDiskEffect(ctx, step, plannedWrites);

    for (const write of plannedWrites) landed(ctx, write);
    const entry = step.commit(versions);
    for (const { record } of plannedWrites) {
      const editor = ctx.content(record.sessionPath);
      if (editor !== undefined && dataEqual(editor, record.disk)) {
        if (record.text !== null) ctx.texts.set(editor, record.text);
        record.disk = editor;
        if (!conflictOf(ctx, record.sessionPath)) {
          record.base = editor;
          record.step = entry.id;
        }
      }
    }
    yield* tidy;
    return entry;
  });
}

/**
 * Moves the files and writes what names them, or leaves the disk as it was. The old files are kept until `tidy`, which the
 * result is, so nothing has to be written to take it all back. If the disk refuses that too, the error names what is left,
 * and the session knows what is in those files.
 */
function changeDiskEffect(
  ctx: DocumentsContext,
  step: Renaming,
  writes: readonly PlannedRenameWrite[],
): Effect.Effect<Effect.Effect<void, unknown>, unknown> {
  return Effect.gen(function* () {
    const moving = diskMoves(ctx.sessionDisk, step.diskMoves);
    const replaced: { readonly write: PlannedRenameWrite; readonly old: Replaced }[] = [];
    const discardAll = Effect.forEach(
      replaced,
      ({ old }) => Effect.tryPromise({ try: () => old.discard(), catch: (cause) => cause }),
      { discard: true },
    );
    const all = Effect.gen(function* () {
      yield* Effect.try({ try: () => moving.run(), catch: (cause) => cause });
      for (const write of writes) {
        const { record, postDiskPath, nextText, expectedText } = write;
        if (nextText === expectedText) continue;
        const old = yield* Effect.tryPromise({
          try: () => ctx.project.exchange(postDiskPath, nextText, expectedText),
          catch: (cause) => wrapRenameWriteError(record.sessionPath, cause),
        });
        replaced.push({ write, old });
      }
      // The step knows the documents as they were when it began, and each write has only looked at its own file, some
      // writes ago. From here to the history nothing waits.
      const changed = yield* Effect.try({
        try: () => [
          ...namingGone(ctx, step, writes),
          ...replaced
            .filter(({ old }) => !old.isUnchanged())
            .map(({ write }) => write.record.sessionPath),
        ],
        catch: (cause) => cause,
      });
      if (changed.length > 0) yield* Effect.fail(changedMeanwhile([...new Set(changed)]));
    });
    const takeBack = (cause: unknown) =>
      Effect.gen(function* () {
        const [, kept] = yield* Effect.partition(replaced.toReversed(), ({ write, old }) =>
          Effect.tryPromise({ try: () => old.restore(), catch: (why) => ({ write, why }) }),
        );
        // Before anybody looks into the files, which can fail too.
        const unmoved = moving.rollback();
        const left = kept.flatMap(({ write, why }): Kept[] => {
          if (!(why instanceof FileChangedError)) return [{ write, why, theirs: null }];
          const isThere = unmoved.some(({ issue }) => issue.file === write.postDiskPath);
          const theirs = withOldNames(
            ctx,
            step,
            write,
            isThere ? write.postDiskPath : write.record.diskPath,
          );
          return theirs === undefined ? [] : [{ write, why, theirs }];
        });
        const stuck: Stuck[] = left.map(({ write, why }) => ({
          issue: { file: write.record.sessionPath, path: "", message: "could not be put back" },
          cause: why,
        }));
        stuck.push(...unmoved);
        if (stuck.length > 0) {
          for (const { write, theirs } of left) {
            if (theirs) takeRenamed(ctx, write.record, theirs);
            else landed(ctx, write);
          }
          takeOver(ctx, readDisk(ctx, everyFile(ctx)));
          for (const { write, why } of left) write.record.failure = messageOf(why);
          ctx.invalidateState();
        }
        return yield* Effect.fail(stepFailure(cause, stuck));
      }).pipe(Effect.ensuring(Effect.orDie(discardAll)));
    yield* all.pipe(Effect.catch(takeBack));
    return Effect.andThen(
      discardAll,
      Effect.try({ try: () => moving.finish(), catch: (cause) => cause }),
    );
  });
}

function disappearingNames(ctx: DocumentsContext, { moves, diskMoves }: Renaming): string[] {
  const { sameName } = ctx.project;
  const moved = [...moves, ...diskMoves];
  const arriving = new Set(moved.map(({ to }) => sameName(to)));
  return [...new Set(moved.map(({ from }) => from))].filter(
    (from) => !isStaged(from) && !arriving.has(sameName(from)),
  );
}

/**
 * The documents on disk that name a file which the step takes away, in a place where the step leaves no such name, or that
 * cannot be read any more: somebody has saved them since it began, or made them. They are only looked at, so the session
 * knows of them what it knew.
 */
function namingGone(
  ctx: DocumentsContext,
  step: Renaming,
  writes: readonly PlannedRenameWrite[],
): string[] {
  const { moves, diskMoves: dMoves } = step;
  const gone = disappearingNames(ctx, step);
  // A source owner can keep typing while the asynchronous disk exchanges run.
  assertSourceReferencesSurvive(ctx, gone);
  if (gone.length === 0) return [];
  const { sameName } = ctx.project;
  const onDisk = new Map(dMoves.map(({ from, to }) => [from, to]));
  const inSession = new Map(moves.map(({ from, to }) => [from, to]));
  const planned = new Map(writes.map((write) => [write.record, write]));
  const records = new Map<string, FileRecord>();
  for (const record of ctx.bySession.values()) {
    // The destination may still have an empty record until the rename commits.
    if (record.text === null) continue;
    records.set(sameName(onDisk.get(record.diskPath) ?? record.diskPath), record);
  }
  const placesIn = (file: string, content: Content | undefined) =>
    gone.flatMap((name) =>
      assetUses(ctx.users(file, content), name, sameName).map(({ path }) => `${name}\n${path}`),
    );
  return ctx.project
    .scan(suffixesOf(ctx.authoring))
    .files.filter((path) => isAuthoringDocument(ctx.authoring, path))
    .flatMap((path) => {
      const record = records.get(sameName(path));
      const write = record && planned.get(record);
      const text = readText(ctx.project, path, "look");
      const known = write ? write.nextText : (record?.text ?? null);
      if (text === null || text === known) return [];
      // Nobody knows what one names that cannot be read any more.
      if (text.startsWith(UNREAD)) return [record?.sessionPath ?? path];
      const file = record ? (inSession.get(record.sessionPath) ?? record.sessionPath) : path;
      const { disk, issues } = parseDiskText(ctx, file, text);
      // One that is not valid may name it anywhere.
      if (issues.length > 0) {
        const { assetsDir } = ctx;
        const isIn = (name: string) =>
          codeUses([{ file, text }], name, { assetsDir, isFolder: false }).length > 0;
        return gone.some(isIn) ? [record?.sessionPath ?? path] : [];
      }
      const isValid = record !== undefined && record.issues.length === 0;
      const left = new Set(
        placesIn(file, write ? write.nextDisk : isValid ? record.disk : undefined),
      );
      return placesIn(file, disk).some((place) => !left.has(place))
        ? [record?.sessionPath ?? path]
        : [];
    });
}

/**
 * What somebody else has made of a planned write that is taken back, now at `diskPath`, with the names that the files
 * have again, and the edits that lead from there to what they wrote: they named the files as the step had them, wherever
 * they have put that. What named a file so before the step stays. Null if nobody can tell, because their text is not valid
 * or cannot have those names; undefined if nothing is to do, because it has none of the names that the step gave, or is gone.
 */
function withOldNames(
  ctx: DocumentsContext,
  { moves, diskMoves: dMoves }: Renaming,
  { record }: PlannedRenameWrite,
  diskPath: string,
): TheirsRenamed | null | undefined {
  const file = record.sessionPath;
  const text = readText(ctx.project, diskPath);
  if (text === null) return undefined;
  const { disk, issues } = parseDiskText(ctx, file, text);
  if (!disk || issues.length > 0) return null;
  const back = new Map(
    [...moves, ...dMoves]
      .filter(({ from, to }) => !isStaged(from) && !isStaged(to))
      .map(({ from, to }) => [to, { from: to, to: from }]),
  );
  const users = ctx.users(file, disk);
  const { edits: found, stranded } = findRefEdits(users, file, [...back.values()]);
  const wasThere = (edit: RefEdit) =>
    record.disk !== undefined &&
    checkRefEdits(record.disk, [edit], ctx.assetsDir, file).length === 0;
  const edits = found.filter((edit) => !wasThere(edit));
  if (edits.length === 0) return undefined;
  const renamed = stranded.length > 0 ? null : applyRefEdits(users, file, disk, edits);
  if (!renamed || renamed instanceof DocumentError) return null;
  return {
    renamed,
    theirs: { edits: invertRefEdits(edits, ctx.assetsDir), nextDisk: disk, nextText: text },
  };
}

/**
 * Takes over what somebody else wrote into a file whose names were taken back, as if they had written the names that the
 * files have again. What is on disk says otherwise, so the file is one to save.
 */
function takeRenamed(
  ctx: DocumentsContext,
  record: FileRecord,
  { renamed, theirs }: TheirsRenamed,
): void {
  const changed = new Map([[record.id, openIn(ctx, record)]]);
  take(ctx, record, serializeContent(ctx.authoring, record.sessionPath, renamed));
  takeOver(ctx, changed);
  landed(ctx, { record, ...theirs });
}

/** A planned write is on disk, or what is there differs from what the session has taken over by these edits. */
function landed(ctx: DocumentsContext, { record, edits, nextDisk, nextText }: Landed): void {
  const { disk, base } = record;
  const isSettled = base === disk;
  ctx.texts.set(nextDisk, nextText);
  record.text = nextText;
  record.disk = nextDisk;
  if (isSettled) record.base = nextDisk;
  else if (base !== undefined && !isUnreadable(base)) {
    record.base = partAfterEdits(base, [], edits, ctx.assetsDir) as Content;
  }
  record.issues = [];
  record.failure = undefined;
  if (isSettled) record.gone = undefined;
  ctx.invalidateState();
  ctx.transformBack(record, edits);
}

export function validateStepOnDisk(
  ctx: DocumentsContext,
  step: PreparedStep,
): {
  readonly versions: ReadonlyMap<string, string>;
  readonly plannedWrites: readonly PlannedRenameWrite[];
} {
  const {
    kind,
    moves,
    diskMoves: dMoves,
    editorRefEdits,
    diskRefEdits,
    diskContents,
    knownVersions,
    goals,
  } = step;
  const versions = readVersions(ctx.sessionDisk, dMoves, knownVersions);
  assertSourceReferencesSurvive(ctx, disappearingNames(ctx, step));

  const owned = dMoves.flatMap(({ from }) => {
    const message =
      ctx.sessionDisk.ownerOf?.(from) ?? ctx.sessionDisk.ownerOf?.(ctx.sessionPathOf(from));
    return message === undefined ? [] : [{ file: from, path: "", message }];
  });
  if (owned.length > 0) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `cannot rename ${owned.map(({ file, message }) => `${file}: ${message}`).join("; ")}`,
      issues: owned,
    });
  }
  const taken = dMoves.filter(({ from, to }) => ctx.sessionDisk.isOther(from, to));
  if (taken.length > 0) {
    throw new CommandError({
      code: "TARGET_EXISTS",
      message: `there already is ${taken.map(({ to }) => to).join(", ")}`,
      issues: taken.map(({ to }) => ({ file: to, path: "", message: "exists already" })),
    });
  }
  for (const { from, to } of dMoves) {
    ctx.project.assertMoveFoldersWritable(from, to);
  }

  const code = kind === "commit" ? "NOT_ALLOWED" : "CONFLICT";
  const movingSessionPaths = new Set<string>([
    ...moves.map(({ from }) => from),
    ...dMoves
      .filter(({ from, to }) => !isStaged(from) && !isStaged(to))
      .map(({ from }) => ctx.sessionPathOf(from)),
  ]);
  for (const sessionFrom of movingSessionPaths) {
    const record = ctx.bySession.get(sessionFrom);
    if (!record) continue;
    if (record.issues.length > 0) {
      throw new CommandError({
        code,
        message: `${sessionFrom} is not valid on disk`,
        issues: record.issues,
      });
    }
    const conflict = conflictOf(ctx, sessionFrom);
    if (conflict) {
      const issues =
        conflict.issues.length > 0
          ? conflict.issues
          : [{ file: sessionFrom, path: "", message: "has an unanswered conflict" }];
      throw new CommandError({
        code,
        message: `${sessionFrom} has an unanswered conflict`,
        issues,
      });
    }
  }

  const beforePath = new Map(moves.map(({ from, to }) => [to, from]));
  const postOf = new Map(moves.map(({ from, to }) => [from, to]));
  const preOf = (postPath: string) => beforePath.get(postPath) ?? postPath;
  const movedFromPaths = [
    ...new Set(
      [...moves, ...dMoves]
        .filter(({ from, to }) => !isStaged(from) && !isStaged(to))
        .map(({ from }) => from),
    ),
  ];

  const referencing = new Set<string>();
  for (const postFile of editorRefEdits.keys()) referencing.add(preOf(postFile));
  for (const postFile of diskRefEdits.keys()) referencing.add(preOf(postFile));
  if (movedFromPaths.length > 0) {
    for (const record of ctx.bySession.values()) {
      if (record.issues.length === 0) continue;
      const text = record.text;
      const mentions =
        text !== null &&
        !text.startsWith(UNREAD) &&
        movedFromPaths.some(
          (from) =>
            codeUses([{ file: record.sessionPath, text }], from, {
              assetsDir: ctx.assetsDir,
              isFolder: false,
            }).length > 0,
        );
      const baseMentions =
        record.base !== undefined &&
        !isUnreadable(record.base) &&
        findRefEdits(ctx.users(record.sessionPath, record.base), record.sessionPath, moves).edits
          .length > 0;
      if (mentions || baseMentions) referencing.add(record.sessionPath);
    }
  }

  const diskTargetOf = new Map(dMoves.map(({ from, to }) => [from, to]));
  const plannedWrites: PlannedRenameWrite[] = [];
  for (const preFile of referencing) {
    const record = ctx.bySession.get(preFile);
    if (record && record.issues.length > 0) {
      throw new CommandError({
        code,
        message: `${preFile} is not valid on disk`,
        issues: record.issues,
      });
    }
    const conflict = conflictOf(ctx, preFile);
    if (conflict) {
      const issues =
        conflict.issues.length > 0
          ? conflict.issues
          : [{ file: preFile, path: "", message: "has an unanswered conflict" }];
      throw new CommandError({ code, message: `${preFile} has an unanswered conflict`, issues });
    }
    const postFile = postOf.get(preFile) ?? preFile;
    const edits = diskRefEdits.get(postFile) ?? [];
    if (edits.length === 0) continue;
    if (!record || !record.disk || record.text === null) {
      const issues = edits.map((edit) => ({
        file: preFile,
        path: jsonPointer(edit.kind === "value" ? edit.path : edit.objectPath),
        message: "file is no longer on disk",
      }));
      throw new CommandError({ code, message: `${preFile} is no longer on disk`, issues });
    }
    const mismatch = checkRefEdits(record.disk, edits, ctx.assetsDir, preFile);
    if (mismatch.length > 0) {
      throw new CommandError({
        code: "CONFLICT",
        message: `cannot ${kind}: ${preFile} changed on disk since`,
        issues: mismatch,
      });
    }
    const computed =
      kind === "commit"
        ? (diskContents.get(postFile) ?? record.disk)
        : applyRefEdits(ctx.users(preFile, record.disk), preFile, record.disk, edits);
    if (computed instanceof DocumentError) {
      throw new CommandError({
        code,
        message: `${preFile} ${computed.message}`,
        issues: computed.issues,
      });
    }
    ctx.project.assertWritable(record.diskPath, preFile);
    const nextDisk = record.theirs && dataEqual(computed, record.theirs) ? record.theirs : computed;
    const nextText = ctx.texts.get(nextDisk) ?? serializeContent(ctx.authoring, postFile, nextDisk);
    plannedWrites.push({
      record,
      postDiskPath: diskTargetOf.get(record.diskPath) ?? record.diskPath,
      edits,
      nextDisk,
      nextText,
      expectedText: record.text,
    });
  }
  if (goals) assertNamedAfter(ctx, step, goals, plannedWrites);
  return { versions, plannedWrites };
}

/**
 * Undo and redo of a rename take a name away. An unsaved file can still have that on disk, where the step has not put it:
 * then it has to be saved first. What named the file before the step, in the editor or on disk, when it was not there either,
 * may do so again.
 */
function assertNamedAfter(
  ctx: DocumentsContext,
  step: PreparedStep,
  goals: readonly Files[],
  plannedWrites: readonly PlannedRenameWrite[],
): void {
  const { moves } = step;
  const gone = disappearingNames(ctx, step);
  if (gone.length === 0) return;
  const next = new Map(plannedWrites.map(({ record, nextDisk }) => [record, nextDisk]));
  const { registry, kindOf } = ctx.session;
  const { assetsDir } = ctx;
  const after = new Map(moves.map(({ from, to }) => [from, to]));
  const issues = [...ctx.bySession.values()].flatMap((record): DocumentIssue[] => {
    const { sessionPath: file, disk } = record;
    if (!disk || record.issues.length > 0 || !ctx.isUnsaved(file)) return [];
    const users = ctx.users(after.get(file) ?? file, next.get(record) ?? disk);
    return gone.flatMap((name) => {
      const uses = assetUses(users, name, ctx.project.sameName);
      if (uses.length === 0) return [];
      const before = goals.flatMap((goal) =>
        assetUses({ ...goal, registry, kindOf, assetsDir }, name, ctx.project.sameName),
      );
      const known = new Set(before.map((use) => use.file + use.path));
      return uses
        .filter((use) => !known.has(use.file + use.path))
        .map(({ path }) => ({ file, path, message: `names ${name}` }));
    });
  });
  if (issues.length === 0) return;
  const files = [...new Set(issues.map(({ file }) => file))].join(", ");
  const names = [...new Set(issues.map(({ message }) => message.slice("names ".length)))];
  throw new CommandError({
    code: "UNSAVED_FILE",
    message: `save ${files} first: on disk it names ${names.join(", ")}`,
    issues,
  });
}

function wrapRenameWriteError(file: string, cause: unknown): CommandError {
  if (cause instanceof CommandError) return cause;
  if (cause instanceof FileChangedError) {
    return changedMeanwhile([file]);
  }
  const detail = messageOf(cause);
  return new CommandError({
    code: "MOVE_FAILED",
    message: `cannot write ${file}: ${detail}`,
    issues: [{ file, path: "", message: detail }],
  });
}
