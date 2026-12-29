import { dirname } from "node:path";
import {
  CommandError,
  dataEqual,
  editingRegistry,
  invertMoves,
  type DataRoot,
  type Source,
} from "@takten/commands";
import {
  DocumentError,
  normalizeDocument,
  resolveDocument,
  type Diagnostic,
  type DocumentIssue,
  type DocumentSet,
  type SourceDocument,
} from "@takten/scene";
import type { FileIdentity } from "@takten/tools-host";

import type { DocumentRead, ProjectFiles } from "../files";
import { merge, openPlaces, settled, valueAt, withValues, type Content, type Path } from "../merge";
import type { ProjectAuthoring } from "../registry";
import {
  areSeparate,
  diffFolderPrefix,
  DISK,
  inAnyOrder,
  isAuthoringDocument,
  isDataFile,
  isUnreadable,
  kindOf,
  mergeModeOf,
  nameOf,
  OutdatedError,
  parseText,
  readText,
  readTextWithIdentity,
  safeSpelling,
  samePlace,
  serializeContent,
  suffixesOf,
  UNREAD,
  unreadable,
  type Changed,
  type ConflictPlace,
  type DiskConflict,
  type DocumentsContext,
  type FileId,
  type FileRecord,
  type Question,
  type Side,
} from "./types";

export interface InitialDiskScan {
  readonly reads: Map<string, DocumentRead>;
  readonly documents: Map<string, SourceDocument>;
  readonly data: Map<string, DataRoot>;
  readonly broken: Map<string, readonly DocumentIssue[]>;
  readonly closed: readonly string[];
}

/** Scans and parses all authoring documents on disk for `ProjectDocuments.open`. */
export function scanInitialDocuments(
  files: ProjectFiles,
  authoring: ProjectAuthoring,
): InitialDiskScan {
  const { registry } = authoring;
  const reads = new Map<string, DocumentRead>();
  const documents = new Map<string, SourceDocument>();
  const data = new Map<string, DataRoot>();
  const broken = new Map<string, readonly DocumentIssue[]>();
  const attempt = (file: string, action: () => void) => {
    try {
      action();
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      broken.set(file, error.issues);
    }
  };
  const { files: listed, closed } = files.scan(suffixesOf(authoring));
  for (const file of listed) {
    if (!isAuthoringDocument(authoring, file)) continue;
    const read = readTextWithIdentity(files, file);
    const { text } = read;
    if (text === null) continue;
    reads.set(file, read);
    attempt(file, () => {
      const content = parseText(authoring, file, text);
      if (kindOf(authoring, file)) data.set(file, content as DataRoot);
      else documents.set(file, content as SourceDocument);
    });
  }
  // Throws for prefabs that contain each other; the session could not resolve anything that uses them.
  for (const file of documents.keys()) {
    attempt(file, () => resolveDocument(documents, registry, file));
  }
  for (const file of broken.keys()) documents.delete(file);
  return { reads, documents, data, broken, closed };
}

export function conflictOf(ctx: DocumentsContext, file: string): DiskConflict | null {
  const record = ctx.bySession.get(file);
  if (!record) return null;
  const editor = ctx.content(file);
  const q = question(ctx, record, editor);
  if (!q) return null;
  let steps = 0;
  let name = file;
  for (const entry of ctx.session.history.toReversed()) {
    if (entry.id <= record.step) break;
    if (!entry.applied) continue;
    if (entry.source !== DISK && entry.ops.some((op) => op.file === name)) steps++;
    if (entry.moves.length > 0) {
      name = invertMoves(entry.moves).find(({ from }) => from === name)?.to ?? name;
    }
  }
  const answers: Side[] = [];
  // Of something that cannot be read nobody knows what would be lost, and what was never valid is not known here.
  const isKnown = editor ?? record.base ?? q.reason === "changed";
  if (isKnown && !record.text?.startsWith(UNREAD)) answers.push("editor");
  if (q.reason !== "invalid") answers.push("disk");
  const sides = [record.text, editor ? serializeContent(ctx.authoring, file, editor) : null];
  const version = Bun.hash(JSON.stringify(sides)).toString(36);
  return { file, ...q, version, answers, steps };
}

