import {
  CommandError,
  contentTargetKey,
  dataEqual,
  getData,
  invertMoves,
  invertRefEdits,
  isDataObject,
  isWithin,
  partAfterEdits,
  pathAfterEdits,
  uniqueEdits,
  type ChangeEvent,
  type ContentTarget,
  type DataRoot,
  type DataValue,
  type DocumentOp,
  type EditSession,
  type HistoryEntry,
  type KeyEdit,
  type RefEdit,
  type Source,
} from "@takten/commands";
import { jsonPointer } from "@takten/scene";

import {
  changesBetween,
  coversPlace,
  isSamePlace,
  withChanges,
  withWritten,
  type Content,
  type Path,
} from "../merge";
import type { UndoStatus } from "../protocol";
import type { ProjectAuthoring } from "../registry";
import {
  DISK,
  distinct,
  heldTo,
  isDataFile,
  isUnreadable,
  kindOf,
  UNREADABLE,
  type Back,
  type Changed,
  type Changes,
  type DiskConflict,
  type FileId,
  type FileRecord,
  type SourceUndoStack,
  type Turn,
  type UndoStackEntry,
} from "./types";

/**
 * Per-source undo/redo stack tracking, merge-base `back` deltas across undo/redo/save/rename,
 * and external-conflict travel guards.
 */
export class UndoHistory {
  /**
   * What undoing a step does to `base`, until a save has changed the same place on disk. For one that is not in effect it is
   * what brings it back.
   */
  private readonly back = new Map<number, Back>();
  private readonly undoStacks = new Map<Source, SourceUndoStack>();
  private historyRevision = 0;
  /** ContentTarget keys whose removal was explicitly confirmed despite `"unknown-code"` coverage. */
  readonly allowedIncompleteTargets = new Set<string>();

  constructor(private readonly maxUndoDepth: number) {}

  /** Authoritative undo/redo stack metadata for `source`. */
  undoStatus(source: Source, session: EditSession): UndoStatus {
    const stack = this.undoStacks.get(source);
    const canUndo = (stack?.undo.length ?? 0) > 0 && session.canUndo(source);
    const canRedo = (stack?.redo.length ?? 0) > 0 && session.canRedo(source);
    return {
      canUndo,
      canRedo,
      undoLabel: canUndo ? (stack?.undo.at(-1)?.label ?? null) : null,
      redoLabel: canRedo ? (stack?.redo.at(-1)?.label ?? null) : null,
      redoIds: canRedo ? (stack?.redo.map((entry) => entry.id) ?? []) : [],
      depth: canUndo ? (stack?.undo.length ?? 0) : 0,
      revision: this.historyRevision,
    };
  }

  /** Whether `source` retains any undoable or redoable steps on the server. */
  hasUndoHistory(source: Source, session: EditSession): boolean {
    const status = this.undoStatus(source, session);
    return status.canUndo || status.canRedo;
  }

  peekTravelEntry(kind: "undo" | "redo", source: Source): UndoStackEntry | undefined {
    const stack = this.undoStacks.get(source);
    return (kind === "undo" ? stack?.undo : stack?.redo)?.at(-1);
  }

  private ensureUndoStack(source: Source): SourceUndoStack {
    let stack = this.undoStacks.get(source);
    if (!stack) {
      stack = { undo: [], redo: [] };
      this.undoStacks.set(source, stack);
    }
    return stack;
  }

  private captureDiskGen(
    entry: HistoryEntry,
    bySession: ReadonlyMap<string, FileRecord>,
  ): ReadonlyMap<FileId, number> {
    const diskGen = new Map<FileId, number>();
    for (const op of entry.ops) {
      const record = bySession.get(op.file);
      if (record) diskGen.set(record.id, record.externalGen);
    }
    return diskGen;
  }

