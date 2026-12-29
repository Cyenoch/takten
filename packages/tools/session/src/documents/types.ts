import {
  CommandError,
  dataEqual,
  editingRegistry,
  findDataKind,
  getData,
  parseData,
  type ContentTarget,
  type ContentTargetGuard,
  type DataKind,
  type DataRoot,
  type DataSet,
  type DataValue,
  type DocumentOp,
  type EditSession,
  type PreparedStep,
  type ProjectDisk,
  type RefEdit,
  type Source,
} from "@takten/commands";
import {
  DocumentError,
  parseDocument,
  PREFAB_SUFFIX,
  SCENE_SUFFIX,
  serializeDocument,
  type Diagnostic,
  type DocumentIssue,
  type JsonValue,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";
import type { FileIdentity } from "@takten/tools-host";
import type { ProjectLspService } from "@takten/tools-host/lsp";

import type { CodeReferenceGuard } from "../contentReferences";
import {
  OutsideProjectError,
  type DocumentRead,
  type ProjectFiles,
  UnreadableError,
} from "../files";
import type { ManagedEditOwner } from "../managedOwner";
import type { Content, MergeMode, Path } from "../merge";
import type { ProjectAuthoring } from "../registry";

/** These disk conflicts also hold back other files in the same atomic edits. */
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

/** Why a file has to stay and keep its name; undefined if it does not. Asked at every rename and delete. */
export type OwnerOf = (file: string) => string | undefined;

export const DEFAULT_MAX_UNDO_DEPTH = 100;

export interface ProjectDocumentsOptions {
  readonly source?: "disk" | "session";
  /** A deliberate disk view alongside a live owner is for inspection only. */
  readonly readOnly?: boolean;
  readonly getLiveSourceBuffers?: () => ReadonlyMap<
    string,
    {
      readonly text: string;
      readonly baseHash: string;
      readonly version: number;
      readonly ownerSessionId: string;
    }
  >;
  /** Synchronous code-reference coverage and disk-freshness guard for destructive key/row removals. */
  readonly codeGuard?: CodeReferenceGuard;
  /** Optional async pre-hook invoked before destructive target checks so `ProjectLsp` can scan dirty live TS overlays. */
  readonly prepareCodeGuard?: () => Promise<void>;
  /** Active managed buffers include clean tabs that still own a source lock. */
  readonly getLiveManagedBuffers?: ProjectLspService["activeManagedBuffers"];
  /** Maximum undo steps retained per client source (default 100). */
  readonly maxUndoDepth?: number;
}

export type FileId = number;

/** With more, nobody would decide them one by one. */
export const MAX_PLACES = 100;
export const areSeparate = (places: readonly Path[]) =>
  places.length <= MAX_PLACES && places.every((path) => path.length > 0);
export const DISK: Source = "file:disk";

/**
 * Stable identity for one tracked file. `sessionPath` is the path in `EditSession`; `diskPath` is the observed on-disk
 * spelling (which can differ in case after an outside case-only rename).
 */
export interface FileRecord {
  readonly id: FileId;
  /** History steps whose effect on this file differs from the last saved state. */
  readonly pending: Map<number, Source>;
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
  /** Paths that `text` named after they moved away, compared by the project disk's rules. */
  gone: ReadonlySet<string> | undefined;
  /** Physical `(dev, ino)` identity observed on disk when last read or written. */
  identity?: FileIdentity | null;
  /** A previous observation, reusable only after checking the open descriptor again. */
  diskRead?: DocumentRead;
  /** Monotonically incremented each time `read()` observes a new external disk state for this file. */
  externalGen: number;
  /** Highest `externalGen` explicitly acknowledged by `resolveConflict` / `resolvePlaces`. */
  resolvedExternalGen: number;
}

/** Pre-validated disk reference write for one file during an atomic rename/undo/redo step. */
export interface PlannedRenameWrite {
  readonly record: FileRecord;
  readonly postDiskPath: string;
  readonly edits: readonly RefEdit[];
  readonly nextDisk: Content;
  readonly nextText: string;
  readonly expectedText: string;
}

/** What `landed` needs of a write. */
export type Landed = Pick<PlannedRenameWrite, "record" | "edits" | "nextDisk" | "nextText">;

/** What somebody else wrote, with the names that the files have: `theirs` leads from that to what is on disk. */
export interface TheirsRenamed {
  readonly renamed: Content;
  readonly theirs: Omit<Landed, "record">;
}

/** A write that could not be taken back. With `theirs` somebody else has saved the file since, and the session can tell what. */
export interface Kept {
  readonly write: PlannedRenameWrite;
  readonly why: unknown;
  readonly theirs: TheirsRenamed | null;
}

/** The files that a step moves. */
export type Renaming = Pick<PreparedStep, "moves" | "diskMoves">;

/** What is open in a file. Without places, only one of the whole files can be chosen. */
export type Question = Pick<DiskConflict, "reason" | "issues" | "places">;

export interface Change extends Pick<DocumentOp, "path" | "after"> {
  /** The step chose what is on disk, so a save leaves that there. */
  readonly isChoice?: true;
  /**
   * Of a step that is not in effect, where it did not write itself: the one that had, if any. With another one the sides need
   * not agree there any more, so it does not come back.
   */
  readonly writer?: number | null;
}
export type Changes = readonly Change[];
/** For each file identity, what leads back to the `base` before a step. */
export type Back = ReadonlyMap<FileId, Changes>;

/** A step that begins or ends to be in effect. */
export interface Turn {
  readonly entry: import("@takten/commands").HistoryEntry;
  readonly applied: boolean;
  readonly back: Back | undefined;
}

/** File identities that were read again, with the places that were open in them before. */
export type Changed = ReadonlyMap<FileId, readonly Path[]>;

export interface UndoStackEntry {
  readonly id: number;
  readonly label: string;
  readonly time: number;
  /** Per-file `externalGen` observed on disk when this step was committed. */
  readonly diskGen: ReadonlyMap<FileId, number>;
}

export interface SourceUndoStack {
  readonly undo: UndoStackEntry[];
  readonly redo: UndoStackEntry[];
}

export interface DiskSnapshot {
  readonly documents: ReadonlyMap<string, SourceDocument>;
  readonly data: ReadonlyMap<string, DataRoot>;
}

export interface SupersededManaged {
  readonly file: string;
  readonly ownerSessionId: string;
  readonly savedVersion: number;
}

export interface SaveCommitGuard {
  readonly pendingWrites: ReadonlyMap<string, Content | undefined>;
  readonly removedFiles: readonly string[];
  readonly actionLabel: string;
  readonly allowSupersededManaged?: SupersededManaged;
  readonly checkOrphanPrefabOverrides?: boolean;
}

/** Shared internal context passed from `ProjectDocuments` to its cohesive helper modules. */
export interface DocumentsContext {
  readonly project: ProjectFiles;
  readonly authoring: ProjectAuthoring;
  readonly assetsDir: string;
  readonly session: EditSession;
  readonly sessionDisk: ProjectDisk;
  readonly targetGuard: ContentTargetGuard;
  readonly codeGuard: CodeReferenceGuard | null;
  readonly prepareCodeGuard: (() => Promise<void>) | null;
  readonly getLiveManagedBuffers: ProjectDocumentsOptions["getLiveManagedBuffers"];
  readonly getLiveSourceBuffers: ProjectDocumentsOptions["getLiveSourceBuffers"];
  /** Only the current path owners participate in disk reads and writes. */
  readonly bySession: ReadonlyMap<string, FileRecord>;
  readonly byId: Pick<ReadonlyMap<FileId, FileRecord>, "get">;
  readonly texts: WeakMap<Content, string>;
  readonly resolved: WeakMap<Content, ResolvedDocument>;
  readonly listeners: Set<() => void>;
  readonly allowedIncompleteTargets: Set<string>;
  getClosed(): readonly string[];
  setClosed(closed: readonly string[]): void;
  getWaiting(): Set<string>;
  setWaiting(waiting: Set<string>): void;
  getResolvingFile(): string | null;
  setResolvingFile(file: string | null): void;
  invalidateState(): void;
  getState(): DocumentsState;
  content(file: string): Content | undefined;
  ensureRecord(sessionPath: string, diskPath?: string): FileRecord;
  resolveRecord(path: string): FileRecord | undefined;
  sessionPathOf(diskPath: string): string;
  isOnDisk(record: FileRecord): boolean;
  isUnsaved(file: string): boolean;
  writing(file: string, content: Content | undefined): { file: string; document: JsonValue };
  saved(): {
    readonly documents: Map<string, SourceDocument>;
    readonly data: Map<string, DataRoot>;
  };
  users(
    file: string,
    content: Content | undefined,
  ): {
    readonly documents: Map<string, SourceDocument>;
    readonly data: Map<string, DataRoot>;
    readonly registry: EditSession["registry"];
    readonly kindOf: EditSession["kindOf"];
    readonly assetsDir: string;
  };
  agree(record: FileRecord, base: Content | undefined): void;
  remember(record: FileRecord, before: Content | undefined, known?: number): void;
  forget(record: FileRecord, changes: readonly DocumentOp[]): void;
  transformBack(record: FileRecord, edits: readonly RefEdit[]): void;
  assertNoTransaction(): void;
  syncVisualOwnership(files?: Iterable<string>): void;
  getManagedOwner(file: string): ManagedEditOwner;
  assertNotSourceLocked(files: Iterable<string>): void;
  assertStepNotSourceLocked(step: PreparedStep): void;
  deleteManagedOwner(file: string): void;
  retainSourceOwnershipAfterSave(file: string, ownerSessionId: string, docVersion?: number): void;
}

export const UNREADABLE = "\0unreadable";
export const unreadable = (text: string): Content => [UNREADABLE, text];
export const isUnreadable = (content: Content) =>
  Array.isArray(content) && content[0] === UNREADABLE;

export const hashTextSha256 = (text: string): string =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Not only where: a reference to one thing that is gone does not excuse one to another. */
export const nameOf = ({ code, path, message }: Diagnostic) => `${code} ${path} ${message}`;

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function changedMeanwhile(files: readonly string[]): CommandError {
  const message = "changed on disk meanwhile";
  const issues = files.map((file) => ({ file, path: "", message }));
  return new CommandError({
    code: "FILE_CHANGED",
    message: `${files.join(", ")} ${message}`,
    issues,
  });
}

export const UNREAD = "\0";

export function sameFileIdentity(
  a: FileIdentity | null | undefined,
  b: FileIdentity | null | undefined,
): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return a.dev === b.dev && a.ino === b.ino;
}