/** Content conflict between `base`, `editor`, and `disk`. */
export function question(
  ctx: DocumentsContext,
  record: FileRecord,
  editor: Content | undefined,
  around: DocumentSet = ctx.session.documents,
): Question | null {
  const file = record.sessionPath;
  const { disk, base, issues } = record;
  if (dataEqual(base, disk)) return null;
  if (dataEqual(editor, disk)) return null;
  if (!disk) return { reason: "deleted", issues, places: [] };
  const errors = issues.length > 0 ? issues : errorsOf(ctx, record, disk, editor, around);
  const mode = mergeModeOf(ctx.authoring, file);
  const sides = editor && base && !isUnreadable(base) ? { base, editor, disk } : null;
  const open = sides && issues.length === 0 ? openPlaces(file, mode, sides) : [];
  if (errors.length > 0) {
    // Only here it may be right by now, e.g. the new name of a prefab. All else that has changed there is here too.
    const isOver = sides && issues.length === 0 && open.length === 0;
    if (isOver && dataEqual(merge(file, mode, sides, []), editor)) return null;
    return { reason: "invalid", issues: errors, places: [] };
  }
  if (!editor || !sides) return { reason: "changed", issues, places: [] };
  if (open.length === 0) return null;
  const canChoose =
    areSeparate(open) &&
    isSound(ctx, file, withValues(mode, editor, disk, open), [editor, disk], around);
  const places = canChoose ? open : [];
  return {
    reason: "changed",
    issues,
    places: places.map((path) => ({
      path,
      editor: valueAt(mode, editor, path),
      disk: valueAt(mode, disk, path),
    })),
  };
}

/** Where `base` goes: to the disk, except for what is open. */
export function settle(
  ctx: DocumentsContext,
  record: FileRecord,
  q: Question | null,
): Content | undefined {
  const { base, disk } = record;
  if (!q) return disk;
  if (!base || !disk || q.places.length === 0) return base;
  const open = q.places.map(({ path }) => path);
  return settled(mergeModeOf(ctx.authoring, record.sessionPath), base, disk, open);
}

export function diskTexts(ctx: DocumentsContext): Map<string, string | null> {
  const texts = new Map<string, string | null>();
  for (const { diskPath, text } of ctx.bySession.values()) texts.set(diskPath, text);
  return texts;
}

export function everyFile(ctx: DocumentsContext): string[] {
  const { files, closed } = ctx.project.scan(suffixesOf(ctx.authoring));
  ctx.setClosed(closed);
  ctx.invalidateState();
  return [
    ...new Set([
      ...files.filter((file) => isAuthoringDocument(ctx.authoring, file)),
      ...[...ctx.bySession.values()].flatMap((r) => [r.sessionPath, r.diskPath]),
    ]),
  ];
}

/** Also one that is gone, if something in it is known. */
export function isFolder(ctx: DocumentsContext, path: string): boolean {
  if (path === "") return true;
  const { sameName } = ctx.project;
  const folder = sameName(`${path}/`);
  const isInside = (file: string) => sameName(file).startsWith(folder);
  const known = [
    ...[...ctx.bySession.values()].flatMap((r) => [r.sessionPath, r.diskPath]),
    ...ctx.getClosed(),
  ];
  return known.some(isInside) || ctx.project.isFolder(path);
}

export function drainWaitingSync(ctx: DocumentsContext): void {
  const waiting = ctx.getWaiting();
  const pending = [...waiting];
  if (pending.length === 0) return;
  const files = pending.filter((path) => isAuthoringDocument(ctx.authoring, path));
  const folders = pending.some((path) => isFolder(ctx, path));
  if (files.length === 0 && !folders) {
    waiting.clear();
    return;
  }
  const all = folders ? everyFile(ctx) : files;
  takeOver(ctx, readDisk(ctx, all));
  for (const listener of ctx.listeners) listener();
}

/**
 * Looks at the disk again. Updates observed `diskPath` spelling (including sibling/nested records when a folder
 * changed case outside) and reads changed texts into the same file identities.
 */