  recordUndoEvent(
    kind: ChangeEvent["kind"],
    source: Source,
    entry: HistoryEntry,
    bySession: ReadonlyMap<string, FileRecord>,
  ): void {
    this.historyRevision++;
    if (source === DISK) return;
    const stack = this.ensureUndoStack(source);
    if (kind === "commit") {
      stack.undo.push({
        id: entry.id,
        label: entry.label,
        time: Date.now(),
        diskGen: this.captureDiskGen(entry, bySession),
      });
      stack.redo.length = 0;
      if (stack.undo.length > this.maxUndoDepth) stack.undo.shift();
      return;
    }
    if (kind === "undo") {
      if (stack.undo.at(-1)?.id === entry.id) {
        stack.redo.push(stack.undo.pop()!);
      } else {
        const idx = stack.undo.findLastIndex((item) => item.id === entry.id);
        if (idx >= 0) {
          const [removed] = stack.undo.splice(idx, 1);
          stack.redo.push(removed!);
        } else {
          stack.redo.push({
            id: entry.id,
            label: entry.label,
            time: Date.now(),
            diskGen: this.captureDiskGen(entry, bySession),
          });
        }
      }
      return;
    }
    if (kind === "redo") {
      if (stack.redo.at(-1)?.id === entry.id) {
        stack.undo.push(stack.redo.pop()!);
      } else {
        const idx = stack.redo.findLastIndex((item) => item.id === entry.id);
        if (idx >= 0) {
          const [removed] = stack.redo.splice(idx, 1);
          stack.undo.push(removed!);
        } else {
          stack.undo.push({
            id: entry.id,
            label: entry.label,
            time: Date.now(),
            diskGen: this.captureDiskGen(entry, bySession),
          });
        }
      }
      if (stack.undo.length > this.maxUndoDepth) stack.undo.shift();
    }
  }

  discardTopUndo(source: Source, session: EditSession): void {
    const stack = this.undoStacks.get(source);
    if (!stack || stack.undo.length === 0) return;
    session.discardUndo(source);
    stack.undo.pop();
    this.historyRevision++;
  }

  dropSource(source: Source, session: EditSession): void {
    session.dropSource(source);
    if (this.undoStacks.delete(source)) this.historyRevision++;
  }

