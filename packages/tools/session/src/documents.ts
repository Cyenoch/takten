import { dirname, relative } from "node:path";
import {
  applyRefEdits,
  assetUses,
  checkRefEdits,
  codeUses,
  CommandError,
  contentRefsInFiles,
  contentTargetKey,
  dataEqual,
  definedTargetsIn,
  diskMoves,
  EditSession,
  FILE_COMMANDS,
  findDataKind,
  findRefEdits,
  formatContentTarget,
  getData,
  invertMoves,
  invertRefEdits,
  isDataObject,
  isStaged,
  isWithin,
  knownTableNames,
  parseData,
  partAfterEdits,
  pathAfterEdits,
  readVersions,
  stepFailure,
  uniqueEdits,
  type ChangeEvent,
  type ContentTarget,
  type DataKind,
  type DataRoot,
  type DataValue,
  type DocumentOp,
  type FileMove,
  type Files,
  type HistoryEntry,
  type KeyEdit,
  type PreparedStep,
  type ProjectDisk,
  type RefEdit,
  type Source,
  type Stuck,
  type TargetRemovalDecision,
} from "@takten/commands";
import {
  DocumentError,
  jsonPointer,
  normalizeDocument,
  parseDocument,
  PREFAB_SUFFIX,
  resolveDocument,
  SCENE_SUFFIX,
  serializeDocument,
  type Diagnostic,
  type DocumentIssue,
  type DocumentSet,
  type JsonValue,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";
import {
  FileChangedError,
  type FileIdentity,
  type Project,
  type Replaced,
} from "@takten/tools-host";
import { Effect, Semaphore } from "effect";

import { describeCatalog, type SessionCatalog } from "./catalog";
import { planSafeSave, type CodeReferenceGuard } from "./contentReferences";
import { OutsideProjectError, ProjectFiles, UnreadableError } from "./files";
import {
  CLEAN_MANAGED_OWNER,
  transitionAcquireSourceLock,
  transitionMarkVisualClean,
  transitionMarkVisualDirty,
  transitionReleaseSourceLock,
  transitionTransferSourceLock,
  type ManagedEditOwner,
} from "./managedOwner";
import {
  changesBetween,
  coversPlace,
  isSamePlace,
  merge,
  openPlaces,
  settled,
  valueAt,
  withChanges,
  withValues,
  withWritten,
  type Content,
  type MergeMode,
  type Path,
} from "./merge";
import type { ReadResult, UndoStatus } from "./protocol";
import type { ProjectAuthoring } from "./registry";

/** Some unsaved documents are in conflict with the disk. All others have been written. */
export class NotSavedError extends Error {
  constructor(readonly files: readonly string[]) {
    super(`changed on disk too: ${files.join(", ")}`);
    this.name = "NotSavedError";
  }
}

/** A decision was made for values that are not the current ones any more. */
export class OutdatedError extends Error {
  constructor(file: string) {
    super(`${file} has changed again`);
    this.name = "OutdatedError";
  }
}

/** The session was replaced before it came to this. */
export class SessionEndedError extends Error {
  constructor() {
    super("this edit session has been replaced by another one");
    this.name = "SessionEndedError";
  }
}

/** A managed document is currently locked for source-mode editing; visual and MCP writes are refused. */
export class ManagedInSourceEditError extends Error {
  readonly code = "MANAGED_IN_SOURCE_EDIT" as const;
  constructor(
    readonly file: string,
    readonly ownerSessionId: string,
  ) {
    super(`${file} is currently being edited in source mode`);
    this.name = "ManagedInSourceEditError";
  }
}

/** A managed document has unsaved visual/MCP changes; source-mode editing is read-only until saved. */
export class ManagedVisualDirtyError extends Error {
  readonly code = "MANAGED_VISUAL_DIRTY" as const;
  constructor(readonly file: string) {
    super(`${file} has unsaved visual edits; save before editing in source mode`);
    this.name = "ManagedVisualDirtyError";
  }
}

/** Disk content changed since the source editor's `baseHash` was captured. */
export class ManagedSourceConflictError extends Error {
  readonly code = "FILE_CHANGED" as const;
  constructor(
    readonly file: string,
    readonly diskText: string | null,
    readonly diskHash: string | null,
  ) {
    super(`${file} changed on disk since it was opened in source mode`);
    this.name = "ManagedSourceConflictError";
  }
}

export interface SaveManagedSourceOptions {
  readonly ownerSessionId?: string;
  readonly docVersion?: number;
}

export interface SaveManagedSourceResult {
  readonly file: string;
  readonly normalizedText: string;
  readonly baseHash: string;
}

const hashTextSha256 = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

export type Side = "editor" | "disk";

/** The file on disk and the document in the session went different ways. It is not saved until resolved. */
export interface DiskConflict {
  readonly file: string;
  /** `invalid`: the text on disk is not a valid document, whether or not there are unsaved edits. */
  readonly reason: "changed" | "deleted" | "invalid";
  readonly issues: readonly DocumentIssue[];
  /** What is left to decide, after everything else was merged. Empty if only one of the whole files can be chosen. */
  readonly places: readonly ConflictPlace[];
  /** Names what is on disk together with what is in the editor. A decision about the whole file is only good for this. */
  readonly version: string;
  /** Which of the whole files can be chosen. For the editor that can mean to delete it. */
  readonly answers: readonly Side[];
  /** How many steps of the history taking the whole file from disk would drop. */
  readonly steps: number;
}

/**
 * A value that both sides have changed. Without one, it is not there on that side. At a `removed` of an instance it is
 * `true` for the side that removed it, and what the other one changes about it.
 */
export interface ConflictPlace {
  readonly path: Path;
  readonly editor?: DataValue | undefined;
  readonly disk?: DataValue | undefined;
}

/** What the disk refuses. Nothing else is kept back for it. */
export interface DiskProblem {
  readonly file: string;
  /** `closed`: a folder that may not be read. `unwritten`: a file that could not be written when that was last tried. */
  readonly reason: "closed" | "unwritten";
  readonly message: string;
}

export interface DocumentsState {
  readonly unsaved: readonly string[];
  readonly conflicts: readonly DiskConflict[];
  readonly diskProblems: readonly DiskProblem[];
}

type FileId = number;

/** With more, nobody would decide them one by one. */
const MAX_PLACES = 100;
const areSeparate = (places: readonly Path[]) =>
  places.length <= MAX_PLACES && places.every((path) => path.length > 0);
const DISK: Source = "file:disk";

/**
 * Stable identity for one tracked file. `sessionPath` is the path in `EditSession`; `diskPath` is the observed on-disk
 * spelling (which can differ in case after an outside case-only rename).
 */
interface FileRecord {
  readonly id: FileId;
  sessionPath: string;
  diskPath: string;
  /** As last read or written; null if absent on disk; UNREAD + reason if unreadable. */
  text: string | null;
  /** Parsed content of `text`, or unreadable sentinel, or undefined if absent. */
  disk: Content | undefined;
  /** Last raw content written by someone else, for preserving exact formatting on revert. */
  theirs: Content | undefined;
  /** Parse / unreadable issues of `text`. */
  issues: readonly DocumentIssue[];
  /** Merge base. */
  base: Content | undefined;
  /** Last history step when session matched disk. */
  step: number;
  /** Why it could not be written when last tried. */
  failure: string | undefined;
  /** What `text` named although it had moved away already, as messages. */
  gone: ReadonlySet<string> | undefined;
  /** Physical `(dev, ino)` identity observed on disk when last read or written. */
  identity?: FileIdentity | null;
  /** Monotonically incremented each time `read()` observes a new external disk state for this file. */
  externalGen: number;
  /** Highest `externalGen` explicitly acknowledged by `resolveConflict` / `resolvePlaces`. */
  resolvedExternalGen: number;
}

/** Pre-validated disk reference write for one file during an atomic rename/undo/redo step. */
interface PlannedRenameWrite {
  readonly record: FileRecord;
  readonly postDiskPath: string;
  readonly edits: readonly RefEdit[];
  readonly nextDisk: Content;
  readonly nextText: string;
  readonly expectedText: string;
}

/** What `landed` needs of a write. */
type Landed = Pick<PlannedRenameWrite, "record" | "edits" | "nextDisk" | "nextText">;

/** What somebody else wrote, with the names that the files have: `theirs` leads from that to what is on disk. */
interface TheirsRenamed {
  readonly renamed: Content;
  readonly theirs: Omit<Landed, "record">;
}

/** A write that could not be taken back. With `theirs` somebody else has saved the file since, and the session can tell what. */
interface Kept {
  readonly write: PlannedRenameWrite;
  readonly why: unknown;
  readonly theirs: TheirsRenamed | null;
}

/** The files that a step moves. */
type Renaming = Pick<PreparedStep, "moves" | "diskMoves">;

/** What is open in a file. Without places, only one of the whole files can be chosen. */
type Question = Pick<DiskConflict, "reason" | "issues" | "places">;

interface Change extends Pick<DocumentOp, "path" | "after"> {
  /** The step chose what is on disk, so a save leaves that there. */
  readonly isChoice?: true;
  /**
   * Of a step that is not in effect, where it did not write itself: the one that had, if any. With another one the sides need
   * not agree there any more, so it does not come back.
   */
  readonly writer?: number | null;
}
type Changes = readonly Change[];
/** For each file identity, what leads back to the `base` before a step. */
type Back = ReadonlyMap<FileId, Changes>;

/** A step that begins or ends to be in effect. */
interface Turn {
  readonly entry: HistoryEntry;
  readonly applied: boolean;
  readonly back: Back | undefined;
}

/** File identities that were read again, with the places that were open in them before. */
type Changed = ReadonlyMap<FileId, readonly Path[]>;

const UNREADABLE = "\0unreadable";
const unreadable = (text: string): Content => [UNREADABLE, text];
const isUnreadable = (content: Content) => Array.isArray(content) && content[0] === UNREADABLE;

/** Not only where: a reference to one thing that is gone does not excuse one to another. */
const nameOf = ({ code, path, message }: Diagnostic) => `${code} ${path} ${message}`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function changedMeanwhile(files: readonly string[]): CommandError {
  const message = "changed on disk meanwhile";
  const issues = files.map((file) => ({ file, path: "", message }));
  return new CommandError({
    code: "FILE_CHANGED",
    message: `${files.join(", ")} ${message}`,
    issues,
  });
}

const UNREAD = "\0";
function sameFileIdentity(
  a: FileIdentity | null | undefined,
  b: FileIdentity | null | undefined,
): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return a.dev === b.dev && a.ino === b.ino;
}

function readText(
  project: ProjectFiles,
  file: string,
  how: "read" | "look" = "read",
): string | null {
  try {
    return project[how](file);
  } catch (error) {
    if (!(error instanceof UnreadableError)) throw error;
    return UNREAD + error.reason;
  }
}

function readTextWithIdentity(
  project: ProjectFiles,
  file: string,
): { readonly text: string | null; readonly identity: FileIdentity | null } {
  try {
    return project.readWithIdentity(file);
  } catch (error) {
    if (!(error instanceof UnreadableError)) throw error;
    return { text: UNREAD + error.reason, identity: null };
  }
}

function safeSpelling(project: ProjectFiles, path: string): string {
  try {
    return project.spelling(path);
  } catch (error) {
    if (
      error instanceof CommandError ||
      error instanceof OutsideProjectError ||
      error instanceof UnreadableError
    ) {
      return path;
    }
    throw error;
  }
}

/** How many keys of `path` lead to something that holds values. */
function heldTo(content: Content | undefined, path: Path): number {
  const end = path.findIndex((_, i) => {
    const value = getData(content, path.slice(0, i + 1));
    return typeof value !== "object" || value === null;
  });
  return end < 0 ? path.length : end;
}

const distinct = (paths: readonly Path[]): Path[] => [
  ...new Map(paths.map((path) => [JSON.stringify(path), path])).values(),
];

const SCENE_SUFFIXES = [SCENE_SUFFIX, PREFAB_SUFFIX];

const samePlace = (a: ConflictPlace, b: ConflictPlace) =>
  dataEqual(a.path, b.path) && dataEqual(a.editor, b.editor) && dataEqual(a.disk, b.disk);

const suffixesOf = ({ dataKinds = [] }: ProjectAuthoring): readonly string[] => [
  ...SCENE_SUFFIXES,
  ...dataKinds.map((kind) => kind.suffix),
];

/** The longest ending that fits wins, respecting `kind.matches`, as in `EditSession`. Undefined for scenes and prefabs. */
const kindOf = ({ dataKinds = [] }: ProjectAuthoring, file: string): DataKind | undefined =>
  findDataKind(dataKinds, file);

const isAuthoringDocument = (authoring: ProjectAuthoring, file: string): boolean =>
  SCENE_SUFFIXES.some((suffix) => file.endsWith(suffix)) || kindOf(authoring, file) !== undefined;

function parseText(authoring: ProjectAuthoring, file: string, text: string): Content {
  if (text.startsWith(UNREAD))
    throw new DocumentError({ issues: [{ file, path: "", message: text.slice(1) }] });
  const kind = kindOf(authoring, file);
  return kind ? parseData(kind, text, file) : parseDocument(text, file, authoring.registry);
}

/** First directory prefix whose spelling differs between two case-equivalent paths, or null if only the basename differs. */
function diffFolderPrefix(before: string, after: string): string | null {
  const a = before.split("/");
  const b = after.split("/");
  const depth = a.findIndex((part, i) => part !== b[i]);
  if (depth < 0 || depth >= a.length - 1) return null;
  return b.slice(0, depth + 1).join("/");
}

/**
 * One document can need another one, or be needed by one that goes too, so whatever is refused is tried again after the
 * others. Returns what stays refused.
 */
function inAnyOrder<T>(items: readonly T[], run: (item: T) => void): Map<T, CommandError> {
  for (let left = items; ;) {
    const refused = new Map<T, CommandError>();
    for (const item of left) {
      try {
        run(item);
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        refused.set(item, error);
      }
    }
    if (refused.size === 0 || refused.size === left.length) return refused;
    left = [...refused.keys()];
  }
}

/** Why a file has to stay and keep its name; undefined if it does not. Asked at every rename and delete. */
export type OwnerOf = (file: string) => string | undefined;

export const DEFAULT_MAX_UNDO_DEPTH = 100;

interface UndoStackEntry {
  readonly id: number;
  readonly label: string;
  readonly time: number;
  /** Per-file `externalGen` observed on disk when this step was committed. */
  readonly diskGen: ReadonlyMap<FileId, number>;
}