export function readDisk(
  ctx: DocumentsContext,
  paths: readonly string[],
  mode: "full" | "inspect" = "full",
): Changed {
  const changed = new Map<FileId, readonly Path[]>();
  const targets = new Map<FileId, FileRecord>();
  const renamedFolders = new Set<string>();
  const { sameName } = ctx.project;
  const waiting = ctx.getWaiting();
  const noteSpelling = (record: FileRecord, before: string, after: string) => {
    if (before === after) return;
    record.diskPath = after;
    const prefix = diffFolderPrefix(before, after);
    if (prefix !== null) renamedFolders.add(sameName(`${prefix}/`));
    const parent = dirname(after);
    if (parent !== "." && sameName(dirname(before)) === sameName(parent)) {
      if (dirname(before) !== parent) renamedFolders.add(sameName(`${parent}/`));
    }
  };
  for (const path of paths) {
    const record = ctx.resolveRecord(path);
    if (record) targets.set(record.id, record);
  }
  for (const record of targets.values()) {
    const before = record.diskPath;
    const spelled = safeSpelling(ctx.project, before);
    if (spelled !== before) noteSpelling(record, before, spelled);
    waiting.delete(record.sessionPath);
    waiting.delete(record.diskPath);
    let text: string | null;
    if (mode === "inspect") {
      const read = readTextWithIdentity(ctx.project, record.diskPath, record.diskRead);
      record.diskRead = read;
      record.identity = read.identity;
      text = read.text;
    } else {
      text = readText(ctx.project, record.diskPath);
      record.identity = ctx.project.identityOf(record.diskPath);
    }
    if (text === record.text) continue;
    changed.set(record.id, openIn(ctx, record));
    record.failure = undefined;
    record.externalGen++;
    take(ctx, record, text, record.identity);
  }
  // Propagate observed folder case changes to every tracked record inside those folders (including nested ones).
  if (renamedFolders.size > 0) {
    for (const record of ctx.bySession.values()) {
      if (targets.has(record.id)) continue;
      const folded = sameName(record.diskPath);
      if (![...renamedFolders].some((prefix) => folded.startsWith(prefix))) continue;
      const spelled = safeSpelling(ctx.project, record.diskPath);
      if (spelled !== record.diskPath) record.diskPath = spelled;
    }
  }
  return changed;
}

/** Also if the question is about the whole file. Nothing of one that was deleted or not valid can be told apart. */
export function openIn(ctx: DocumentsContext, record: FileRecord): readonly Path[] {
  const { base, disk } = record;
  const editor = ctx.content(record.sessionPath);
  if (question(ctx, record, editor)?.reason !== "changed" || !base || !editor || !disk) {
    return [];
  }
  return isUnreadable(base)
    ? []
    : openPlaces(record.sessionPath, mergeModeOf(ctx.authoring, record.sessionPath), {
        base,
        editor,
        disk,
      });
}

/** Incorporates a newly read disk text into `record`. */
export function take(
  ctx: DocumentsContext,
  record: FileRecord,
  text: string | null,
  identity: FileIdentity | null = text === null ? null : ctx.project.identityOf(record.diskPath),
): void {
  const file = record.sessionPath;
  const { disk, theirs, issues } = parseDiskText(ctx, file, text);
  ctx.invalidateState();
  const gone =
    disk !== undefined && issues.length === 0 ? newlyMovedNames(ctx, record, disk) : undefined;
  record.text = text;
  record.identity = identity;
  record.disk = disk;
  record.theirs = theirs;
  record.issues = issues;
  record.gone = gone;
}

function newlyMovedNames(
  ctx: DocumentsContext,
  record: FileRecord,
  nextDisk: Content,
): ReadonlySet<string> {
  const file = record.sessionPath;
  const named = (content: Content | undefined) =>
    content ? ctx.session.namesOfMoved(file, content).map(({ name }) => name) : [];
  const known = new Set(record.issues.length > 0 ? [] : named(record.disk));
  const gone = named(nextDisk).filter((name) => !known.has(name) || record.gone?.has(name));
  return new Set(gone);
}

export function parseDiskText(
  ctx: DocumentsContext,
  file: string,
  text: string | null,
): {
  disk: Content | undefined;
  theirs: Content | undefined;
  issues: readonly DocumentIssue[];
} {
  if (text === null) return { disk: undefined, theirs: undefined, issues: [] };
  let [disk, issues]: [Content, readonly DocumentIssue[]] = [unreadable(text), []];
  try {
    disk = parseText(ctx.authoring, file, text);
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
    issues = error.issues;
  }
  ctx.texts.set(disk, text);
  return { disk, theirs: disk, issues };
}