export function readText(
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

export function readTextWithIdentity(
  project: ProjectFiles,
  file: string,
  previous?: DocumentRead,
): DocumentRead {
  try {
    return project.readWithIdentity(file, previous);
  } catch (error) {
    if (!(error instanceof UnreadableError)) throw error;
    return { text: UNREAD + error.reason, identity: null };
  }
}

export function safeSpelling(project: ProjectFiles, path: string): string {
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
export function heldTo(content: Content | undefined, path: Path): number {
  const end = path.findIndex((_, i) => {
    const value = getData(content, path.slice(0, i + 1));
    return typeof value !== "object" || value === null;
  });
  return end < 0 ? path.length : end;
}

export const distinct = (paths: readonly Path[]): Path[] => [
  ...new Map(paths.map((path) => [JSON.stringify(path), path])).values(),
];

export const SCENE_SUFFIXES = [SCENE_SUFFIX, PREFAB_SUFFIX];

export const samePlace = (a: ConflictPlace, b: ConflictPlace) =>
  dataEqual(a.path, b.path) && dataEqual(a.editor, b.editor) && dataEqual(a.disk, b.disk);

export const suffixesOf = ({ dataKinds = [] }: ProjectAuthoring): readonly string[] => [
  ...SCENE_SUFFIXES,
  ...dataKinds.map((kind) => kind.suffix),
];

/** The longest ending that fits wins, respecting `kind.matches`, as in `EditSession`. Undefined for scenes and prefabs. */
export const kindOf = ({ dataKinds = [] }: ProjectAuthoring, file: string): DataKind | undefined =>
  findDataKind(dataKinds, file);

export const isAuthoringDocument = (authoring: ProjectAuthoring, file: string): boolean =>
  !file.startsWith("releases/") &&
  (SCENE_SUFFIXES.some((suffix) => file.endsWith(suffix)) || kindOf(authoring, file) !== undefined);

export const isDataFile = (authoring: ProjectAuthoring, file: string): boolean =>
  kindOf(authoring, file) !== undefined;

/** Project the whole revision even when there are no scenes to resolve. */
export function validatedRegistry({ registry, dataKinds }: ProjectAuthoring, data: DataSet) {
  try {
    return editingRegistry(registry, data, dataKinds);
  } catch (error) {
    if (!(error instanceof DocumentError)) throw error;
    throw new CommandError({
      code: "INVALID_DOCUMENT",
      message: error.message,
      issues: error.issues,
    });
  }
}

export const mergeModeOf = (authoring: ProjectAuthoring, file: string): MergeMode => {
  const kind = kindOf(authoring, file);
  if (!kind) return "scene";
  return kind.rowOrdered ? "row-ordered" : "data";
};

export function parseText(authoring: ProjectAuthoring, file: string, text: string): Content {
  if (text.startsWith(UNREAD))
    throw new DocumentError({ issues: [{ file, path: "", message: text.slice(1) }] });
  const kind = kindOf(authoring, file);
  return kind ? parseData(kind, text, file) : parseDocument(text, file, authoring.registry);
}

export function serializeContent(
  authoring: ProjectAuthoring,
  file: string,
  document: Content,
): string {
  const kind = kindOf(authoring, file);
  if (kind) return kind.serialize(document);
  return serializeDocument(document as SourceDocument, file, authoring.registry);
}

/** First directory prefix whose spelling differs between two case-equivalent paths, or null if only the basename differs. */
export function diffFolderPrefix(before: string, after: string): string | null {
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
export function inAnyOrder<T>(items: readonly T[], run: (item: T) => void): Map<T, CommandError> {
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

export type RemovedTargets = readonly ContentTarget[];