interface SourceUndoStack {
  readonly undo: UndoStackEntry[];
  readonly redo: UndoStackEntry[];
}

export interface ProjectDocumentsOptions {
  /** Synchronous code-reference coverage and disk-freshness guard for destructive key/row removals. */
  readonly codeGuard?: CodeReferenceGuard;
  /** Optional async pre-hook invoked before destructive target checks so `ProjectLsp` can scan dirty live TS overlays. */
  readonly prepareCodeGuard?: () => Promise<void>;
  /** Synchronous snapshot of unsaved non-TS managed source buffers (`file -> rawText`) open in `ProjectLsp`. */
  readonly getLiveManagedBuffers?: () => ReadonlyMap<string, string>;
  /** Maximum undo steps retained per client source (default 100). */
  readonly maxUndoDepth?: number;
}

/**
 * The project's scenes, prefabs and data files: one `EditSession`, and its relation to the files on disk.
 *
 * Each tracked file has one stable identity (`FileRecord`) with separate `sessionPath` and `diskPath`, and three
 * versions: the one in the session, `disk`, and `base`. What is open follows from them (`question`) and is not kept
 * anywhere. Renames are atomic across the project: refused up front if any referencing file is unwritable, conflicted,
 * invalid, or colliding; otherwise the file moves and disk edits apply in one step. Outside renames only update
 * `diskPath` spelling on existing identities and never rewrite references.
 */
export class ProjectDocuments {
  readonly session: EditSession;
  /** What this session's reading of the project's code allows. */
  readonly catalog: SessionCatalog;
  private nextId: FileId = 1;
  private readonly records = new Map<FileId, FileRecord>();
  private readonly bySession = new Map<string, FileRecord>();
  /**
   * What undoing a step does to `base`, until a save has changed the same place on disk. For one that is not in effect it is
   * what brings it back.
   */
  private readonly back = new Map<number, Back>();
  /** Folders that may not be read. */
  private closed: readonly string[] = [];
  /** Changed files that wait for an open transaction to end. */
  private waiting = new Set<string>();
  /** How documents that were read or written look on disk: undoing leads back to the same objects. */
  private readonly texts = new WeakMap<Content, string>();
  private readonly listeners = new Set<() => void>();
  /** Until something changes: every client gets it after every change. */
  private known: DocumentsState | null = null;
  private knownIn: EditSession["openTransaction"] = null;
  /** As they were before the open transaction. Nobody can decide anything until it ends. */
  private conflicts: readonly DiskConflict[] = [];
  /** The last expansions of what was compared: the next ones reuse them. */
  private readonly resolved = new WeakMap<Content, ResolvedDocument>();
  /** Single serialization point for all session and disk operations. */
  private readonly lock = Semaphore.makeUnsafe(1);
  private hasEnded = false;
  private readonly sessionDisk: ProjectDisk;
  private readonly codeGuard: CodeReferenceGuard | null;
  private readonly prepareCodeGuard: (() => Promise<void>) | null;
  private readonly getLiveManagedBuffers: (() => ReadonlyMap<string, string>) | null;
  /** Session path of the file currently being resolved via `resolveConflict`/`resolvePlaces` (exempt from self-conflict block). */
  private resolvingFile: string | null = null;
  /** Per-file mutual-exclusion ownership state for managed documents (`clean` / `visual` / `source`). */
  private readonly managedOwners = new Map<string, ManagedEditOwner>();
  private visualOwnerRev = 0;
  private readonly maxUndoDepth: number;
  private readonly undoStacks = new Map<Source, SourceUndoStack>();
  private historyRevision = 0;
  /** ContentTarget keys whose removal was explicitly confirmed despite `"unknown-code"` coverage. */
  private readonly allowedIncompleteTargets = new Set<string>();

  private constructor(
    private readonly project: ProjectFiles,
    private readonly authoring: ProjectAuthoring,
    documents: ReadonlyMap<string, SourceDocument>,
    data: ReadonlyMap<string, DataRoot>,
    private readonly assetsDir: string,
    ownerOf: OwnerOf,
    options?: ProjectDocumentsOptions,
  ) {
    const maxUndoDepth = options?.maxUndoDepth ?? DEFAULT_MAX_UNDO_DEPTH;
    if (!Number.isInteger(maxUndoDepth) || maxUndoDepth < 1) {
      throw new Error(`[session] maxUndoDepth must be an integer >= 1, got ${maxUndoDepth}`);
    }
    this.maxUndoDepth = maxUndoDepth;
    this.codeGuard = options?.codeGuard ?? null;
    this.prepareCodeGuard = options?.prepareCodeGuard ?? null;
    this.getLiveManagedBuffers = options?.getLiveManagedBuffers ?? null;
    const { registry, dataKinds: kinds = [], commands = [] } = authoring;
    this.sessionDisk = {
      ownerOf,
      list: () => Object.values(project.scan()).flat(),
      unsaved: () => this.unsavedPaths(),
      saved: () => this.saved(),
      version: (file) => project.version(file),
      isOther: (from, to) => project.isOther(from, to),
      spelling: (path) => project.spelling(path),
      sameName: project.sameName,
      diskPathOf: (document) => this.bySession.get(document)?.diskPath ?? document,
      rename: (from, to) => project.rename(from, to),
      mkdir: (folder) => project.createFolder(folder),
      removeEmptyFolder(folder) {
        // A project whose assets folder is missing cannot be opened.
        if (folder !== assetsDir) project.removeEmptyFolder(folder);
      },
    };
    this.session = new EditSession({
      registry,
      documents,
      kinds,
      data,
      commands,
      assetsDir,
      disk: this.sessionDisk,
      targetGuard: {
        checkRemovable: ({ what, removed, onDiskRemoved, allowIncompleteCoverageTargets }) =>
          this.checkTargetsRemovable(what, removed, onDiskRemoved, allowIncompleteCoverageTargets),
      },
    });
    this.catalog = describeCatalog(registry, this.session.commands.values());
    // Before anybody else hears of it and asks for `state`.
    this.session.subscribe((event) => this.follow(event));
  }

  /** A file that is not valid does not keep the project from opening; it starts out as a conflict. */
  static async open(
    { root, assetsDir: assets }: Pick<Project, "root" | "assetsDir">,
    authoring: ProjectAuthoring,
    ownerOf: OwnerOf,
    options?: ProjectDocumentsOptions,
  ): Promise<ProjectDocuments> {
    const files = await ProjectFiles.open(root);
    const assetsDir = relative(root, assets).replaceAll("\\", "/");
    const { registry } = authoring;
    const texts = new Map<string, string>();
    const identities = new Map<string, FileIdentity | null>();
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
      const text = readText(files, file);
      if (text === null) continue;
      texts.set(file, text);
      identities.set(file, files.identityOf(file));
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

    const project = new ProjectDocuments(
      files,
      authoring,
      documents,
      data,
      assetsDir,
      ownerOf,
      options,
    );
    project.closed = closed;
    for (const [file, text] of texts) {
      const content = project.content(file);
      const disk = content ?? unreadable(text);
      const issues = broken.get(file) ?? [];
      project.texts.set(disk, text);
      const record = project.ensureRecord(file);
      record.text = text;
      record.identity = identities.get(file) ?? null;
      record.disk = disk;
      record.theirs = disk;
      record.issues = issues;
      record.base = content;
    }
    return project;
  }

  get state(): DocumentsState {
    const { openTransaction } = this.session;
    // One that changed nothing ends without an event.
    if (this.known && this.knownIn === openTransaction) return this.known;
    this.knownIn = openTransaction;
    const { documents, data } = this.session;
    const files = [
      ...new Set([...documents.keys(), ...data.keys(), ...this.bySession.keys()]),
    ].sort();
    if (!openTransaction) {
      this.conflicts = files.flatMap((file) => this.conflictOf(file) ?? []);
    }
    this.known = {
      unsaved: files.filter((file) => this.isUnsaved(file)),
      conflicts: this.conflicts,
      diskProblems: [
        ...this.closed.map((folder): DiskProblem => ({
          file: folder.slice(0, -1),
          reason: "closed",
          message: "may not be read",
        })),
        ...files.flatMap((file): DiskProblem[] => {
          const record = this.bySession.get(file);
          if (!record || record.failure === undefined || this.isOnDisk(record)) return [];
          return [{ file, reason: "unwritten", message: record.failure }];
        }),
      ],
    };
    return this.known;
  }

  /** Observed on-disk spelling for a tracked session path, or undefined if untracked. */
  diskPathOf(sessionPath: string): string | undefined {
    return this.bySession.get(sessionPath)?.diskPath;
  }

  /** Every unsaved file under both its session spelling and its observed on-disk spelling. */
  private unsavedPaths(): ReadonlySet<string> {
    const set = new Set<string>();
    for (const file of this.state.unsaved) {
      set.add(file);
      const record = this.bySession.get(file);
      if (record) set.add(record.diskPath);
    }
    return set;
  }

  private sessionPathOf(diskPath: string): string {
    const record = [...this.records.values()].find((each) => each.diskPath === diskPath);
    return record?.sessionPath ?? diskPath;
  }

  private ensureRecord(sessionPath: string, diskPath = sessionPath): FileRecord {
    const existing = this.bySession.get(sessionPath);
    if (existing) return existing;
    const record: FileRecord = {
      id: this.nextId++,
      sessionPath,
      diskPath,
      text: null,
      disk: undefined,
      theirs: undefined,
      issues: [],
      base: undefined,
      step: -1,
      failure: undefined,
      gone: undefined,
      externalGen: 0,
      resolvedExternalGen: 0,
    };
    this.records.set(record.id, record);
    this.bySession.set(sessionPath, record);
    this.known = null;
    return record;
  }

  /** Finds the tracked record matching `path` on disk (same identity across case changes), or creates one if present. */
  private resolveRecord(path: string): FileRecord | undefined {
    const direct = this.bySession.get(path);
    if (direct) return direct;
    for (const record of this.records.values()) {
      if (record.diskPath === path) return record;
    }
    const { sameName } = this.project;
    const name = sameName(path);
    const spelled = safeSpelling(this.project, path);
    for (const record of this.records.values()) {
      if (this.content(record.sessionPath) === undefined && record.text === null) continue;
      if (sameName(record.diskPath) !== name && sameName(record.sessionPath) !== name) continue;
      if (
        safeSpelling(this.project, record.diskPath) === spelled ||
        safeSpelling(this.project, record.sessionPath) === spelled
      ) {
        return record;
      }
    }
    if (readText(this.project, spelled) === null) return undefined;
    return this.ensureRecord(spelled, spelled);
  }

  private content(file: string): Content | undefined {
    return this.session.documents.get(file) ?? this.session.data.get(file);
  }

  /** Reads one editable document or data file using this session's exact `DataKind` generation. */
  readFile(file: string): Promise<ReadResult> {
    return this.inSession(() => {
      const content = this.content(file);
      if (!content) {
        throw new CommandError({
          code: "DOCUMENT_NOT_FOUND",
          message: `there is no file ${file} that can be edited`,
        });
      }
      const kind = kindOf(this.authoring, file);
      if (kind?.format === "csv") {
        return { format: "csv" as const, text: kind.serialize(content as DataRoot) };
      }
      return { format: "json" as const, content: content as DataRoot };
    });
  }

  private isData(file: string): boolean {
    return kindOf(this.authoring, file) !== undefined;
  }

  private mergeMode(file: string): MergeMode {
    const kind = kindOf(this.authoring, file);
    if (!kind) return "scene";
    return kind.rowOrdered ? "row-ordered" : "data";
  }

  /** Verifies disk health (no conflicts/unreadable/invalid files) and code coverage before target removal. */
  private checkTargetsRemovable(
    what: string,
    removed: readonly ContentTarget[],
    onDiskRemoved: readonly ContentTarget[],
    allowIncompleteCoverageTargets?: ReadonlySet<string>,
  ): TargetRemovalDecision {
    if (removed.length === 0) return { ok: true };
    if (this.closed.length > 0) {
      return {
        ok: false,
        reason: `${what}: unreadable folder(s) on disk (${this.closed.join(", ")}); cannot prove zero references`,
      };
    }
    for (const record of this.records.values()) {
      if (record.issues.length > 0 || (record.disk !== undefined && isUnreadable(record.disk))) {
        return {
          ok: false,
          reason: `${what}: ${record.sessionPath} is invalid or unreadable on disk; cannot prove zero references`,
          issues: record.issues,
        };
      }
      if (
        record.sessionPath !== this.resolvingFile &&
        this.conflictOf(record.sessionPath) !== null
      ) {
        return {
          ok: false,
          reason: `${what}: ${record.sessionPath} has an unanswered disk conflict; cannot prove zero references`,
          issues: [{ file: record.sessionPath, path: "", message: "has an unanswered conflict" }],
        };
      }
    }
    if (onDiskRemoved.length > 0) {
      if (!this.codeGuard) {
        return {
          ok: false,
          reason: `${what}: code reference coverage is unavailable (no LSP code guard attached); cannot remove saved key(s)`,
        };
      }
      return this.codeGuard.checkCodeReferences({
        targets: onDiskRemoved,
        ...(allowIncompleteCoverageTargets && allowIncompleteCoverageTargets.size > 0
          ? { allowIncompleteCoverageTargets }
          : {}),
      });
    }
    return { ok: true };
  }

  /** There is nothing to write to disk. */
  private isOnDisk(record: FileRecord): boolean {
    return dataEqual(this.content(record.sessionPath), record.disk);
  }

  /** The editor has something that is not on disk. What it has not taken over from there does not count. */
  private isUnsaved(file: string): boolean {
    const record = this.bySession.get(file);
    const editor = this.content(file);
    if (!record) return editor !== undefined;
    return !dataEqual(editor, record.disk) && !dataEqual(editor, record.base);
  }

  private conflictOf(file: string): DiskConflict | null {
    const record = this.bySession.get(file);
    if (!record) return null;
    const editor = this.content(file);
    const question = this.question(record, editor);
    if (!question) return null;
    let steps = 0;
    let name = file;
    for (const entry of this.session.history.toReversed()) {
      if (entry.id <= record.step) break;
      if (!entry.applied) continue;
      if (entry.source !== DISK && entry.ops.some((op) => op.file === name)) steps++;
      if (entry.moves.length > 0) {
        name = invertMoves(entry.moves).find(({ from }) => from === name)?.to ?? name;
      }
    }
    const answers: Side[] = [];
    // Of something that cannot be read nobody knows what would be lost, and what was never valid is not known here.
    const isKnown = editor ?? record.base ?? question.reason === "changed";
    if (isKnown && !record.text?.startsWith(UNREAD)) answers.push("editor");
    if (question.reason !== "invalid") answers.push("disk");
    const sides = [record.text, editor ? this.serialize(file, editor) : null];
    const version = Bun.hash(JSON.stringify(sides)).toString(36);
    return { file, ...question, version, answers, steps };
  }