/** Takes over what only the disk has changed. Never rewrites references on behalf of outside renames. */
export function takeOver(ctx: DocumentsContext, changed: Changed): void {
  if (changed.size === 0) return;
  const invalidIds = ctx
    .getState()
    .conflicts.filter(({ reason }) => reason === "invalid")
    .map(({ file }) => ctx.bySession.get(file)?.id)
    .filter((id): id is FileId => id !== undefined);
  const ids = [...new Set([...changed.keys(), ...invalidIds])];
  for (const id of ids) {
    const record = ctx.byId.get(id);
    if (record && record.issues.length > 0) take(ctx, record, record.text);
  }
  const { merged, around } = together(ctx, ids, changed);
  const before = new Map(ids.map((id) => [id, ctx.byId.get(id)?.base]));
  const writes = ids.flatMap((id) => {
    const record = ctx.byId.get(id);
    if (!record) return [];
    const file = record.sessionPath;
    const editor = ctx.content(file);
    const next = merged.has(id) ? merged.get(id) : editor;
    const q = question(ctx, record, next, around);
    // Either all that nobody disagrees about, or nothing.
    if (q && q.places.length === 0) return [];
    record.base = settle(ctx, record, q);
    ctx.invalidateState();
    return dataEqual(next, editor) ? [] : [ctx.writing(file, next)];
  });
  if (writes.length > 0) {
    const transaction = ctx.session.begin(DISK, "document.write");
    try {
      const refused = inAnyOrder(writes, (input) => transaction.run("document.write", input));
      for (const { file } of refused.keys()) {
        const record = ctx.bySession.get(file);
        if (record) record.base = before.get(record.id);
      }
      transaction.commit();
    } catch (error) {
      if (transaction.open) transaction.bail();
      throw error;
    }
  }
  for (const id of ids) {
    const record = ctx.byId.get(id);
    if (!record) continue;
    ctx.remember(record, before.get(id));
    if (!ctx.isUnsaved(record.sessionPath)) record.pending.clear();
    const editor = ctx.content(record.sessionPath);
    if (!ctx.isOnDisk(record)) continue;
    if (editor && record.text !== null) ctx.texts.set(editor, record.text);
    record.step = ctx.session.history.at(-1)?.id ?? -1;
  }
}

/**
 * What the editor gets of these files, and the scenes and prefabs with it. A file is left out if it does not fit to the
 * others then, and those are looked at again without it.
 */
function together(ctx: DocumentsContext, ids: readonly FileId[], changed: Changed) {
  const merged = new Map<FileId, Content | undefined>();
  for (const id of ids) {
    const record = ctx.byId.get(id);
    if (!record) continue;
    const { base, disk, issues, sessionPath: file } = record;
    const editor = ctx.content(file);
    const asked = changed.get(id) ?? [];
    if (issues.length > 0) continue;
    if (asked.length === 0 && dataEqual(editor, base)) merged.set(id, disk);
    else if (base && editor && disk && !isUnreadable(base)) {
      merged.set(id, merge(file, mergeModeOf(ctx.authoring, file), { base, editor, disk }, asked));
    }
  }
  for (;;) {
    const around = documentsWith(ctx, merged);
    const wrong = [...merged].filter(([id, next]) => {
      const record = ctx.byId.get(id);
      if (!record || !next) return false;
      const sides = [ctx.content(record.sessionPath), record.disk].filter((side) => !!side);
      return !isSound(ctx, record.sessionPath, next, sides, around);
    });
    if (wrong.length === 0) return { merged, around };
    for (const [id] of wrong) merged.delete(id);
  }
}

/** Without those that contain themselves. */
function documentsWith(
  ctx: DocumentsContext,
  merged: ReadonlyMap<FileId, Content | undefined>,
): DocumentSet {
  let all: DocumentSet = ctx.session.documents;
  for (const [id, content] of merged) {
    const record = ctx.byId.get(id);
    if (!record || isDataFile(ctx.authoring, record.sessionPath)) continue;
    const file = record.sessionPath;
    const next = new Map(all);
    if (content) next.set(file, content as SourceDocument);
    else next.delete(file);
    try {
      if (content) resolveDocument(next, ctx.authoring.registry, file);
      all = next;
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
    }
  }
  return all;
}

/** Why the version on disk cannot be taken, apart from what is wrong in the session too. */
function errorsOf(
  ctx: DocumentsContext,
  record: FileRecord,
  disk: Content,
  editor: Content | undefined,
  around: DocumentSet,
): readonly DocumentIssue[] {
  const file = record.sessionPath;
  const stale = new Set(editor && ctx.session.namesOfMoved(file, editor).map(({ name }) => name));
  const { gone } = record;
  const moved = gone?.size
    ? ctx.session
        .namesOfMoved(file, disk)
        .filter(({ name }) => gone.has(name) && !stale.has(name))
        .map(({ issue }) => issue)
    : [];
  if (isDataFile(ctx.authoring, file)) return moved;
  const known = new Set(editor && problems(ctx, file, editor, around).map(nameOf));
  try {
    const errors = problems(ctx, file, disk, around).filter(
      (problem) => problem.severity === "error" && !known.has(nameOf(problem)),
    );
    return [...errors, ...moved];
  } catch (error) {
    // It contains itself.
    if (error instanceof DocumentError) return error.issues;
    throw error;
  }
}