  syncAllowedIncompleteTargets(
    kind: ChangeEvent["kind"],
    entry: HistoryEntry,
    authoring: ProjectAuthoring,
  ): void {
    const dataTargetsFor = (
      file: string,
      key: string,
      value: DataValue,
    ): readonly ContentTarget[] => {
      const def = kindOf(authoring, file);
      if (!def?.definedTargets) return [];
      const slice: Record<string, DataValue> = {};
      if (key === "__proto__") {
        Object.defineProperty(slice, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        slice[key] = value;
      }
      return def.definedTargets(slice as DataRoot, file);
    };
    const allowedTargetsSet = entry.allowedIncompleteTargets?.length
      ? new Set(entry.allowedIncompleteTargets)
      : null;
    for (const op of entry.ops) {
      if (!isDataFile(authoring, op.file)) continue;
      if (op.path.length === 0) {
        const restored = kind === "undo" ? op.before : op.after;
        if (isDataObject(restored as DataValue | undefined)) {
          const def = kindOf(authoring, op.file);
          for (const target of def?.definedTargets?.(restored as DataRoot, op.file) ?? []) {
            this.allowedIncompleteTargets.delete(contentTargetKey(target));
          }
        }
        continue;
      }
      if (op.path.length !== 1) continue;
      const key = op.path[0]!;
      if (kind === "undo") {
        if (op.before !== undefined) {
          for (const target of dataTargetsFor(op.file, key, op.before as DataValue)) {
            this.allowedIncompleteTargets.delete(contentTargetKey(target));
          }
        }
      } else if (op.after !== undefined) {
        for (const target of dataTargetsFor(op.file, key, op.after as DataValue)) {
          this.allowedIncompleteTargets.delete(contentTargetKey(target));
        }
      } else if (op.before !== undefined && allowedTargetsSet !== null) {
        for (const target of dataTargetsFor(op.file, key, op.before as DataValue)) {
          const targetKey = contentTargetKey(target);
          if (allowedTargetsSet.has(targetKey)) {
            this.allowedIncompleteTargets.add(targetKey);
          }
        }
      }
    }
  }

  private authoredOps(entry: HistoryEntry, file: string): readonly DocumentOp[] {
    return entry.authored.filter((op) => op.file === file);
  }

  /**
   * `base` has moved. For each place, undoing the last step that wrote to it takes that back, and so does bringing back one
   * that wrote to it and is undone: the editor has then what nobody has agreed to. See `back`. `known` does already.
   */
  remember(
    session: EditSession,
    authoring: ProjectAuthoring,
    assetsDir: string,
    record: FileRecord,
    before: Content | undefined,
    known?: number,
  ): void {
    const file = record.sessionPath;
    const isData = isDataFile(authoring, file);
    const { base } = record;
    const canSplit =
      isData &&
      base !== undefined &&
      before !== undefined &&
      !isUnreadable(base) &&
      !isUnreadable(before);
    for (const { path, after } of changesBetween(file, isData, base, before)) {
      // The decision about a text that says nothing does not hold if it is there again.
      const isGone = Boolean(after && isUnreadable(after as Content));
      if (!canSplit || isGone || path.length === 0) {
        const { inEffect, undone } = this.writersOf(session, authoring, assetsDir, record, path);
        for (const step of [...inEffect, ...undone]) {
          if (step !== known) {
            this.keep(step, record.id, [{ path, after: isGone ? [UNREADABLE] : after }]);
          }
        }
        continue;
      }
      for (const hit of this.backTargetsOf(session, authoring, assetsDir, record, path)) {
        if (hit.step === known) continue;
        if (hit.subPath === null) {
          this.keep(hit.step, record.id, [{ path: hit.place, after }]);
        } else {
          const holder = hit.subPath.slice(0, -1);
          const [was, is] = [heldTo(before, holder), heldTo(base, holder)];
          const own = { path: hit.subPath, after: getData(before, hit.subPath) };
          // Nothing on the way to what the step wrote has moved.
          if (was === is && dataEqual(own.after, getData(base, hit.subPath))) continue;
          // What held it is in one of them only: the step has its part in all of the place.
          const canHold = was === holder.length && withChanges(true, base, [own]) !== base;
          this.keep(hit.step, record.id, [canHold ? own : { path: hit.place, after }]);
        }
      }
    }
  }

  /**
   * Finds steps in effect that authored `place` (or sub-places strictly inside `place` when an earlier step changed a whole
   * container such as a list), mapping coordinates across map-key renames and file moves. Also those that are undone, which
   * hide nothing of what the steps before them wrote.
   */
  private backTargetsOf(
    session: EditSession,
    authoring: ProjectAuthoring,
    assetsDir: string,
    record: FileRecord,
    place: Path,
  ): readonly { readonly step: number; readonly place: Path; readonly subPath: Path | null }[] {
    const hits: { readonly step: number; readonly place: Path; readonly subPath: Path | null }[] =
      [];
    let name = record.sessionPath;
    let tracked: readonly {
      readonly current: Path;
      readonly atStep: Path;
      readonly coveredSubs: readonly Path[];
    }[] = [{ current: place, atStep: place, coveredSubs: [] }];
    const isData = isDataFile(authoring, name);
    const history = session.history.toReversed();
    const hasCoveringAncestor = (
      fromIndex: number,
      targetAtStep: Path,
      fileAtStep: string,
    ): boolean => {
      let curName = fileAtStep;
      let curPaths: readonly Path[] = [targetAtStep];
      for (let i = fromIndex; i < history.length; i++) {
        const older = history[i]!;
        if (!older.applied) continue;
        const olderOps = this.authoredOps(older, curName);
        if (
          older.source !== DISK &&
          curPaths.some((p) => olderOps.some((op) => coversPlace(isData, op.path, p)))
        ) {
          return true;
        }
        const ed = older.editorRefEdits?.get(curName) ?? [];
        const dk = older.diskRefEdits?.get(curName) ?? [];
        const keyEdits = isData
          ? uniqueEdits([...ed, ...dk]).filter((e): e is KeyEdit => e.kind === "key")
          : [];
        if (keyEdits.length > 0) {
          const inv = invertRefEdits(keyEdits, assetsDir);
          curPaths = distinct(curPaths.flatMap((p) => [p, pathAfterEdits(p, inv, assetsDir)]));
        }
        if (older.moves.length > 0) {
          curName = invertMoves(older.moves).find(({ from }) => from === curName)?.to ?? curName;
        }
      }
      return false;
    };
    for (let idx = 0; idx < history.length; idx++) {
      const entry = history[idx]!;
      const ops = this.authoredOps(entry, name);
      const nextTracked: {
        readonly current: Path;
        readonly atStep: Path;
        readonly coveredSubs: readonly Path[];
      }[] = [];
      for (const item of tracked) {
        const isAll =
          ops.some((op) => coversPlace(isData, op.path, item.atStep)) ||
          (ops.some((op) => isSamePlace(isData, op.path, item.atStep)) &&
            !hasCoveringAncestor(idx + 1, item.atStep, name));
        if (isAll) {
          if (entry.source !== DISK) {
            hits.push({ step: entry.id, place: item.current, subPath: null });
          }
          if (!entry.applied) nextTracked.push(item);
          continue;
        }
        const newlyCovered: Path[] = [];
        if (entry.source !== DISK) {
          for (const op of ops) {
            if (!isSamePlace(isData, op.path, item.atStep)) continue;
            if (!isWithin(item.atStep, op.path)) continue;
            if (item.coveredSubs.some((sub) => coversPlace(isData, sub, op.path))) continue;
            const subPath = [...item.current, ...op.path.slice(item.atStep.length)];
            hits.push({ step: entry.id, place: item.current, subPath });
            if (entry.applied) newlyCovered.push(op.path);
          }
        }
        nextTracked.push({
          ...item,
          coveredSubs:
            newlyCovered.length > 0 ? [...item.coveredSubs, ...newlyCovered] : item.coveredSubs,
        });
      }
      if (nextTracked.length === 0) break;
      tracked = nextTracked;
      // Its names are not in effect either.
      if (!entry.applied) continue;
      const ed = entry.editorRefEdits?.get(name) ?? [];
      const dk = entry.diskRefEdits?.get(name) ?? [];
      const keyEdits = isData
        ? uniqueEdits([...ed, ...dk]).filter((e): e is KeyEdit => e.kind === "key")
        : [];
      if (keyEdits.length > 0) {
        const inv = invertRefEdits(keyEdits, assetsDir);
        const expanded: typeof nextTracked = [];
        const seen = new Set<string>();
        for (const item of tracked) {
          const mappedSubs = item.coveredSubs.map((sub) => pathAfterEdits(sub, inv, assetsDir));
          for (const [atStep, coveredSubs] of [
            [item.atStep, item.coveredSubs],
            [pathAfterEdits(item.atStep, inv, assetsDir), mappedSubs],
          ] as const) {
            const key = `${JSON.stringify(item.current)}\n${JSON.stringify(atStep)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            expanded.push({ current: item.current, atStep, coveredSubs });
          }
        }
        tracked = expanded;
      }
      if (entry.moves.length > 0) {
        name = invertMoves(entry.moves).find(({ from }) => from === name)?.to ?? name;
      }
    }
    return hits;
  }

  /** The last step in effect that wrote to the place; null if there is none to undo. */
  writerOf(
    session: EditSession,
    authoring: ProjectAuthoring,
    assetsDir: string,
    record: FileRecord,
    place: Path,
    excludeStep?: number,
  ): number | null {
    return (
      this.writersOf(session, authoring, assetsDir, record, place, excludeStep).inEffect[0] ?? null
    );
  }

  /**
   * The last steps in effect that wrote to the place, and those that wrote to it after them and are undone. What came from the
   * disk is not undone to have it again. Steps have the names that files had then, and a key can also be one that named no
   * file before another one was called so: each has its own step.
   */
  private writersOf(
    session: EditSession,
    authoring: ProjectAuthoring,
    assetsDir: string,
    record: FileRecord,
    place: Path,
    excludeStep?: number,
  ): { readonly inEffect: readonly number[]; readonly undone: readonly number[] } {
    const [inEffect, undone]: [number[], number[]] = [[], []];
    let name = record.sessionPath;
    let places: readonly Path[] = [place];
    const isData = isDataFile(authoring, name);
    for (const entry of session.history.toReversed()) {
      if (entry.id !== excludeStep) {
        const ops = this.authoredOps(entry, name);
        const left = places.filter((path) => !ops.some((op) => isSamePlace(isData, op.path, path)));
        if (left.length < places.length && entry.source !== DISK) {
          (entry.applied ? inEffect : undone).push(entry.id);
        }
        if (entry.applied && left.length === 0) break;
        if (entry.applied) places = left;
      }
      // Its names are not in effect either.
      if (!entry.applied) continue;
      const ed = entry.editorRefEdits?.get(name) ?? [];
      const dk = entry.diskRefEdits?.get(name) ?? [];
      const keyEdits = isData
        ? uniqueEdits([...ed, ...dk]).filter((e): e is KeyEdit => e.kind === "key")
        : [];
      if (keyEdits.length > 0) {
        const inv = invertRefEdits(keyEdits, assetsDir);
        places = distinct(places.flatMap((path) => [path, pathAfterEdits(path, inv, assetsDir)]));
      }
      if (entry.moves.length > 0) {
        name = invertMoves(entry.moves).find(({ from }) => from === name)?.to ?? name;
      }
    }
    return { inEffect, undone };
  }

  coversChange(
    authoring: ProjectAuthoring,
    entry: HistoryEntry,
    file: string,
    place: Path,
  ): boolean {
    const ops = this.authoredOps(entry, file);
    if (place.length === 0) return ops.length > 0;
    const isData = isDataFile(authoring, file);
    if (!isData) return ops.some((op) => isSamePlace(false, op.path, place));
    return ops.some((op) => coversPlace(true, op.path, place));
  }

  /** The last move is the first to be taken back. */
  keep(step: number, id: FileId, changes: Changes): void {
    if (changes.length === 0) return;
    const back = new Map(this.back.get(step));
    this.back.set(step, back.set(id, [...changes, ...(back.get(id) ?? [])]));
  }

  deleteBack(step: number): void {
    this.back.delete(step);
  }

  /**
   * The steps that begin or end to be in effect with this one, in that order: one that took another one back ends that first,
   * and brings it back when it is undone itself. Each has its own part of `back`.
   */
  turning(session: EditSession, entry: HistoryEntry, applied: boolean): readonly Turn[] {
    const turn = { entry, applied, back: this.back.get(entry.id) };
    const other = session.history.find(({ id }) => id === entry.reverts);
    if (!other) return [turn];
    return applied
      ? [...this.turning(session, other, false), turn]
      : [turn, ...this.turning(session, other, true)];
  }

  /** What was there before these changes is not on disk any more, so no undo can ask about it. */
  forget(authoring: ProjectAuthoring, record: FileRecord, changes: readonly DocumentOp[]): void {
    if (changes.length === 0) return;
    const isData = isDataFile(authoring, record.sessionPath);
    const { disk } = record;
    for (const [step, back] of this.back) {
      const ops = back.get(record.id);
      if (!ops) continue;
      /** It was not there, or not valid: nothing of it can be left when all of ours is there now. */
      const isNothing = ({ path, after }: Changes[number]) =>
        path.length === 0 && (!after || isUnreadable(after as Content));
      const left = ops
        .filter(({ path }) => !changes.some((change) => isWithin(change.path, path)))
        .filter((op) => op.isChoice || !isNothing(op))
        .map((op) => {
          const { path, after } = op;
          // The decision about that does not hold if it is so again.
          if (isNothing(op)) return { ...op, after: [UNREADABLE] };
          const inside = changes.filter((change) => isWithin(path, change.path));
          if (inside.length === 0) return op;
          const held = withWritten(
            isData,
            withChanges(isData, disk, [{ path, after }]),
            disk,
            inside,
          );
          return { ...op, after: getData(held as DataRoot, path) };
        });
      this.back.set(step, new Map(back).set(record.id, left));
    }
  }

  /** Maps `back` along reference edits on disk. */
  transformBack(assetsDir: string, record: FileRecord, edits: readonly RefEdit[]): void {
    for (const [step, back] of this.back) {
      const changes = back.get(record.id);
      if (!changes) continue;
      const renamed = changes.map((change) => {
        const path = pathAfterEdits(change.path, edits, assetsDir);
        const after = partAfterEdits(change.after, change.path, edits, assetsDir);
        if (dataEqual(path, change.path) && dataEqual(after, change.after)) return change;
        return { ...change, path, after };
      });
      this.back.set(step, new Map(back).set(record.id, renamed));
    }
  }

  /** Applies `turns` to `record.base`, updating `back` entries for undo/redo tracking. */
  applyTurn(
    deps: {
      readonly session: EditSession;
      readonly authoring: ProjectAuthoring;
      readonly assetsDir: string;
      readonly isOnDisk: (record: FileRecord) => boolean;
      readonly content: (file: string) => Content | undefined;
      readonly settleRecord: (
        record: FileRecord,
        editor: Content | undefined,
      ) => Content | undefined;
      readonly invalidateState: () => void;
    },
    record: FileRecord,
    turns: readonly Turn[],
  ): void {
    const file = record.sessionPath;
    // There is nothing left to write.
    if (deps.isOnDisk(record)) record.failure = undefined;
    const isData = isDataFile(deps.authoring, file);
    const keep = ({ entry, applied }: Turn, changes: Changes) => {
      const marked = changes.map((change) =>
        applied || this.coversChange(deps.authoring, entry, file, change.path)
          ? change
          : {
              ...change,
              writer: this.writerOf(
                deps.session,
                deps.authoring,
                deps.assetsDir,
                record,
                change.path,
                entry.id,
              ),
            },
      );
      this.keep(entry.id, record.id, marked);
    };
    const last = turns.at(-1) as Turn;
    let turned = record.base;
    let before = turned;
    for (const turn of turns) {
      const changes = (turn.back?.get(record.id) ?? []).filter(
        ({ path, writer }) =>
          !turn.applied ||
          writer === undefined ||
          writer ===
            this.writerOf(
              deps.session,
              deps.authoring,
              deps.assetsDir,
              record,
              path,
              turn.entry.id,
            ),
      );
      before = turned;
      turned = withChanges(isData, before, changes);
      if (turn !== last) keep(turn, changesBetween(file, isData, turned, before));
    }
    record.base = turned;
    const editor = deps.content(file);
    const base = deps.settleRecord(record, editor);
    record.base = base;
    deps.invalidateState();
    const isChoice = dataEqual(editor, record.disk);
    const changes = changesBetween(file, isData, base, before);
    keep(last, isChoice ? changes.map((change) => ({ ...change, isChoice })) : changes);
    this.remember(deps.session, deps.authoring, deps.assetsDir, record, turned, last.entry.id);
  }

  private currentPathForEntry(session: EditSession, entry: HistoryEntry): Map<string, string> {
    const map = new Map<string, string>();
    for (const op of entry.ops) map.set(op.file, op.file);
    for (const later of session.history) {
      if (!later.applied || later.id <= entry.id || later.moves.length === 0) continue;
      const after = new Map(later.moves.map(({ from, to }) => [from, to]));
      for (const [orig, curr] of map) {
        const moved = after.get(curr);
        if (moved !== undefined) map.set(orig, moved);
      }
    }
    return map;
  }

  /**
   * Refreshes affected files from disk before non-rename undo/redo and checks every affected record
   * (including conflicts already observed by the file watcher or prior failed attempts, plus invalid JSON)
   * so external disk edits or deletions fail explicitly with `CONFLICT`.
   */
  guardExternalConflictsBeforeTravel(
    deps: {
      readonly session: EditSession;
      readonly authoring: ProjectAuthoring;
      readonly bySession: ReadonlyMap<string, FileRecord>;
      readonly read: (paths: readonly string[]) => Changed;
      readonly takeOver: (changed: Changed) => void;
      readonly notifyListeners: () => void;
      readonly getConflicts: () => readonly DiskConflict[];
    },
    kind: "undo" | "redo",
    stackEntry: UndoStackEntry,
  ): void {
    const entry = deps.session.history.find((item) => item.id === stackEntry.id);
    if (!entry) return;
    const pathMap = this.currentPathForEntry(deps.session, entry);
    const affected = [...new Set(pathMap.values())];
    if (affected.length === 0) return;
    const changed = deps.read(affected);
    if (changed.size > 0) {
      deps.takeOver(changed);
      deps.notifyListeners();
    }
    const conflicts = deps.getConflicts();
    if (conflicts.length === 0) return;
    const byFile = new Map(conflicts.map((conflict) => [conflict.file, conflict]));
    for (const op of entry.ops) {
      const currentFile = pathMap.get(op.file) ?? op.file;
      const record = deps.bySession.get(currentFile);
      if (!record) continue;
      const conflict = byFile.get(currentFile);
      if (!conflict) continue;
      const seenExternalGen = Math.max(
        stackEntry.diskGen.get(record.id) ?? 0,
        record.resolvedExternalGen,
      );
      if (record.externalGen <= seenExternalGen) continue;
      const isData = isDataFile(deps.authoring, currentFile);
      const overlaps =
        conflict.reason === "deleted" ||
        conflict.reason === "invalid" ||
        (conflict.reason === "changed" &&
          (conflict.places.length === 0 ||
            conflict.places.some(
              (place) =>
                isSamePlace(isData, place.path, op.path) ||
                isWithin(place.path, op.path) ||
                isWithin(op.path, place.path),
            )));
      if (!overlaps) continue;
      const detail =
        conflict.reason === "deleted"
          ? `${currentFile} was deleted externally on disk`
          : conflict.reason === "invalid"
            ? `${currentFile} is invalid on disk`
            : `${currentFile} was modified externally on disk`;
      throw new CommandError({
        code: "CONFLICT",
        message: `cannot ${kind} "${entry.label}": ${detail}`,
        issues: [{ file: currentFile, path: jsonPointer(op.path), message: detail }],
      });
    }
  }
}