  /** Content conflict between `base`, `editor`, and `disk`. */
  private question(
    record: FileRecord,
    editor: Content | undefined,
    around: DocumentSet = this.session.documents,
  ): Question | null {
    const file = record.sessionPath;
    const { disk, base, issues } = record;
    if (dataEqual(base, disk)) return null;
    if (dataEqual(editor, disk)) return null;
    if (!disk) return { reason: "deleted", issues, places: [] };
    const errors = issues.length > 0 ? issues : this.errorsOf(record, disk, editor, around);
    const mode = this.mergeMode(file);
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
      this.isSound(file, withValues(mode, editor, disk, open), [editor, disk], around);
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
  private settle(record: FileRecord, question: Question | null): Content | undefined {
    const { base, disk } = record;
    if (!question) return disk;
    if (!base || !disk || question.places.length === 0) return base;
    const open = question.places.map(({ path }) => path);
    return settled(this.mergeMode(record.sessionPath), base, disk, open);
  }

  /** Moves `base` without a step. */
  private agree(record: FileRecord, base: Content | undefined): void {
    const before = record.base;
    record.base = base;
    this.known = null;
    this.remember(record, before);
  }

  /**
   * `base` has moved. For each place, undoing the last step that wrote to it takes that back, and so does bringing back one
   * that wrote to it and is undone: the editor has then what nobody has agreed to. See `back`. `known` does already.
   */
  private remember(record: FileRecord, before: Content | undefined, known?: number): void {
    const file = record.sessionPath;
    const isData = this.isData(file);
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
        const { inEffect, undone } = this.writersOf(record, path);
        for (const step of [...inEffect, ...undone]) {
          if (step !== known) {
            this.keep(step, record.id, [{ path, after: isGone ? [UNREADABLE] : after }]);
          }
        }
        continue;
      }
      for (const hit of this.backTargetsOf(record, path)) {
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

  private authoredOps(entry: HistoryEntry, file: string): readonly DocumentOp[] {
    return entry.authored.filter((op) => op.file === file);
  }

  /**
   * Finds steps in effect that authored `place` (or sub-places strictly inside `place` when an earlier step changed a whole
   * container such as a list), mapping coordinates across map-key renames and file moves. Also those that are undone, which
   * hide nothing of what the steps before them wrote.
   */
  private backTargetsOf(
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
    const isData = this.isData(name);
    const history = this.session.history.toReversed();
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
          const inv = invertRefEdits(keyEdits, this.assetsDir);
          curPaths = distinct(curPaths.flatMap((p) => [p, pathAfterEdits(p, inv, this.assetsDir)]));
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
        const inv = invertRefEdits(keyEdits, this.assetsDir);
        const expanded: typeof nextTracked = [];
        const seen = new Set<string>();
        for (const item of tracked) {
          const mappedSubs = item.coveredSubs.map((sub) =>
            pathAfterEdits(sub, inv, this.assetsDir),
          );
          for (const [atStep, coveredSubs] of [
            [item.atStep, item.coveredSubs],
            [pathAfterEdits(item.atStep, inv, this.assetsDir), mappedSubs],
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
  private writerOf(record: FileRecord, place: Path, excludeStep?: number): number | null {
    return this.writersOf(record, place, excludeStep).inEffect[0] ?? null;
  }

  /**
   * The last steps in effect that wrote to the place, and those that wrote to it after them and are undone. What came from the
   * disk is not undone to have it again. Steps have the names that files had then, and a key can also be one that named no
   * file before another one was called so: each has its own step.
   */
  private writersOf(
    record: FileRecord,
    place: Path,
    excludeStep?: number,
  ): { readonly inEffect: readonly number[]; readonly undone: readonly number[] } {
    const [inEffect, undone]: [number[], number[]] = [[], []];
    let name = record.sessionPath;
    let places: readonly Path[] = [place];
    const isData = this.isData(name);
    for (const entry of this.session.history.toReversed()) {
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
        const inv = invertRefEdits(keyEdits, this.assetsDir);
        places = distinct(
          places.flatMap((path) => [path, pathAfterEdits(path, inv, this.assetsDir)]),
        );
      }
      if (entry.moves.length > 0) {
        name = invertMoves(entry.moves).find(({ from }) => from === name)?.to ?? name;
      }
    }
    return { inEffect, undone };
  }

  private coversChange(entry: HistoryEntry, file: string, place: Path): boolean {
    const ops = this.authoredOps(entry, file);
    if (place.length === 0) return ops.length > 0;
    const isData = this.isData(file);
    if (!isData) return ops.some((op) => isSamePlace(false, op.path, place));
    return ops.some((op) => coversPlace(true, op.path, place));
  }

  /** The last move is the first to be taken back. */
  private keep(step: number, id: FileId, changes: Changes): void {
    if (changes.length === 0) return;
    const back = new Map(this.back.get(step));
    this.back.set(step, back.set(id, [...changes, ...(back.get(id) ?? [])]));
  }

  /**
   * The steps that begin or end to be in effect with this one, in that order: one that took another one back ends that first,
   * and brings it back when it is undone itself. Each has its own part of `back`.
   */
  private turning(entry: HistoryEntry, applied: boolean): readonly Turn[] {
    const turn = { entry, applied, back: this.back.get(entry.id) };
    const other = this.session.history.find(({ id }) => id === entry.reverts);
    if (!other) return [turn];
    return applied ? [...this.turning(other, false), turn] : [turn, ...this.turning(other, true)];
  }

  /** Authoritative undo/redo stack metadata for `source`. */
  undoStatus(source: Source): UndoStatus {
    const stack = this.undoStacks.get(source);
    const canUndo = (stack?.undo.length ?? 0) > 0 && this.session.canUndo(source);
    const canRedo = (stack?.redo.length ?? 0) > 0 && this.session.canRedo(source);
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
  hasUndoHistory(source: Source): boolean {
    const status = this.undoStatus(source);
    return status.canUndo || status.canRedo;
  }

  private ensureUndoStack(source: Source): SourceUndoStack {
    let stack = this.undoStacks.get(source);
    if (!stack) {
      stack = { undo: [], redo: [] };
      this.undoStacks.set(source, stack);
    }
    return stack;
  }

  private captureDiskGen(entry: HistoryEntry): ReadonlyMap<FileId, number> {
    const diskGen = new Map<FileId, number>();
    for (const op of entry.ops) {
      const record = this.bySession.get(op.file);
      if (record) diskGen.set(record.id, record.externalGen);
    }
    return diskGen;
  }

  private recordUndoEvent(kind: ChangeEvent["kind"], source: Source, entry: HistoryEntry): void {
    this.historyRevision++;
    if (source === DISK) return;
    const stack = this.ensureUndoStack(source);
    if (kind === "commit") {
      stack.undo.push({
        id: entry.id,
        label: entry.label,
        time: Date.now(),
        diskGen: this.captureDiskGen(entry),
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
            diskGen: this.captureDiskGen(entry),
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
            diskGen: this.captureDiskGen(entry),
          });
        }
      }
      if (stack.undo.length > this.maxUndoDepth) stack.undo.shift();
    }
  }

  private syncAllowedIncompleteTargets(kind: ChangeEvent["kind"], entry: HistoryEntry): void {
    const dataTargetsFor = (
      file: string,
      key: string,
      value: DataValue,
    ): readonly ContentTarget[] => {
      const def = kindOf(this.authoring, file);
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
      if (!this.isData(op.file)) continue;
      if (op.path.length === 0) {
        const restored = kind === "undo" ? op.before : op.after;
        if (isDataObject(restored as DataValue | undefined)) {
          const def = kindOf(this.authoring, op.file);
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

  private follow({ kind, source, moves, diskMoves = [], ops, entry }: ChangeEvent): void {
    this.known = null;
    if (moves.length > 0 || diskMoves.length > 0) this.rename(moves, diskMoves);
    for (const op of ops) {
      if (this.content(op.file) !== undefined) this.ensureRecord(op.file);
    }
    if (entry) {
      this.recordUndoEvent(kind, source, entry);
      this.syncAllowedIncompleteTargets(kind, entry);
    }
    // `takeOver` knows what its step is about.
    if (!entry || source === DISK) return;
    const turns = this.turning(entry, entry.applied);
    for (const turn of turns) this.back.delete(turn.entry.id);
    const touchedIds = new Set<FileId>();
    for (const op of [...ops, ...entry.ops]) {
      const rec = this.bySession.get(op.file);
      if (rec) touchedIds.add(rec.id);
    }
    for (const { back } of turns) {
      if (back) for (const id of back.keys()) touchedIds.add(id);
    }
    for (const id of touchedIds) {
      const record = this.records.get(id);
      if (record) this.turn(record, turns);
    }
    this.syncVisualOwnership();
  }

  private turn(record: FileRecord, turns: readonly Turn[]): void {
    const file = record.sessionPath;
    // There is nothing left to write.
    if (this.isOnDisk(record)) record.failure = undefined;
    const isData = this.isData(file);
    const keep = ({ entry, applied }: Turn, changes: Changes) => {
      const marked = changes.map((change) =>
        applied || this.coversChange(entry, file, change.path)
          ? change
          : { ...change, writer: this.writerOf(record, change.path, entry.id) },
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
          writer === this.writerOf(record, path, turn.entry.id),
      );
      before = turned;
      turned = withChanges(isData, before, changes);
      if (turn !== last) keep(turn, changesBetween(file, isData, turned, before));
    }
    record.base = turned;
    const editor = this.content(file);
    const base = this.settle(record, this.question(record, editor));
    record.base = base;
    this.known = null;
    const isChoice = dataEqual(editor, record.disk);
    const changes = changesBetween(file, isData, base, before);
    keep(last, isChoice ? changes.map((change) => ({ ...change, isChoice })) : changes);
    this.remember(record, turned, last.entry.id);
  }

  /** Whether files with this name are edited here, also if there is none. */
  isDocument(file: string): boolean {
    return isAuthoringDocument(this.authoring, file);
  }

  /** Returns the current mutual-exclusion edit ownership state for `file`. */
  getManagedOwner(file: string): ManagedEditOwner {
    const existing = this.managedOwners.get(file) ?? CLEAN_MANAGED_OWNER;
    if (existing.mode === "source") return existing;
    if (this.isUnsaved(file)) {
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
  private syncVisualOwnership(files?: Iterable<string>): void {
    this.visualOwnerRev += 1;
    const targets = files
      ? [...files]
      : [
          ...new Set([
            ...this.managedOwners.keys(),
            ...this.bySession.keys(),
            ...this.session.documents.keys(),
            ...this.session.data.keys(),
          ]),
        ];
    for (const file of targets) {
      const current = this.managedOwners.get(file) ?? CLEAN_MANAGED_OWNER;
      if (current.mode === "source") continue;
      if (this.isUnsaved(file)) {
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

  /** Atomically acquires `source` write ownership for a managed document (fails if visually dirty or owned by another source session). */
  acquireSourceEdit(
    file: string,
    ownerSessionId: string,
    docVersion: number,
  ): Promise<Extract<ManagedEditOwner, { readonly mode: "source" }>> {
    return this.exclusive(async () => {
      if (!this.isDocument(file)) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `${file} is not a managed document`,
          issues: [{ file, path: "", message: "not a managed document" }],
        });
      }
      this.syncVisualOwnership([file]);
      const current = this.getManagedOwner(file);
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
      this.managedOwners.set(file, trans.owner);
      return trans.owner;
    });
  }

  /**
   * Synchronously advances `docVersion` on an ALREADY-HELD `source` lock for `ownerSessionId`
   * (used by `/_editor/lsp` `changeDocument` while `saveManagedSource` holds `this.lock` in Phase B).
   */
  advanceSourceEditVersion(
    file: string,
    ownerSessionId: string,
    docVersion: number,
  ): Extract<ManagedEditOwner, { readonly mode: "source" }> | null {
    const current = this.getManagedOwner(file);
    if (current.mode !== "source" || current.ownerSessionId !== ownerSessionId) {
      return null;
    }
    const trans = transitionAcquireSourceLock(current, ownerSessionId, docVersion);
    if (!trans.ok) return null;
    this.managedOwners.set(file, trans.owner);
    return trans.owner;
  }

  /** Transfers `source` write ownership of a managed document to `newOwnerSessionId` (for multi-tab takeOver). */
  transferSourceEdit(
    file: string,
    newOwnerSessionId: string,
    docVersion: number,
  ): Promise<Extract<ManagedEditOwner, { readonly mode: "source" }>> {
    return this.exclusive(async () => {
      if (!this.isDocument(file)) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `${file} is not a managed document`,
          issues: [{ file, path: "", message: "not a managed document" }],
        });
      }
      this.syncVisualOwnership([file]);
      const current = this.getManagedOwner(file);
      const trans = transitionTransferSourceLock(current, newOwnerSessionId, docVersion);
      if (!trans.ok) {
        throw new ManagedVisualDirtyError(file);
      }
      this.managedOwners.set(file, trans.owner);
      return trans.owner;
    });
  }

  /** Explicitly releases `source` write ownership back to `clean` (called on tab close or explicit `handoff`). */
  handoffSourceEdit(file: string, ownerSessionId?: string): Promise<ManagedEditOwner> {
    return this.exclusive(async () => {
      const current = this.managedOwners.get(file) ?? CLEAN_MANAGED_OWNER;
      const next = transitionReleaseSourceLock(current, ownerSessionId);
      if (next.mode === "clean") this.managedOwners.delete(file);
      else this.managedOwners.set(file, next);
      return next;
    });
  }

  /** Atomically transfers `source` edit ownership from `oldSessionId` to `newSessionId` (e.g. 10s grace reconnect). */
  transferSourceEditSession(
    oldSessionId: string,
    newSessionId: string,
    excludeFiles?: ReadonlySet<string>,
  ): Promise<string[]> {
    return this.exclusive(async () => {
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
      return moved.sort();
    });
  }

  /**
   * Re-scans and re-reads all managed documents live from disk (via root-pinned `O_NOFOLLOW` +
   * `(dev, ino)` `readWithIdentity`) inside the `beforeSwap` critical section so commits never rely
   * on stale pre-lock `this.saved()` snapshots.
   */
  private readLiveDiskSnapshotForCommit(
    pendingWrites: ReadonlyMap<string, Content | undefined>,
    options?: {
      readonly currentTargetFile?: string;
      readonly expectedDiskTexts?: ReadonlyMap<string, string | null>;
      readonly steppedDiskPaths?: ReadonlySet<string>;
      readonly touchesRemovedOrPrefab?: boolean;
    },
  ): {
    readonly documents: Map<string, SourceDocument>;
    readonly data: Map<string, DataRoot>;
  } {
    const scanNow = this.project.scan(suffixesOf(this.authoring));
    if (
      scanNow.closed.length > 0 &&
      (options?.touchesRemovedOrPrefab || options?.expectedDiskTexts !== undefined)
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
      if (!this.isDocument(rawPath)) return;
      const record = this.resolveRecord(rawPath);
      const sessionPath = record?.sessionPath ?? rawPath;
      const diskPath = record?.diskPath ?? rawPath;
      const key = this.project.sameName(diskPath);
      if (!candidates.has(key)) {
        candidates.set(key, { sessionPath, diskPath, record });
      }
    };
    for (const file of scanNow.files) addCandidate(file);
    for (const record of this.records.values()) {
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
      options?.currentTargetFile !== undefined
        ? new Set([options.currentTargetFile])
        : pendingWrites;

    for (const { sessionPath, diskPath, record } of candidates.values()) {
      const live = readTextWithIdentity(this.project, diskPath);
      const wasStepped = options?.steppedDiskPaths?.has(diskPath) ?? false;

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

      if (live.text === null) continue;
      try {
        const parsed = parseText(this.authoring, sessionPath, live.text);
        if (kindOf(this.authoring, sessionPath)) {
          data.set(sessionPath, parsed as DataRoot);
        } else {
          documents.set(sessionPath, parsed as SourceDocument);
        }
      } catch (error) {
        if (!(error instanceof DocumentError)) throw error;
        brokenIssues.set(sessionPath, error.issues);
        if (
          !pendingWrites.has(sessionPath) &&
          options?.touchesRemovedOrPrefab &&
          !(record && record.issues.length > 0 && record.text === live.text)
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
        resolveDocument(documents, this.authoring.registry, docFile);
      } catch (error) {
        if (!(error instanceof DocumentError)) throw error;
        cyclicDocs.push(docFile);
        const rec = this.resolveRecord(docFile);
        if (!pendingWrites.has(docFile) && options?.touchesRemovedOrPrefab && !rec?.issues.length) {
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

  /**
   * Validates that applying `pendingWrites` (and removing `removedFiles`) leaves zero dangling
   * `ContentTarget` references, zero broken prefab usages, and zero external `assetUses` across:
   * 1. `liveDisk` (or `this.saved()` during preflight),
   * 2. `this.session` (uncommitted visual/MCP edits), and
   * 3. `this.getLiveManagedBuffers()` (ALL active non-TS source buffers in `ProjectLsp`, including
   *    the committing file's own active source draft).
   */
  private assertNoLiveUncommittedReferences(
    pendingWrites: ReadonlyMap<string, Content | undefined>,
    removedFiles: readonly string[] = [],
    options?: {
      readonly liveDisk?: {
        readonly documents: ReadonlyMap<string, SourceDocument>;
        readonly data: ReadonlyMap<string, DataRoot>;
      };
      readonly allowSupersededManaged?: {
        readonly file: string;
        readonly ownerSessionId: string;
        readonly savedVersion: number;
      };
      readonly checkOrphanPrefabOverrides?: boolean;
    },
  ): void {
    const kindOfFn = (f: string) => kindOf(this.authoring, f);
    const { registry } = this.authoring;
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

    const diskBefore = options?.liveDisk ?? this.saved();
    const diskAfter = {
      documents: new Map(diskBefore.documents),
      data: new Map(diskBefore.data),
    };
    applyPending(diskAfter);

    const projectedVisual = {
      documents: new Map(this.session.documents),
      data: new Map(this.session.data),
    };
    applyPending(projectedVisual);

    const diskBeforeTargets = definedTargetsIn(diskBefore.data, kindOfFn);
    const diskAfterTargets = definedTargetsIn(diskAfter.data, kindOfFn);
    const visualBeforeTargets = definedTargetsIn(this.session.data, kindOfFn);
    const visualAfterTargets = definedTargetsIn(projectedVisual.data, kindOfFn);

    const removedTargetMap = new Map<string, ContentTarget>();
    for (const [key, entry] of diskBeforeTargets) {
      if (!diskAfterTargets.has(key)) removedTargetMap.set(key, entry.target);
    }
    for (const [key, entry] of visualBeforeTargets) {
      if (!visualAfterTargets.has(key)) removedTargetMap.set(key, entry.target);
    }

    const checkAssetReferencesIn = (
      state: { documents: Map<string, SourceDocument>; data: Map<string, DataRoot> },
      where: string,
    ) => {
      if (removedFiles.length === 0) return;
      const removedSet = new Set(removedFiles);
      const users = {
        ...state,
        registry,
        kindOf: kindOfFn,
        assetsDir: this.assetsDir,
      };
      for (const targetFile of removedFiles) {
        const uses = assetUses(users, targetFile).filter((u) => !removedSet.has(u.file));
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

    checkAssetReferencesIn(diskAfter, "saved files");
    checkAssetReferencesIn(projectedVisual, "unsaved editor state");

    const touchesPrefab = [...pendingWrites.keys()].some((f) => f.endsWith(PREFAB_SUFFIX));
    const isBlockingPrefabDiag = (d: Diagnostic) =>
      d.severity === "error" ||
      (Boolean(options?.checkOrphanPrefabOverrides) && /^(?:orphan|dangling)-/.test(d.code));
    if (touchesPrefab) {
      for (const docFile of diskAfter.documents.keys()) {
        if (pendingWrites.has(docFile)) continue;
        const hadBefore = diskBefore.documents.has(docFile);
        const beforeKnown = new Set(
          hadBefore
            ? resolveDocument(diskBefore.documents, registry, docFile)
                .diagnostics.filter((d) => d.file === docFile && isBlockingPrefabDiag(d))
                .map(nameOf)
            : [],
        );
        const afterDiags = resolveDocument(
          diskAfter.documents,
          registry,
          docFile,
        ).diagnostics.filter((d) => d.file === docFile && isBlockingPrefabDiag(d));
        const newlyBroken = afterDiags.filter((d) => !beforeKnown.has(nameOf(d)));
        if (newlyBroken.length > 0) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot save: saved document ${docFile} depends on modified/removed prefab (${newlyBroken[0]!.message})`,
            issues: newlyBroken,
          });
        }
      }

      for (const docFile of projectedVisual.documents.keys()) {
        if (pendingWrites.has(docFile)) continue;
        const prevDoc = this.session.documents.get(docFile);
        const beforeKnown = new Set(
          prevDoc ? this.problems(docFile, prevDoc, this.session.documents).map(nameOf) : [],
        );
        const afterDiags = resolveDocument(
          projectedVisual.documents,
          registry,
          docFile,
        ).diagnostics.filter((d) => d.file === docFile && isBlockingPrefabDiag(d));
        const newlyBroken = afterDiags.filter((d) => !beforeKnown.has(nameOf(d)));
        if (newlyBroken.length > 0) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot save: unsaved document ${docFile} depends on modified/removed prefab (${newlyBroken[0]!.message})`,
            issues: newlyBroken,
          });
        }
      }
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

    const liveBuffers = this.getLiveManagedBuffers?.();
    const activeEntries = new Map<string, string>();
    if (liveBuffers) {
      for (const [k, v] of liveBuffers) activeEntries.set(k, v);
    }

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
        if (!this.isDocument(dirtyFile)) continue;
        if (removedSet.has(dirtyFile)) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot delete ${dirtyFile} while it has an active source draft`,
            issues: [{ file: dirtyFile, path: "", message: "has an active source draft" }],
          });
        }
        try {
          let parsedDirty = parseText(this.authoring, dirtyFile, dirtyText);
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
              const currentOwner = this.getManagedOwner(dirtyFile);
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
              touchesPrefab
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

      const validateProjectedSourceView = (view: {
        documents: Map<string, SourceDocument>;
        data: Map<string, DataRoot>;
      }) => {
        checkAssetReferencesIn(view, "unsaved source buffers");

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
              ? resolveDocument(projectedSourceBefore.documents, registry, docFile)
                  .diagnostics.filter(
                    (d) =>
                      d.file === docFile &&
                      (d.severity === "error" || /^(?:orphan|dangling)-/.test(d.code)),
                  )
                  .map(nameOf)
              : [],
          );
          const afterDiags = resolveDocument(view.documents, registry, docFile).diagnostics.filter(
            (d) =>
              d.file === docFile &&
              (d.severity === "error" || /^(?:orphan|dangling)-/.test(d.code)),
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
          const tableNames = knownTableNames(view.data, kindOfFn, [
            ...draftRemovedTargets.values(),
          ]);
          for (const t of knownTableNames(diskBefore.data, kindOfFn)) tableNames.add(t);
          const beforeRefs = new Set(
            contentRefsInFiles(projectedSourceBefore, registry, kindOfFn, tableNames)
              .filter((ref) => !sourceBeforeTargets.has(contentTargetKey(ref.target)))
              .map(
                (ref) => `${ref.file}#${jsonPointer(ref.path)}=>${contentTargetKey(ref.target)}`,
              ),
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
  private async revalidateCommitCriticalSection(
    pendingWrites: ReadonlyMap<string, Content | undefined>,
    removedFiles: readonly string[],
    removedTargets: readonly ContentTarget[],
    actionLabel: string,
    allowSupersededManaged?: {
      readonly file: string;
      readonly ownerSessionId: string;
      readonly savedVersion: number;
    },
    currentTargetFile?: string,
    checkOrphanPrefabOverrides?: boolean,
  ): Promise<void> {
    if (allowSupersededManaged !== undefined) {
      const ownerNow = this.getManagedOwner(allowSupersededManaged.file);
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

    if (removedTargets.length > 0 && this.prepareCodeGuard) {
      await this.prepareCodeGuard();
    }

    const touchesPrefab = [...pendingWrites.keys()].some((f) => f.endsWith(PREFAB_SUFFIX));
    const liveDisk = this.readLiveDiskSnapshotForCommit(pendingWrites, {
      ...(currentTargetFile !== undefined ? { currentTargetFile } : {}),
      touchesRemovedOrPrefab: removedTargets.length > 0 || removedFiles.length > 0 || touchesPrefab,
    });

    const hasTargetKinds = (this.authoring.dataKinds ?? []).some(
      (kind) => kind.definedTargets !== undefined,
    );
    const mergedRemovedTargets = new Map<string, ContentTarget>();
    for (const t of removedTargets) mergedRemovedTargets.set(contentTargetKey(t), t);
    if (hasTargetKinds) {
      const livePlan = planSafeSave({
        diskSnapshot: liveDisk,
        pendingWrites,
        registry: this.authoring.registry,
        kindOf: (f) => kindOf(this.authoring, f),
      });
      for (const t of livePlan.removedTargets) {
        mergedRemovedTargets.set(contentTargetKey(t), t);
      }
    }
    const effectiveRemovedTargets = [...mergedRemovedTargets.values()];

    if (effectiveRemovedTargets.length > removedTargets.length && this.prepareCodeGuard) {
      await this.prepareCodeGuard();
    }
    this.assertNoLiveUncommittedReferences(pendingWrites, removedFiles, {
      liveDisk,
      ...(allowSupersededManaged !== undefined ? { allowSupersededManaged } : {}),
      ...(checkOrphanPrefabOverrides !== undefined ? { checkOrphanPrefabOverrides } : {}),
    });
    if (effectiveRemovedTargets.length > 0) {
      if (!this.codeGuard) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `${actionLabel}: code reference coverage is unavailable (no LSP code guard attached)`,
        });
      }
      const guardResult = this.codeGuard.checkCodeReferences({
        targets: effectiveRemovedTargets,
        skipManagedFiles: true,
        allowIncompleteCoverageTargets: this.allowedIncompleteTargets,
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
  assertFilesDeletable(files: readonly string[]): Promise<void> {
    return this.exclusive(async () => {
      this.assertNoTransaction();
      if (files.length === 0) return;
      this.takeOver(this.read(this.everyFile()));
      this.syncVisualOwnership();
      const pendingManaged = new Map<string, Content | undefined>();
      for (const file of files) {
        const ownerMsg = this.sessionDisk.ownerOf?.(file);
        if (ownerMsg !== undefined) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot delete ${file}: ${ownerMsg}`,
            issues: [{ file, path: "", message: ownerMsg }],
          });
        }
        if (this.isDocument(file)) {
          const owner = this.getManagedOwner(file);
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
          const conflict = this.conflictOf(file);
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

      this.assertNoLiveUncommittedReferences(pendingManaged, files);

      if (pendingManaged.size > 0) {
        const plan = planSafeSave({
          diskSnapshot: this.saved(),
          pendingWrites: pendingManaged,
          registry: this.authoring.registry,
          kindOf: (f) => kindOf(this.authoring, f),
        });
        if (plan.removedTargets.length > 0) {
          if (this.prepareCodeGuard) await this.prepareCodeGuard();
          const decision = this.checkTargetsRemovable(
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
    });
  }

  /**
   * Atomically deletes one or more managed documents (`.scene`, `.prefab`, `.csv`, `.messages`)
   * through `planSafeSave` + `checkTargetsRemovable` + `executeSavePlan`, preserving unrelated
   * unsaved visual documents.
   */
  deleteManagedFiles(files: readonly string[]): Promise<void> {
    return this.exclusive(async () => {
      this.assertNoTransaction();
      const sorted = [...new Set(files)].sort();
      if (sorted.length === 0) return;
      for (const file of sorted) {
        if (!this.isDocument(file)) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `${file} is not a managed document`,
            issues: [{ file, path: "", message: "not a managed document" }],
          });
        }
      }
      this.takeOver(this.read(this.everyFile()));
      this.syncVisualOwnership(sorted);
      for (const file of sorted) {
        const ownerMsg = this.sessionDisk.ownerOf?.(file);
        if (ownerMsg !== undefined) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot delete ${file}: ${ownerMsg}`,
            issues: [{ file, path: "", message: ownerMsg }],
          });
        }
        const owner = this.getManagedOwner(file);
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
        const conflict = this.conflictOf(file);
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
      this.assertNoLiveUncommittedReferences(pendingWrites, sorted);

      const frozenAppliedDisk = new Map<string, string | null>();
      for (const rec of this.records.values()) {
        frozenAppliedDisk.set(rec.diskPath, rec.text);
      }
      const plan = planSafeSave({
        diskSnapshot: this.saved(),
        pendingWrites,
        registry: this.authoring.registry,
        kindOf: (f) => kindOf(this.authoring, f),
      });
      if (plan.removedTargets.length > 0) {
        if (this.prepareCodeGuard) await this.prepareCodeGuard();
        const decision = this.checkTargetsRemovable(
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
      await this.executeSavePlan(plan, frozenAppliedDisk, {
        pendingWrites,
        removedFiles: sorted,
        actionLabel: "cannot delete",
      });

      const inMemory = sorted.filter((file) => this.content(file) !== undefined);
      if (inMemory.length > 0) {
        const tx = this.session.begin(DISK, "document.write");
        try {
          const refused = inAnyOrder(inMemory, (file) =>
            tx.run("document.write", this.writing(file, undefined)),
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
      const latestStep = this.session.history.at(-1)?.id ?? -1;
      for (const file of sorted) {
        const rec = this.bySession.get(file);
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
        this.managedOwners.delete(file);
      }
      this.known = null;
    });
  }

  /**
   * Single-file managed source commit entrypoint:
   * - Runs inside the exact same mutex (`this.lock`) as `inSession`, `run`, and `save`;
   * - Refuses if `file` is visually dirty or locked by another source session;
   * - Validates `expectedDiskHash` against fresh disk content (throws `ManagedSourceConflictError` on drift);
   * - Parses, validates schema/resolution, runs `planSafeSave` + `checkTargetsRemovable` (never bypassing
   *   `TsCodeReferenceScanner` / `codeGuard`), and writes ONLY `file` (never saving other unsaved visual docs);
   * - Retains `source` write ownership after save until explicit `handoffSourceEdit` / tab close.
   */
  saveManagedSource(
    file: string,
    rawText: string,
    expectedDiskHash: string | null,
    options?: SaveManagedSourceOptions,
  ): Promise<SaveManagedSourceResult> {
    return this.exclusive(async () => {
      this.assertNoTransaction();
      if (!this.isDocument(file)) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `${file} is not a managed document`,
          issues: [{ file, path: "", message: "not a managed document" }],
        });
      }
      this.syncVisualOwnership([file]);
      const currentOwner = this.getManagedOwner(file);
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
      this.takeOver(this.read(this.everyFile()));
      const record = this.ensureRecord(file);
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
          : (this.project.rawMetaOf(record.diskPath)?.rawSha256 ?? hashTextSha256(diskText));
      if (expectedDiskHash !== actualDiskHash) {
        throw new ManagedSourceConflictError(file, diskText, actualDiskHash);
      }

      // Parse & validate raw text against document / data kind schema.
      let parsed: Content;
      try {
        parsed = parseText(this.authoring, file, rawText);
        const kind = kindOf(this.authoring, file);
        if (kind) {
          parsed = kind.normalize(parsed as DataRoot, file);
        } else {
          parsed = normalizeDocument(parsed as SourceDocument, file, this.authoring.registry);
          const nextDocs = new Map(this.saved().documents);
          nextDocs.set(file, parsed as SourceDocument);
          const resolved = resolveDocument(nextDocs, this.authoring.registry, file);
          const errors = resolved.diagnostics.filter(
            (d) => d.file === file && d.severity === "error",
          );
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

      const normalizedText = this.serialize(file, parsed);
      const pendingWrites = new Map<string, Content | undefined>([[file, parsed]]);
      const allowSupersededManaged =
        options?.ownerSessionId !== undefined && options.docVersion !== undefined
          ? {
              file,
              ownerSessionId: options.ownerSessionId,
              savedVersion: options.docVersion,
            }
          : undefined;
      this.assertNoLiveUncommittedReferences(pendingWrites, [], {
        ...(allowSupersededManaged !== undefined ? { allowSupersededManaged } : {}),
        checkOrphanPrefabOverrides: true,
      });

      const commitRecheck = () =>
        this.revalidateCommitCriticalSection(
          pendingWrites,
          [],
          [],
          "cannot save",
          allowSupersededManaged,
          undefined,
          true,
        );

      const hasTargetKinds = (this.authoring.dataKinds ?? []).some(
        (kind) => kind.definedTargets !== undefined,
      );

      if (hasTargetKinds) {
        const frozenAppliedDisk = new Map<string, string | null>();
        for (const rec of this.records.values()) {
          frozenAppliedDisk.set(rec.diskPath, rec.text);
        }
        const plan = planSafeSave({
          diskSnapshot: this.saved(),
          pendingWrites,
          registry: this.authoring.registry,
          kindOf: (f) => kindOf(this.authoring, f),
        });
        if (plan.removedTargets.length > 0 || plan.addedTargets.length > 0) {
          if (plan.removedTargets.length > 0) {
            if (this.prepareCodeGuard) await this.prepareCodeGuard();
            const decision = this.checkTargetsRemovable(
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
          await this.executeSavePlan(plan, frozenAppliedDisk, {
            pendingWrites,
            removedFiles: [],
            actionLabel: "cannot save",
            ...(allowSupersededManaged !== undefined ? { allowSupersededManaged } : {}),
            checkOrphanPrefabOverrides: true,
          });
        } else {
          await this.writeSingleManagedFile(record, parsed, normalizedText, commitRecheck);
        }
      } else {
        await this.writeSingleManagedFile(record, parsed, normalizedText, commitRecheck);
      }

      // Sync ONLY `file` into the live session so visual views see the newly saved state without
      // touching any other unsaved visual documents.
      if (!dataEqual(this.content(file), parsed)) {
        this.session.run("document.write", this.writing(file, parsed), DISK);
      }
      const synced = this.content(file) ?? parsed;
      this.texts.set(synced, normalizedText);
      record.text = normalizedText;
      record.identity = this.project.identityOf(record.diskPath);
      record.disk = synced;
      record.theirs = synced;
      record.base = synced;
      record.issues = [];
      record.failure = undefined;
      record.step = this.session.history.at(-1)?.id ?? -1;
      this.known = null;

      // Retain `source` write ownership until explicit handoff / close, preserving any newer
      // monotonic `docVersion` that arrived while disk I/O was in flight.
      if (options?.ownerSessionId !== undefined) {
        const latestOwner = this.getManagedOwner(file);
        const nextDocVersion = Math.max(
          options.docVersion ?? 1,
          latestOwner.mode === "source" && latestOwner.ownerSessionId === options.ownerSessionId
            ? latestOwner.docVersion
            : 0,
        );
        this.managedOwners.set(file, {
          mode: "source",
          ownerSessionId: options.ownerSessionId,
          docVersion: nextDocVersion,
        });
      }

      return {
        file,
        normalizedText,
        baseHash:
          this.project.rawMetaOf(record.diskPath)?.rawSha256 ?? hashTextSha256(normalizedText),
      };
    });
  }

  private async writeSingleManagedFile(
    record: FileRecord,
    parsed: Content,
    normalizedText: string,
    beforeSwap?: () => Promise<void> | void,
  ): Promise<void> {
    try {
      if (normalizedText !== record.text) {
        await this.project.write(
          record.diskPath,
          normalizedText,
          record.text,
          beforeSwap ? { beforeSwap } : undefined,
        );
      } else if (beforeSwap) {
        await beforeSwap();
      }
    } catch (error) {
      if (error instanceof FileChangedError) {
        const latestText = readText(this.project, record.diskPath, "look");
        const cleanText = latestText !== null && !latestText.startsWith(UNREAD) ? latestText : null;
        throw new ManagedSourceConflictError(
          record.sessionPath,
          cleanText,
          cleanText === null ? null : hashTextSha256(cleanText),
        );
      }
      if (error instanceof UnreadableError) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: error.message,
          issues: [{ file: record.sessionPath, path: "", message: error.reason }],
        });
      }
      record.failure = messageOf(error);
      this.known = null;
      throw error;
    }
    this.texts.set(parsed, normalizedText);
    record.text = normalizedText;
    record.identity = readTextWithIdentity(this.project, record.diskPath).identity;
    record.disk = parsed;
    record.theirs = parsed;
    record.base = parsed;
    record.issues = [];
    record.failure = undefined;
    this.known = null;
  }

  /** Called when `state` may have changed for a reason other than a session event. */
  onDiskChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Writes every changed document, except those in conflict, for which it throws at the end. The disk is
   * read again first: the watcher may not have reported somebody else's change yet, or that a file can be read again.
   *
   * When defined content targets (table rows / source message keys) are added or removed, validates a
   * safe per-file write plan up front (single-file atomic replace, multi-file ordered/coexistence steps,
   * rejecting unbreakable cycles before writing any bytes) and re-verifies source hashes and all valid
   * potential referencing files against `appliedDisk` immediately before any deletion step.
   */
  save(): Promise<void> {
    return this.exclusive(async () => {
      const hasTargetKinds = (this.authoring.dataKinds ?? []).some(
        (kind) => kind.definedTargets !== undefined,
      );
      for (let isDone = false; !isDone;) {
        this.assertNoTransaction();
        const { state } = this;
        const asked = state.conflicts.map(({ file }) => file);
        const opened = this.closed.length > 0 || hasTargetKinds ? this.everyFile() : [];
        this.takeOver(this.read([...new Set([...state.unsaved, ...asked, ...opened])]));
        const { unsaved, conflicts } = this.state;
        const open = new Set(conflicts.map(({ file }) => file));
        const ready = unsaved.filter((file) => !open.has(file));

        if (ready.length > 0) {
          const pendingWrites = new Map<string, Content | undefined>();
          const removedFiles: string[] = [];
          for (const file of ready) {
            const content = this.content(file);
            pendingWrites.set(file, content);
            if (content === undefined) removedFiles.push(file);
          }
          this.assertNoLiveUncommittedReferences(pendingWrites, removedFiles);
          if (hasTargetKinds) {
            const frozenAppliedDisk = new Map<string, string | null>();
            for (const record of this.records.values()) {
              frozenAppliedDisk.set(record.diskPath, record.text);
            }
            const plan = planSafeSave({
              diskSnapshot: this.saved(),
              pendingWrites,
              registry: this.authoring.registry,
              kindOf: (file) => kindOf(this.authoring, file),
            });
            if (plan.removedTargets.length > 0 || plan.addedTargets.length > 0) {
              if (plan.removedTargets.length > 0) {
                if (this.prepareCodeGuard) await this.prepareCodeGuard();
                const decision = this.checkTargetsRemovable(
                  "cannot save",
                  plan.removedTargets,
                  plan.removedTargets,
                  this.allowedIncompleteTargets,
                );
                if (!decision.ok) {
                  throw new CommandError({
                    code: "NOT_ALLOWED",
                    message: decision.reason ?? "cannot save: target removal preconditions not met",
                    issues: decision.issues ?? [],
                  });
                }
              }
              await this.executeSavePlan(plan, frozenAppliedDisk, {
                pendingWrites,
                removedFiles,
                actionLabel: "cannot save",
              });
              const refused = unsaved.filter((file) => open.has(file));
              if (refused.length > 0) throw new NotSavedError(refused);
              return;
            }
          }
        }

        const targets = new Map<FileRecord, Content | undefined>();
        const plainPending = new Map<string, Content | undefined>();
        const plainRemoved: string[] = [];
        for (const file of ready) {
          const record = this.ensureRecord(file);
          this.agree(record, record.disk);
          const content = this.content(file);
          targets.set(record, content);
          plainPending.set(file, content);
          if (content === undefined) plainRemoved.push(file);
        }
        const errors: unknown[] = [];
        const plainBeforeSwap =
          ready.length > 0
            ? (targetFile: string) =>
                this.revalidateCommitCriticalSection(
                  plainPending,
                  plainRemoved,
                  [],
                  "cannot save",
                  undefined,
                  targetFile,
                )
            : undefined;
        isDone = await this.write(targets, errors, plainBeforeSwap);
        if (errors.length > 0) throw new AggregateError(errors, errors.map(String).join("\n"));
        const refused = unsaved.filter((file) => open.has(file));
        if (isDone && refused.length > 0) throw new NotSavedError(refused);
      }
    });
  }

  /**
   * Executes a pre-validated multi-step save plan inside the write lock, advancing `appliedDisk`
   * (frozen from the exact `this.records` used to build `plan`) after each step and re-checking
   * source hashes + all potential referencing files against `appliedDisk` immediately before the
   * atomic swap of any step that removes keys/rows.
   */
  private async executeSavePlan(
    plan: ReturnType<typeof planSafeSave>,
    appliedDisk: Map<string, string | null>,
    commitGuard?: {
      readonly pendingWrites: ReadonlyMap<string, Content | undefined>;
      readonly removedFiles: readonly string[];
      readonly actionLabel: string;
      readonly allowSupersededManaged?: {
        readonly file: string;
        readonly ownerSessionId: string;
        readonly savedVersion: number;
      };
      readonly checkOrphanPrefabOverrides?: boolean;
    },
  ): Promise<void> {
    const last = this.session.history.at(-1)?.id ?? -1;
    const steppedDiskPaths = new Set<string>();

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
      const record = this.ensureRecord(step.file);
      this.agree(record, record.disk);
      origMeta.set(step.file, {
        record,
        origDisk: record.disk,
        step: last,
      });
    }

    const verifyCodeGuardBeforeDeletion = (targets: readonly ContentTarget[]) => {
      if (!this.codeGuard) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message:
            "cannot complete deletion step: code reference coverage is unavailable (no LSP code guard attached)",
        });
      }
      const recheck = this.codeGuard.checkCodeReferences({
        targets,
        skipManagedFiles: true,
        allowIncompleteCoverageTargets: this.allowedIncompleteTargets,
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
      const nextText = known ? (this.texts.get(known) ?? this.serialize(step.file, known)) : null;

      const stepBeforeSwap = async () => {
        if (commitGuard?.allowSupersededManaged !== undefined) {
          const sup = commitGuard.allowSupersededManaged;
          const ownerNow = this.getManagedOwner(sup.file);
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

        if (step.isDeletion && plan.removedTargets.length > 0 && this.prepareCodeGuard) {
          await this.prepareCodeGuard();
        }
        if (step.isDeletion) {
          verifyCodeGuardBeforeDeletion(plan.removedTargets);
        }

        const effectivePending =
          commitGuard?.pendingWrites ??
          new Map<string, Content | undefined>([[step.file, step.content]]);
        const liveDisk = this.readLiveDiskSnapshotForCommit(effectivePending, {
          currentTargetFile: step.file,
          ...(step.isDeletion ? { expectedDiskTexts: appliedDisk } : {}),
          steppedDiskPaths,
          touchesRemovedOrPrefab: true,
        });

        if (commitGuard && (step.isDeletion || step.isFinal)) {
          this.assertNoLiveUncommittedReferences(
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
      };

      try {
        if (nextText !== expectedText) {
          await this.project.write(
            record.diskPath,
            nextText,
            expectedText,
            step.isDeletion || (commitGuard && step.isFinal)
              ? { beforeSwap: stepBeforeSwap }
              : undefined,
          );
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
        this.known = null;
        throw error;
      }

      appliedDisk.set(record.diskPath, nextText);
      steppedDiskPaths.add(record.diskPath);
      if (step.isFinal) {
        const fullChanges = changesBetween(
          step.file,
          this.isData(step.file),
          meta.origDisk,
          step.content,
        );
        const noteSaved = this.session.prepareSave(step.file, fullChanges);
        this.written(record, step.content, nextText, meta.step, fullChanges);
        noteSaved();
      } else {
        if (step.content && nextText !== null) this.texts.set(step.content, nextText);
        record.text = nextText;
        record.identity = nextText === null ? null : this.project.identityOf(record.diskPath);
        record.disk = step.content;
        record.issues = [];
        record.failure = undefined;
        this.known = null;
      }
    }
  }

  /**
   * Runs one command. Those that move files change the disk first, and the session only once all of that is done. What they do
   * comes from what is on disk, so that is read before they are asked.
   */
  run(name: string, input: unknown, source: Source): Promise<HistoryEntry | null> {
    return this.inTurn(
      this.step(FILE_COMMANDS.has(name), () => this.session.prepareRun(name, input, source)),
    );
  }

  /** Undoes the last step of `source`; like `run`. */
  undo(source: Source): Promise<HistoryEntry | null> {
    return this.travel("undo", source);
  }

  /** Redoes the next undone step of `source`; like `run`. */
  redo(source: Source): Promise<HistoryEntry | null> {
    return this.travel("redo", source);
  }

  private peekTravelEntry(kind: "undo" | "redo", source: Source): UndoStackEntry | undefined {
    const stack = this.undoStacks.get(source);
    return (kind === "undo" ? stack?.undo : stack?.redo)?.at(-1);
  }

  private currentPathForEntry(entry: HistoryEntry): Map<string, string> {
    const map = new Map<string, string>();
    for (const op of entry.ops) map.set(op.file, op.file);
    for (const later of this.session.history) {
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
  private guardExternalConflictsBeforeTravel(
    kind: "undo" | "redo",
    stackEntry: UndoStackEntry,
  ): void {
    const entry = this.session.history.find((item) => item.id === stackEntry.id);
    if (!entry) return;
    const pathMap = this.currentPathForEntry(entry);
    const affected = [...new Set(pathMap.values())];
    if (affected.length === 0) return;
    const changed = this.read(affected);
    if (changed.size > 0) {
      this.takeOver(changed);
      for (const listener of this.listeners) listener();
    }
    const conflicts = this.state.conflicts;
    if (conflicts.length === 0) return;
    const byFile = new Map(conflicts.map((conflict) => [conflict.file, conflict]));
    for (const op of entry.ops) {
      const currentFile = pathMap.get(op.file) ?? op.file;
      const record = this.bySession.get(currentFile);
      if (!record) continue;
      const conflict = byFile.get(currentFile);
      if (!conflict) continue;
      const seenExternalGen = Math.max(
        stackEntry.diskGen.get(record.id) ?? 0,
        record.resolvedExternalGen,
      );
      if (record.externalGen <= seenExternalGen) continue;
      const isData = this.isData(currentFile);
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

  private travel(kind: "undo" | "redo", source: Source): Promise<HistoryEntry | null> {
    return this.inTurn(
      Effect.suspend(() => {
        const stackEntry = this.peekTravelEntry(kind, source);
        if (stackEntry === undefined) return Effect.succeed(null);
        const touchesDisk = this.session.willTouchDisk(kind, source);
        return this.step(touchesDisk, () => {
          if (!touchesDisk && source !== DISK) {
            this.guardExternalConflictsBeforeTravel(kind, stackEntry);
          }
          return this.session.prepareTravel(kind, source);
        });
      }),
    );
  }

  /** Undoes one older step under the session lock. */
  undoStep(step: number, source: Source): Promise<HistoryEntry | null> {
    return this.inSession(() => {
      const entry = this.session.history.find((item) => item.id === step);
      if (entry) {
        this.assertNotSourceLocked([
          ...entry.ops.map((op) => op.file),
          ...entry.moves.flatMap((m) => [m.from, m.to]),
        ]);
      }
      return this.session.undoStep(step, source);
    });
  }

  /** Discards the top undo step of `source` under the session lock. */
  discardUndo(source: Source): Promise<void> {
    return this.inSession(() => {
      this.assertNoTransaction();
      const stack = this.undoStacks.get(source);
      if (!stack || stack.undo.length === 0) return;
      this.session.discardUndo(source);
      stack.undo.pop();
      this.historyRevision++;
    });
  }

  /** Forgets undo/redo state for `source` under the session lock. */
  dropSource(source: Source): void {
    this.session.dropSource(source);
    if (this.undoStacks.delete(source)) this.historyRevision++;
  }

  /**
   * Runs an in-memory session mutation (`begin`, `update`, `commit`, `bail`, `dropSource`) under the same lock as disk
   * operations. When a transaction ends with queued disk changes in `waiting`, takes them over before releasing the lock.
   */
  inSession<T>(action: () => T): Promise<T> {
    return this.inTurn(
      Effect.sync(() => {
        const out = action();
        if (!this.session.openTransaction && this.waiting.size > 0) this.drainWaitingSync();
        return out;
      }),
    );
  }

  /**
   * Replaces this session by another one, with no operation under way. If that cannot be opened, this one goes on. Otherwise it
   * has ended when `swap` begins, also if that fails: what still waits for it is not done.
   */
  replace<T>(open: () => Promise<T>, swap: (next: T) => Promise<void>): Promise<void> {
    return this.inTurn(
      Effect.tryPromise({
        try: async () => {
          const next = await open();
          this.hasEnded = true;
          await swap(next);
        },
        catch: (cause) => cause,
      }),
    );
  }

  /** Effect-native counterpart to `replace`, serialized under the same session lock without `Effect.runPromise`. */
  replaceEffect<T, E, R>(
    open: () => Effect.Effect<T, E, R>,
    swap: (next: T) => Effect.Effect<void, E, R>,
  ): Effect.Effect<void, E | SessionEndedError, R> {
    const turn = Effect.gen({ self: this }, function* () {
      if (this.hasEnded) return yield* Effect.fail(new SessionEndedError());
      const next = yield* open();
      this.hasEnded = true;
      yield* swap(next);
    });
    return this.lock.withPermit(turn);
  }

  private assertStepNotSourceLocked(step: PreparedStep): void {
    if (step.source === DISK) return;
    const touched = new Set<string>();
    for (const op of step.ops) touched.add(op.file);
    for (const m of step.moves) {
      touched.add(m.from);
      touched.add(m.to);
    }
    for (const m of step.diskMoves) {
      touched.add(this.sessionPathOf(m.from));
      touched.add(this.sessionPathOf(m.to));
    }
    for (const f of step.editorRefEdits.keys()) touched.add(f);
    for (const f of step.diskRefEdits.keys()) touched.add(f);
    this.assertNotSourceLocked(touched);
  }

  private step(
    touchesDisk: boolean,
    prepare: () => PreparedStep | null,
  ): Effect.Effect<HistoryEntry | null, unknown> {
    const ensureLiveGuard = this.prepareCodeGuard
      ? Effect.tryPromise({ try: () => this.prepareCodeGuard!(), catch: (cause) => cause })
      : Effect.void;
    if (!touchesDisk) {
      return Effect.andThen(
        ensureLiveGuard,
        Effect.sync(() => {
          this.assertNoTransaction();
          const prepared = prepare();
          if (!prepared) return null;
          this.assertStepNotSourceLocked(prepared);
          return prepared.commit();
        }),
      );
    }
    return Effect.andThen(ensureLiveGuard, this.stepOnDisk(prepare)).pipe(
      Effect.ensuring(this.notify),
    );
  }

  private readonly stepOnDisk = Effect.fnUntraced(
    { self: this },
    function* (prepare: () => PreparedStep | null) {
      this.assertNoTransaction();
      this.takeOver(this.read(this.everyFile()));
      const step = prepare();
      if (!step) return null;
      this.assertStepNotSourceLocked(step);
      const { versions, plannedWrites } = this.validateStepOnDisk(step);
      const tidy = yield* this.changeDisk(step, plannedWrites);

      for (const write of plannedWrites) this.landed(write);
      const entry = step.commit(versions);
      for (const { record } of plannedWrites) {
        const editor = this.content(record.sessionPath);
        if (editor !== undefined && dataEqual(editor, record.disk)) {
          if (record.text !== null) this.texts.set(editor, record.text);
          record.disk = editor;
          if (!this.conflictOf(record.sessionPath)) {
            record.base = editor;
            record.step = entry.id;
          }
        }
      }
      yield* tidy;
      return entry;
    },
  );

  /**
   * Moves the files and writes what names them, or leaves the disk as it was. The old files are kept until `tidy`, which the
   * result is, so nothing has to be written to take it all back. If the disk refuses that too, the error names what is left,
   * and the session knows what is in those files.
   */
  private readonly changeDisk = Effect.fnUntraced(
    { self: this },
    function* (step: Renaming, writes: readonly PlannedRenameWrite[]) {
      const moving = diskMoves(this.sessionDisk, step.diskMoves);
      const replaced: { readonly write: PlannedRenameWrite; readonly old: Replaced }[] = [];
      const discardAll = Effect.forEach(
        replaced,
        ({ old }) => Effect.tryPromise({ try: () => old.discard(), catch: (cause) => cause }),
        { discard: true },
      );
      const all = Effect.gen({ self: this }, function* () {
        yield* Effect.try({ try: () => moving.run(), catch: (cause) => cause });
        for (const write of writes) {
          const { record, postDiskPath, nextText, expectedText } = write;
          if (nextText === expectedText) continue;
          const old = yield* Effect.tryPromise({
            try: () => this.project.exchange(postDiskPath, nextText, expectedText),
            catch: (cause) => this.wrapRenameWriteError(record.sessionPath, cause),
          });
          replaced.push({ write, old });
        }
        // The step knows the documents as they were when it began, and each write has only looked at its own file, some
        // writes ago. From here to the history nothing waits.
        const changed = yield* Effect.try({
          try: () => [
            ...this.namingGone(step, writes),
            ...replaced
              .filter(({ old }) => !old.isUnchanged())
              .map(({ write }) => write.record.sessionPath),
          ],
          catch: (cause) => cause,
        });
        if (changed.length > 0) yield* Effect.fail(changedMeanwhile([...new Set(changed)]));
      });
      const takeBack = Effect.fnUntraced(
        { self: this },
        function* (cause: unknown) {
          const [, kept] = yield* Effect.partition(replaced.toReversed(), ({ write, old }) =>
            Effect.tryPromise({ try: () => old.restore(), catch: (why) => ({ write, why }) }),
          );
          // Before anybody looks into the files, which can fail too.
          const unmoved = moving.rollback();
          const left = kept.flatMap(({ write, why }): Kept[] => {
            if (!(why instanceof FileChangedError)) return [{ write, why, theirs: null }];
            const isThere = unmoved.some(({ issue }) => issue.file === write.postDiskPath);
            const theirs = this.withOldNames(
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
              if (theirs) this.takeRenamed(write.record, theirs);
              else this.landed(write);
            }
            this.takeOver(this.read(this.everyFile()));
            for (const { write, why } of left) write.record.failure = messageOf(why);
            this.known = null;
          }
          return yield* Effect.fail(stepFailure(cause, stuck));
        },
        Effect.ensuring(Effect.orDie(discardAll)),
      );
      yield* all.pipe(Effect.catch(takeBack));
      return Effect.andThen(
        discardAll,
        Effect.try({ try: () => moving.finish(), catch: (cause) => cause }),
      );
    },
  );

  /**
   * The documents on disk that name a file which the step takes away, in a place where the step leaves no such name, or that
   * cannot be read any more: somebody has saved them since it began, or made them. They are only looked at, so the session
   * knows of them what it knew.
   */
  private namingGone({ moves, diskMoves }: Renaming, writes: readonly PlannedRenameWrite[]) {
    const moved = [...moves, ...diskMoves];
    const arriving = new Set(moved.map(({ to }) => to));
    const gone = [...new Set(moved.map(({ from }) => from))].filter(
      (from) => !isStaged(from) && !arriving.has(from),
    );
    if (gone.length === 0) return [];
    const { sameName } = this.project;
    const onDisk = new Map(diskMoves.map(({ from, to }) => [from, to]));
    const inSession = new Map(moves.map(({ from, to }) => [from, to]));
    const planned = new Map(writes.map((write) => [write.record, write]));
    const records = new Map(
      [...this.records.values()].map((record) => [
        sameName(onDisk.get(record.diskPath) ?? record.diskPath),
        record,
      ]),
    );
    const placesIn = (file: string, content: Content | undefined) =>
      gone.flatMap((name) =>
        assetUses(this.users(file, content), name).map(({ path }) => `${name}\n${path}`),
      );
    return this.project
      .scan(suffixesOf(this.authoring))
      .files.filter((path) => this.isDocument(path))
      .flatMap((path) => {
        const record = records.get(sameName(path));
        const write = record && planned.get(record);
        const text = readText(this.project, path, "look");
        const known = write ? write.nextText : (record?.text ?? null);
        if (text === null || text === known) return [];
        // Nobody knows what one names that cannot be read any more.
        if (text.startsWith(UNREAD)) return [record?.sessionPath ?? path];
        const file = record ? (inSession.get(record.sessionPath) ?? record.sessionPath) : path;
        const { disk, issues } = this.parse(file, text);
        // One that is not valid may name it anywhere.
        if (issues.length > 0) {
          const { assetsDir } = this;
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
  private withOldNames(
    { moves, diskMoves }: Renaming,
    { record }: PlannedRenameWrite,
    diskPath: string,
  ): TheirsRenamed | null | undefined {
    const file = record.sessionPath;
    const text = readText(this.project, diskPath);
    if (text === null) return undefined;
    const { disk, issues } = this.parse(file, text);
    if (!disk || issues.length > 0) return null;
    const back = new Map(
      [...moves, ...diskMoves]
        .filter(({ from, to }) => !isStaged(from) && !isStaged(to))
        .map(({ from, to }) => [to, { from: to, to: from }]),
    );
    const users = this.users(file, disk);
    const { edits: found, stranded } = findRefEdits(users, file, [...back.values()]);
    const wasThere = (edit: RefEdit) =>
      record.disk !== undefined &&
      checkRefEdits(record.disk, [edit], this.assetsDir, file).length === 0;
    const edits = found.filter((edit) => !wasThere(edit));
    if (edits.length === 0) return undefined;
    const renamed = stranded.length > 0 ? null : applyRefEdits(users, file, disk, edits);
    if (!renamed || renamed instanceof DocumentError) return null;
    return {
      renamed,
      theirs: { edits: invertRefEdits(edits, this.assetsDir), nextDisk: disk, nextText: text },
    };
  }

  /**
   * Takes over what somebody else wrote into a file whose names were taken back, as if they had written the names that the
   * files have again. What is on disk says otherwise, so the file is one to save.
   */
  private takeRenamed(record: FileRecord, { renamed, theirs }: TheirsRenamed): void {
    const changed = new Map([[record.id, this.openIn(record)]]);
    this.take(record, this.serialize(record.sessionPath, renamed));
    this.takeOver(changed);
    this.landed({ record, ...theirs });
  }

  /** A planned write is on disk, or what is there differs from what the session has taken over by these edits. */
  private landed({ record, edits, nextDisk, nextText }: Landed): void {
    const { disk, base } = record;
    const isSettled = base === disk;
    this.texts.set(nextDisk, nextText);
    record.text = nextText;
    record.disk = nextDisk;
    if (isSettled) record.base = nextDisk;
    else if (base !== undefined && !isUnreadable(base)) {
      record.base = partAfterEdits(base, [], edits, this.assetsDir) as Content;
    }
    record.issues = [];
    record.failure = undefined;
    if (isSettled) record.gone = undefined;
    this.known = null;
    this.transformBack(record, edits);
  }

  private validateStepOnDisk(step: PreparedStep): {
    readonly versions: ReadonlyMap<string, string>;
    readonly plannedWrites: readonly PlannedRenameWrite[];
  } {
    const {
      kind,
      moves,
      diskMoves,
      editorRefEdits,
      diskRefEdits,
      diskContents,
      knownVersions,
      goals,
    } = step;
    const versions = readVersions(this.sessionDisk, diskMoves, knownVersions);

    const owned = diskMoves.flatMap(({ from }) => {
      const message =
        this.sessionDisk.ownerOf?.(from) ?? this.sessionDisk.ownerOf?.(this.sessionPathOf(from));
      return message === undefined ? [] : [{ file: from, path: "", message }];
    });
    if (owned.length > 0) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot rename ${owned.map(({ file, message }) => `${file}: ${message}`).join("; ")}`,
        issues: owned,
      });
    }
    const taken = diskMoves.filter(({ from, to }) => this.sessionDisk.isOther(from, to));
    if (taken.length > 0) {
      throw new CommandError({
        code: "TARGET_EXISTS",
        message: `there already is ${taken.map(({ to }) => to).join(", ")}`,
        issues: taken.map(({ to }) => ({ file: to, path: "", message: "exists already" })),
      });
    }
    for (const { from, to } of diskMoves) {
      this.project.assertMoveFoldersWritable(from, to);
    }

    const code = kind === "commit" ? "NOT_ALLOWED" : "CONFLICT";
    const movingSessionPaths = new Set<string>([
      ...moves.map(({ from }) => from),
      ...diskMoves
        .filter(({ from, to }) => !isStaged(from) && !isStaged(to))
        .map(({ from }) => this.sessionPathOf(from)),
    ]);
    for (const sessionFrom of movingSessionPaths) {
      const record = this.bySession.get(sessionFrom);
      if (!record) continue;
      if (record.issues.length > 0) {
        throw new CommandError({
          code,
          message: `${sessionFrom} is not valid on disk`,
          issues: record.issues,
        });
      }
      const conflict = this.conflictOf(sessionFrom);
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
        [...moves, ...diskMoves]
          .filter(({ from, to }) => !isStaged(from) && !isStaged(to))
          .map(({ from }) => from),
      ),
    ];

    const referencing = new Set<string>();
    for (const postFile of editorRefEdits.keys()) referencing.add(preOf(postFile));
    for (const postFile of diskRefEdits.keys()) referencing.add(preOf(postFile));
    if (movedFromPaths.length > 0) {
      for (const record of this.records.values()) {
        if (record.issues.length === 0) continue;
        const text = record.text;
        const mentions =
          text !== null &&
          !text.startsWith(UNREAD) &&
          movedFromPaths.some(
            (from) =>
              codeUses([{ file: record.sessionPath, text }], from, {
                assetsDir: this.assetsDir,
                isFolder: false,
              }).length > 0,
          );
        const baseMentions =
          record.base !== undefined &&
          !isUnreadable(record.base) &&
          findRefEdits(this.users(record.sessionPath, record.base), record.sessionPath, moves).edits
            .length > 0;
        if (mentions || baseMentions) referencing.add(record.sessionPath);
      }
    }

    const diskTargetOf = new Map(diskMoves.map(({ from, to }) => [from, to]));
    const plannedWrites: PlannedRenameWrite[] = [];
    for (const preFile of referencing) {
      const record = this.bySession.get(preFile);
      if (record && record.issues.length > 0) {
        throw new CommandError({
          code,
          message: `${preFile} is not valid on disk`,
          issues: record.issues,
        });
      }
      const conflict = this.conflictOf(preFile);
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
      const mismatch = checkRefEdits(record.disk, edits, this.assetsDir, preFile);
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
          : applyRefEdits(this.users(preFile, record.disk), preFile, record.disk, edits);
      if (computed instanceof DocumentError) {
        throw new CommandError({
          code,
          message: `${preFile} ${computed.message}`,
          issues: computed.issues,
        });
      }
      this.project.assertWritable(record.diskPath, preFile);
      const nextDisk =
        record.theirs && dataEqual(computed, record.theirs) ? record.theirs : computed;
      const nextText = this.texts.get(nextDisk) ?? this.serialize(postFile, nextDisk);
      plannedWrites.push({
        record,
        postDiskPath: diskTargetOf.get(record.diskPath) ?? record.diskPath,
        edits,
        nextDisk,
        nextText,
        expectedText: record.text,
      });
    }
    if (goals) this.assertNamedAfter(step, goals, plannedWrites);
    return { versions, plannedWrites };
  }

  /**
   * Undo and redo of a rename take a name away. An unsaved file can still have that on disk, where the step has not put it:
   * then it has to be saved first. What named the file before the step, in the editor or on disk, when it was not there either,
   * may do so again.
   */
  private assertNamedAfter(
    { moves, diskMoves }: PreparedStep,
    goals: readonly Files[],
    plannedWrites: readonly PlannedRenameWrite[],
  ): void {
    const renaming = [...moves, ...diskMoves].filter(
      ({ from, to }) => !isStaged(from) && !isStaged(to),
    );
    const arriving = new Set(renaming.map(({ to }) => to));
    const gone = new Set(renaming.map(({ from }) => from).filter((from) => !arriving.has(from)));
    if (gone.size === 0) return;
    const next = new Map(plannedWrites.map(({ record, nextDisk }) => [record, nextDisk]));
    const { registry, kindOf } = this.session;
    const { assetsDir } = this;
    const after = new Map(moves.map(({ from, to }) => [from, to]));
    const issues = [...this.records.values()].flatMap((record): DocumentIssue[] => {
      const { sessionPath: file, disk } = record;
      if (!disk || record.issues.length > 0 || !this.isUnsaved(file)) return [];
      const users = this.users(after.get(file) ?? file, next.get(record) ?? disk);
      return [...gone].flatMap((name) => {
        const uses = assetUses(users, name);
        if (uses.length === 0) return [];
        const before = goals.flatMap((goal) =>
          assetUses({ ...goal, registry, kindOf, assetsDir }, name),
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

  private wrapRenameWriteError(file: string, cause: unknown): CommandError {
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

  private everyFile(): string[] {
    const { files, closed } = this.project.scan(suffixesOf(this.authoring));
    this.closed = closed;
    this.known = null;
    return [
      ...new Set([
        ...files.filter((file) => this.isDocument(file)),
        ...[...this.records.values()].flatMap((r) => [r.sessionPath, r.diskPath]),
      ]),
    ];
  }

  /**
   * Takes over files that may have changed on disk. Other paths are ignored, except folders, which stand for
   * everything in them, and "", which stands for the whole project.
   */
  filesChanged(paths: Iterable<string>): Promise<void> {
    const changed = [...paths];
    const files = changed.filter((path) => this.isDocument(path));
    const folders = changed.some((path) => this.isFolder(path));
    if (files.length === 0 && !folders) return Promise.resolve();
    return this.exclusive(async () => {
      const all = folders ? this.everyFile() : files;
      // What a drag changed is not an unsaved edit yet: it may still be cancelled.
      if (this.session.openTransaction) for (const file of all) this.waiting.add(file);
      else this.takeOver(this.read(all));
    });
  }

  /** Also one that is gone, if something in it is known. */
  private isFolder(path: string): boolean {
    if (path === "") return true;
    const { sameName } = this.project;
    const folder = sameName(`${path}/`);
    const isInside = (file: string) => sameName(file).startsWith(folder);
    const known = [
      ...[...this.records.values()].flatMap((r) => [r.sessionPath, r.diskPath]),
      ...this.closed,
    ];
    return known.some(isInside) || this.project.isFolder(path);
  }

  private drainWaitingSync(): void {
    const pending = [...this.waiting];
    if (pending.length === 0) return;
    const files = pending.filter((path) => this.isDocument(path));
    const folders = pending.some((path) => this.isFolder(path));
    if (files.length === 0 && !folders) {
      this.waiting.clear();
      return;
    }
    const all = folders ? this.everyFile() : files;
    this.takeOver(this.read(all));
    for (const listener of this.listeners) listener();
  }

  /**
   * `disk` drops the unsaved edits, as a step that `source` can undo; `editor` lets the next save overwrite the file.
   * `seen` is the version that the person saw. Throws an `OutdatedError` if either side is another one by now.
   */
  resolveConflict(file: string, keep: Side, seen: string, source: Source): Promise<void> {
    return this.deciding(file, () => {
      this.assertNotSourceLocked([file]);
      const conflict = this.conflictOf(file);
      if (conflict?.version !== seen) throw new OutdatedError(file);
      if (!conflict.answers.includes(keep)) {
        const { message } = new DocumentError({ issues: conflict.issues });
        throw new CommandError({
          code: "INVALID_DOCUMENT",
          message: `${file}: ${message}`,
          issues: conflict.issues,
        });
      }
      const record = this.bySession.get(file);
      if (!record) throw new OutdatedError(file);
      if (keep === "editor") {
        this.agree(record, record.disk);
        record.resolvedExternalGen = record.externalGen;
        return;
      }
      this.resolvingFile = file;
      try {
        this.session.run("document.write", this.writing(file, record.disk), source);
        record.resolvedExternalGen = record.externalGen;
      } finally {
        this.resolvingFile = null;
      }
    });
  }

  /**
   * Decides places of a merged file. `disk` is a step that `source` can undo. Throws an `OutdatedError` if a value is not what
   * the person saw any more.
   */
  resolvePlaces(
    file: string,
    keep: Side,
    seen: readonly ConflictPlace[],
    source: Source,
  ): Promise<void> {
    return this.deciding(file, () => {
      this.assertNotSourceLocked([file]);
      const record = this.bySession.get(file);
      const editor = this.content(file);
      const question = record ? this.question(record, editor) : null;
      const isChosen = (place: ConflictPlace) => seen.some((other) => samePlace(place, other));
      const chosen = question?.places.filter(isChosen) ?? [];
      if (!record || !question || !editor || !record.disk || chosen.length !== seen.length) {
        throw new OutdatedError(file);
      }
      if (keep === "editor") {
        const places = question.places.filter((place) => !isChosen(place));
        this.agree(record, this.settle(record, places.length > 0 ? { ...question, places } : null));
        if (places.length === 0) record.resolvedExternalGen = record.externalGen;
        return;
      }
      const paths = chosen.map(({ path }) => path);
      const next = withValues(this.mergeMode(file), editor, record.disk, paths);
      if (!this.isSound(file, next, [editor, record.disk], this.session.documents)) {
        throw new CommandError({
          code: "INVALID_DOCUMENT",
          message: `${file}: needs more of what is on disk`,
        });
      }
      this.resolvingFile = file;
      try {
        this.session.run("document.write", this.writing(file, next), source);
        if (this.conflictOf(file) === null) record.resolvedExternalGen = record.externalGen;
      } finally {
        this.resolvingFile = null;
      }
    });
  }

  /**
   * The watcher may not have reported a change yet that makes the decision another one. What is new is taken over after it,
   * also if it was refused.
   */
  private deciding(file: string, decide: () => void): Promise<void> {
    return this.exclusive(async () => {
      this.assertNoTransaction();
      const changed = this.read([file]);
      try {
        decide();
      } finally {
        this.takeOver(changed);
      }
    });
  }

  /**
   * Writes these files at their actual on-disk spelling. Whatever happens in the session meanwhile belongs to the next save.
   * Returns false if somebody else has written one of them since it was read: it is left as it is.
   */
  private async write(
    contents: ReadonlyMap<FileRecord, Content | undefined>,
    errors: unknown[] = [],
    beforeSwap?: (sessionPath: string) => Promise<void> | void,
  ): Promise<boolean> {
    const last = this.session.history.at(-1)?.id ?? -1;
    const work = [...contents].map(([record, content]) => {
      const { text: expected, theirs, step, sessionPath, diskPath } = record;
      const known = theirs && dataEqual(content, theirs) ? theirs : content;
      const text = known ? (this.texts.get(known) ?? this.serialize(sessionPath, known)) : null;
      const isOurs = content === this.content(sessionPath);
      const changes = changesBetween(sessionPath, this.isData(sessionPath), record.disk, content);
      return {
        record,
        path: diskPath,
        content,
        text,
        expected,
        step: isOurs ? last : step,
        changes,
        noteSaved: this.session.prepareSave(sessionPath, changes),
      };
    });
    let isDone = true;
    for (const { record, path, content, text, expected, step, changes, noteSaved } of work) {
      const runBeforeSwap = beforeSwap ? () => beforeSwap(record.sessionPath) : undefined;
      try {
        if (text !== expected) {
          await this.project.write(
            path,
            text,
            expected,
            runBeforeSwap ? { beforeSwap: runBeforeSwap } : undefined,
          );
        } else if (runBeforeSwap) {
          await runBeforeSwap();
        }
      } catch (error) {
        const isOther = error instanceof FileChangedError || error instanceof UnreadableError;
        if (isOther) isDone = false;
        else {
          errors.push(error);
          record.failure = messageOf(error);
          this.known = null;
        }
        continue;
      }
      this.written(record, content, text, step, changes);
      noteSaved();
    }
    return isDone;
  }

  /** The same has changed in `base` as on disk: what else is open there stays open, also if it has only been since. */
  private written(
    record: FileRecord,
    disk: Content | undefined,
    text: string | null,
    step: number,
    changes: readonly DocumentOp[],
  ): void {
    const file = record.sessionPath;
    const isData = this.isData(file);
    const beforeDisk = record.disk;
    const beforeBase = record.base;
    const isSettled = beforeBase === beforeDisk || dataEqual(this.content(file), disk);
    const base = isSettled ? disk : withWritten(isData, beforeBase, disk, changes);
    if (disk && text !== null) this.texts.set(disk, text);
    record.text = text;
    record.identity = text === null ? null : this.project.identityOf(record.diskPath);
    record.disk = disk;
    record.base = base;
    record.step = step;
    record.issues = [];
    record.failure = undefined;
    if (isSettled) record.gone = undefined;
    if (text === null) record.diskPath = record.sessionPath;
    this.known = null;
    this.forget(record, changes);
    this.syncVisualOwnership([file]);
  }

  /** What was there before these changes is not on disk any more, so no undo can ask about it. */
  private forget(record: FileRecord, changes: readonly DocumentOp[]): void {
    if (changes.length === 0) return;
    const isData = this.isData(record.sessionPath);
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

  /** Input of `document.write`. Data files pass their canonical `DataRoot` directly (never `JSON.parse(csv)`). */
  private writing(file: string, content: Content | undefined) {
    if (this.isData(file)) return { file, document: (content ?? null) as JsonValue };
    return { file, document: content ? JSON.parse(this.serialize(file, content)) : null };
  }

  private serialize(file: string, document: Content): string {
    const kind = kindOf(this.authoring, file);
    if (kind) return kind.serialize(document);
    return serializeDocument(document as SourceDocument, file, this.authoring.registry);
  }

  /** The versions on disk that are valid. */
  private saved() {
    const valid = [...this.records.values()].filter(({ issues }) => issues.length === 0);
    const of = <T>(isData: boolean) =>
      new Map(
        valid.flatMap(({ sessionPath, disk }) =>
          disk && this.isData(sessionPath) === isData ? [[sessionPath, disk as T] as const] : [],
        ),
      );
    return { documents: of<SourceDocument>(false), data: of<DataRoot>(true) };
  }

  private users(file: string, content: Content | undefined) {
    const { registry, kindOf } = this.session;
    const isData = this.isData(file);
    return {
      documents: new Map(isData || !content ? [] : [[file, content as SourceDocument]]),
      data: new Map(isData && content ? [[file, content as DataRoot]] : []),
      registry,
      kindOf,
      assetsDir: this.assetsDir,
    };
  }

  /** Updates identities for moved documents. */
  private rename(moves: readonly FileMove[], diskMoves: readonly FileMove[]): void {
    const after = new Map(moves.map(({ from, to }) => [from, to]));
    const diskAfter = new Map(diskMoves.map(({ from, to }) => [from, to]));
    for (const record of this.records.values()) {
      const nextDiskPath = diskAfter.get(record.diskPath);
      if (nextDiskPath !== undefined) record.diskPath = nextDiskPath;
    }
    const movedRecords: { record: FileRecord; to: string }[] = [];
    for (const { from, to } of moves) {
      const record = this.bySession.get(from);
      if (record) movedRecords.push({ record, to });
    }
    for (const { record } of movedRecords) this.bySession.delete(record.sessionPath);
    for (const { record, to } of movedRecords) {
      record.sessionPath = to;
      this.bySession.set(to, record);
    }
    this.waiting = new Set(
      [...this.waiting].map((file) => after.get(file) ?? diskAfter.get(file) ?? file),
    );
  }

  /** Maps `back` along reference edits on disk. */
  private transformBack(record: FileRecord, edits: readonly RefEdit[]): void {
    for (const [step, back] of this.back) {
      const changes = back.get(record.id);
      if (!changes) continue;
      const renamed = changes.map((change) => {
        const path = pathAfterEdits(change.path, edits, this.assetsDir);
        const after = partAfterEdits(change.after, change.path, edits, this.assetsDir);
        if (dataEqual(path, change.path) && dataEqual(after, change.after)) return change;
        return { ...change, path, after };
      });
      this.back.set(step, new Map(back).set(record.id, renamed));
    }
  }

  private assertNoTransaction(): void {
    const open = this.session.openTransaction;
    if (!open) return;
    const message = `"${open.label}" by ${open.source} is still in progress`;
    throw new CommandError({ code: "TRANSACTION_OPEN", message });
  }

  private readonly notify = Effect.sync(() => {
    for (const listener of this.listeners) listener();
  });

  /** For what may change `state` without a session event. */
  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    return this.inTurn(
      Effect.tryPromise({ try: action, catch: (cause) => cause }).pipe(
        Effect.ensuring(this.notify),
      ),
    );
  }

  private inTurn<T>(effect: Effect.Effect<T, unknown>): Promise<T> {
    const turn = Effect.suspend(() =>
      this.hasEnded ? Effect.fail(new SessionEndedError()) : effect,
    );
    return Effect.runPromise(this.lock.withPermit(turn));
  }

  /**
   * Looks at the disk again. Updates observed `diskPath` spelling (including sibling/nested records when a folder
   * changed case outside) and reads changed texts into the same file identities.
   */
  private read(paths: readonly string[]): Changed {
    const changed = new Map<FileId, readonly Path[]>();
    const targets = new Map<FileId, FileRecord>();
    const renamedFolders = new Set<string>();
    const { sameName } = this.project;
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
      const record = this.resolveRecord(path);
      if (record) targets.set(record.id, record);
    }
    for (const record of targets.values()) {
      const before = record.diskPath;
      const spelled = safeSpelling(this.project, before);
      if (spelled !== before) noteSpelling(record, before, spelled);
      this.waiting.delete(record.sessionPath);
      this.waiting.delete(record.diskPath);
      const text = readText(this.project, record.diskPath);
      record.identity = this.project.identityOf(record.diskPath);
      if (text === record.text) continue;
      changed.set(record.id, this.openIn(record));
      record.failure = undefined;
      record.externalGen++;
      this.take(record, text);
    }
    // Propagate observed folder case changes to every tracked record inside those folders (including nested ones).
    if (renamedFolders.size > 0) {
      for (const record of this.records.values()) {
        if (targets.has(record.id)) continue;
        const folded = sameName(record.diskPath);
        if (![...renamedFolders].some((prefix) => folded.startsWith(prefix))) continue;
        const spelled = safeSpelling(this.project, record.diskPath);
        if (spelled !== record.diskPath) record.diskPath = spelled;
      }
    }
    return changed;
  }

  /** Also if the question is about the whole file. Nothing of one that was deleted or not valid can be told apart. */
  private openIn(record: FileRecord): readonly Path[] {
    const { base, disk } = record;
    const editor = this.content(record.sessionPath);
    if (this.question(record, editor)?.reason !== "changed" || !base || !editor || !disk) {
      return [];
    }
    return isUnreadable(base)
      ? []
      : openPlaces(record.sessionPath, this.mergeMode(record.sessionPath), { base, editor, disk });
  }

  /** Incorporates a newly read disk text into `record`. */
  private take(record: FileRecord, text: string | null): void {
    const file = record.sessionPath;
    const { disk, theirs, issues } = this.parse(file, text);
    this.known = null;
    const gone =
      disk !== undefined && issues.length === 0 ? this.newlyMovedNames(record, disk) : undefined;
    record.text = text;
    record.identity = text === null ? null : this.project.identityOf(record.diskPath);
    record.disk = disk;
    record.theirs = theirs;
    record.issues = issues;
    record.gone = gone;
  }

  private newlyMovedNames(record: FileRecord, nextDisk: Content): ReadonlySet<string> {
    const file = record.sessionPath;
    const named = (content: Content | undefined) =>
      content ? this.session.namesOfMoved(file, content).map(({ message }) => message) : [];
    const known = new Set(record.issues.length > 0 ? [] : named(record.disk));
    const gone = named(nextDisk).filter((name) => !known.has(name) || record.gone?.has(name));
    return new Set(gone);
  }

  private parse(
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
      disk = parseText(this.authoring, file, text);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      issues = error.issues;
    }
    this.texts.set(disk, text);
    return { disk, theirs: disk, issues };
  }

  /** Takes over what only the disk has changed. Never rewrites references on behalf of outside renames. */
  private takeOver(changed: Changed): void {
    if (changed.size === 0) return;
    const invalidIds = this.state.conflicts
      .filter(({ reason }) => reason === "invalid")
      .map(({ file }) => this.bySession.get(file)?.id)
      .filter((id): id is FileId => id !== undefined);
    const ids = [...new Set([...changed.keys(), ...invalidIds])];
    for (const id of ids) {
      const record = this.records.get(id);
      if (record && record.issues.length > 0) this.take(record, record.text);
    }
    const { merged, around } = this.together(ids, changed);
    const before = new Map(ids.map((id) => [id, this.records.get(id)?.base]));
    const writes = ids.flatMap((id) => {
      const record = this.records.get(id);
      if (!record) return [];
      const file = record.sessionPath;
      const editor = this.content(file);
      const next = merged.has(id) ? merged.get(id) : editor;
      const question = this.question(record, next, around);
      // Either all that nobody disagrees about, or nothing.
      if (question && question.places.length === 0) return [];
      record.base = this.settle(record, question);
      this.known = null;
      return dataEqual(next, editor) ? [] : [this.writing(file, next)];
    });
    if (writes.length > 0) {
      const transaction = this.session.begin(DISK, "document.write");
      try {
        const refused = inAnyOrder(writes, (input) => transaction.run("document.write", input));
        for (const { file } of refused.keys()) {
          const record = this.bySession.get(file);
          if (record) record.base = before.get(record.id);
        }
        transaction.commit();
      } catch (error) {
        if (transaction.open) transaction.bail();
        throw error;
      }
    }
    for (const id of ids) {
      const record = this.records.get(id);
      if (!record) continue;
      this.remember(record, before.get(id));
      const editor = this.content(record.sessionPath);
      if (!this.isOnDisk(record)) continue;
      if (editor && record.text !== null) this.texts.set(editor, record.text);
      record.step = this.session.history.at(-1)?.id ?? -1;
    }
  }

  /**
   * What the editor gets of these files, and the scenes and prefabs with it. A file is left out if it does not fit to the
   * others then, and those are looked at again without it.
   */
  private together(ids: readonly FileId[], changed: Changed) {
    const merged = new Map<FileId, Content | undefined>();
    for (const id of ids) {
      const record = this.records.get(id);
      if (!record) continue;
      const { base, disk, issues, sessionPath: file } = record;
      const editor = this.content(file);
      const asked = changed.get(id) ?? [];
      if (issues.length > 0) continue;
      if (asked.length === 0 && dataEqual(editor, base)) merged.set(id, disk);
      else if (base && editor && disk && !isUnreadable(base)) {
        merged.set(id, merge(file, this.mergeMode(file), { base, editor, disk }, asked));
      }
    }
    for (;;) {
      const around = this.documentsWith(merged);
      const wrong = [...merged].filter(([id, next]) => {
        const record = this.records.get(id);
        if (!record || !next) return false;
        const sides = [this.content(record.sessionPath), record.disk].filter((side) => !!side);
        return !this.isSound(record.sessionPath, next, sides, around);
      });
      if (wrong.length === 0) return { merged, around };
      for (const [id] of wrong) merged.delete(id);
    }
  }

  /** Without those that contain themselves. */
  private documentsWith(merged: ReadonlyMap<FileId, Content | undefined>): DocumentSet {
    let all: DocumentSet = this.session.documents;
    for (const [id, content] of merged) {
      const record = this.records.get(id);
      if (!record || this.isData(record.sessionPath)) continue;
      const file = record.sessionPath;
      const next = new Map(all);
      if (content) next.set(file, content as SourceDocument);
      else next.delete(file);
      try {
        if (content) resolveDocument(next, this.authoring.registry, file);
        all = next;
      } catch (error) {
        if (!(error instanceof DocumentError)) throw error;
      }
    }
    return all;
  }

  /** Why the version on disk cannot be taken, apart from what is wrong in the session too. */
  private errorsOf(
    record: FileRecord,
    disk: Content,
    editor: Content | undefined,
    around: DocumentSet,
  ): readonly DocumentIssue[] {
    const file = record.sessionPath;
    const stale = new Set(
      editor && this.session.namesOfMoved(file, editor).map(({ message }) => message),
    );
    const { gone } = record;
    const moved = gone?.size
      ? this.session
          .namesOfMoved(file, disk)
          .filter(({ message }) => gone.has(message) && !stale.has(message))
      : [];
    if (this.isData(file)) return moved;
    const known = new Set(editor && this.problems(file, editor, around).map(nameOf));
    try {
      const errors = this.problems(file, disk, around).filter(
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
  private problems(file: string, content: Content, around: DocumentSet): readonly Diagnostic[] {
    const documents = new Map(around).set(file, content as SourceDocument);
    const { registry } = this.authoring;
    const { session } = this;
    const last =
      this.resolved.get(content) ??
      (session.documents.has(file) ? session.resolve(file) : undefined);
    const resolved = resolveDocument(documents, registry, file, last);
    this.resolved.set(content, resolved);
    return resolved.diagnostics
      .filter((d) => d.file === file)
      .filter((d) => d.severity === "error" || /^(?:orphan|dangling)-/.test(d.code));
  }

  /**
   * It is valid and has no problem that neither side has: an entity that only one of them deleted, for example, while the
   * other one refers to it or has put something below it.
   */
  private isSound(
    file: string,
    content: Content,
    sides: readonly Content[],
    around: DocumentSet,
  ): boolean {
    const { registry } = this.authoring;
    const kind = kindOf(this.authoring, file);
    try {
      if (kind) {
        kind.normalize(content, file);
        return true;
      }
      const known = new Set(sides.flatMap((side) => this.problems(file, side, around).map(nameOf)));
      return this.problems(file, normalizeDocument(content, file, registry), around).every(
        (problem) => known.has(nameOf(problem)),
      );
    } catch (error) {
      if (error instanceof DocumentError) return false;
      throw error;
    }
  }
}