/** Errors, references to nothing, and changes of an instance that have no effect. */
export function problems(
  ctx: DocumentsContext,
  file: string,
  content: Content,
  around: DocumentSet,
): readonly Diagnostic[] {
  const documents = new Map(around).set(file, content as SourceDocument);
  const { registry } = ctx.authoring;
  const { session } = ctx;
  const last =
    ctx.resolved.get(content) ?? (session.documents.has(file) ? session.resolve(file) : undefined);
  const resolved = resolveDocument(
    documents,
    editingRegistry(registry, session.data, ctx.authoring.dataKinds),
    file,
    last,
  );
  ctx.resolved.set(content, resolved);
  return resolved.diagnostics
    .filter((d) => d.file === file)
    .filter((d) => d.severity === "error" || /^(?:orphan|dangling)-/.test(d.code));
}

/**
 * It is valid and has no problem that neither side has: an entity that only one of them deleted, for example, while the
 * other one refers to it or has put something below it.
 */
export function isSound(
  ctx: DocumentsContext,
  file: string,
  content: Content,
  sides: readonly Content[],
  around: DocumentSet,
): boolean {
  const { registry } = ctx.authoring;
  const kind = kindOf(ctx.authoring, file);
  try {
    if (kind) {
      kind.normalize(content, file);
      return true;
    }
    const known = new Set(sides.flatMap((side) => problems(ctx, file, side, around).map(nameOf)));
    return problems(ctx, file, normalizeDocument(content, file, registry), around).every(
      (problem) => known.has(nameOf(problem)),
    );
  } catch (error) {
    if (error instanceof DocumentError) return false;
    throw error;
  }
}

export function resolveConflictCore(
  ctx: DocumentsContext,
  file: string,
  keep: Side,
  seen: string,
  source: Source,
): void {
  ctx.assertNotSourceLocked([file]);
  const conflict = conflictOf(ctx, file);
  if (conflict?.version !== seen) throw new OutdatedError(file);
  if (!conflict.answers.includes(keep)) {
    const { message } = new DocumentError({ issues: conflict.issues });
    throw new CommandError({
      code: "INVALID_DOCUMENT",
      message: `${file}: ${message}`,
      issues: conflict.issues,
    });
  }
  const record = ctx.bySession.get(file);
  if (!record) throw new OutdatedError(file);
  if (keep === "editor") {
    ctx.agree(record, record.disk);
    record.resolvedExternalGen = record.externalGen;
    return;
  }
  ctx.setResolvingFile(file);
  try {
    ctx.session.run("document.write", ctx.writing(file, record.disk), source);
    record.resolvedExternalGen = record.externalGen;
  } finally {
    ctx.setResolvingFile(null);
  }
}

export function resolvePlacesCore(
  ctx: DocumentsContext,
  file: string,
  keep: Side,
  seen: readonly ConflictPlace[],
  source: Source,
): void {
  ctx.assertNotSourceLocked([file]);
  const record = ctx.bySession.get(file);
  const editor = ctx.content(file);
  const q = record ? question(ctx, record, editor) : null;
  const isChosen = (place: ConflictPlace) => seen.some((other) => samePlace(place, other));
  const chosen = q?.places.filter(isChosen) ?? [];
  if (!record || !q || !editor || !record.disk || chosen.length !== seen.length) {
    throw new OutdatedError(file);
  }
  if (keep === "editor") {
    const places = q.places.filter((place) => !isChosen(place));
    ctx.agree(record, settle(ctx, record, places.length > 0 ? { ...q, places } : null));
    if (places.length === 0) record.resolvedExternalGen = record.externalGen;
    return;
  }
  const paths = chosen.map(({ path }) => path);
  const next = withValues(mergeModeOf(ctx.authoring, file), editor, record.disk, paths);
  if (!isSound(ctx, file, next, [editor, record.disk], ctx.session.documents)) {
    throw new CommandError({
      code: "INVALID_DOCUMENT",
      message: `${file}: needs more of what is on disk`,
    });
  }
  ctx.setResolvingFile(file);
  try {
    ctx.session.run("document.write", ctx.writing(file, next), source);
    if (conflictOf(ctx, file) === null) record.resolvedExternalGen = record.externalGen;
  } finally {
    ctx.setResolvingFile(null);
  }
}
