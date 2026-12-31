import { relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assetUses,
  CommandError,
  commandsFingerprint,
  dataEqual,
  EditSession,
  FILE_COMMANDS,
  parseData,
  type ChangeEvent,
  type ContentTargetGuard,
  type DataRoot,
  type DataSet,
  type FileMove,
  type HistoryEntry,
  type PreparedStep,
  type ProjectDisk,
  type Source,
} from "@takten/commands";
import {
  DocumentError,
  type ComponentRegistry,
  type JsonValue,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";
import { sha256Hex, type Project } from "@takten/tools-host";
import { Effect, Semaphore } from "effect";

import { dataSource, type ContentSource } from "./contentCatalog";
import { describeCatalog, type SessionCatalog } from "./catalog";
import type { CodeReferenceGuard } from "./contentReferences";
import {
  assertFilesDeletableCore,
  assertSourceReferencesSurvive,
  checkTargetsRemovable,
} from "./documents/commitGuards";
import {
  conflictOf,
  drainWaitingSync,
  everyFile,
  isFolder,
  question,
  readDisk,
  resolveConflictCore,
  resolvePlacesCore,
  scanInitialDocuments,
  settle,
  takeOver,
} from "./documents/diskSync";
import { ManagedOwnership } from "./documents/ownership";
import { withEditLedger } from "./documents/editLedger";
import { publishBake, publishSprites } from "./documents/bake";
import { stepOnDiskEffect, validateStepOnDisk } from "./documents/renameStep";
import {
  deleteManagedFilesCore,
  saveAllCore,
  saveManagedSourceCore,
  saveReviewedCore,
} from "./documents/savePlan";
import { capture, checkRevision, inspectionData, inspectionSession } from "./documents/snapshot";
import {
  DEFAULT_MAX_UNDO_DEPTH,
  DISK,
  isAuthoringDocument,
  isDataFile,
  kindOf,
  ManagedInSourceEditError,
  ManagedSourceConflictError,
  ManagedVisualDirtyError,
  NotSavedError,
  OutdatedError,
  readText,
  safeSpelling,
  serializeContent,
  SessionEndedError,
  unreadable,
  type ConflictPlace,
  type DiskConflict,
  type DiskProblem,
  type DocumentsContext,
  type DocumentsState,
  type FileId,
  type FileRecord,
  type OwnerOf,
  type ProjectDocumentsOptions,
  type SaveManagedSourceOptions,
  type SaveManagedSourceResult,
  type Side,
} from "./documents/types";
import { UndoHistory } from "./documents/undoHistory";
import { ProjectFiles, type BinaryInput } from "./files";
import type { ManagedEditOwner } from "./managedOwner";
import type { Content } from "./merge";
import type {
  BakePublication,
  EditPreview,
  EditReceipt,
  ProjectListing,
  ProjectSnapshot,
  ReadResult,
  SessionRequest,
  SessionStatus,
  UndoStatus,
} from "./protocol";
import type { ProjectAuthoring } from "./registry";

export {
  DEFAULT_MAX_UNDO_DEPTH,
  ManagedInSourceEditError,
  ManagedSourceConflictError,
  ManagedVisualDirtyError,
  NotSavedError,
  OutdatedError,
  SessionEndedError,
  type ConflictPlace,
  type DiskConflict,
  type DiskProblem,
  type DocumentsState,
  type OwnerOf,
  type ProjectDocumentsOptions,
  type SaveManagedSourceOptions,
  type SaveManagedSourceResult,
  type Side,
};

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
  readonly source: "disk" | "session";
  readonly readOnly: boolean;
  private readonly incarnation = crypto.randomUUID();
  readonly session: EditSession;
  /** What this session's reading of the project's code allows. */
  private definitions: { registry: ComponentRegistry; catalog: SessionCatalog };
  private readonly codeSources: Record<string, ContentSource>;

  private describeDefinitions(registry: ComponentRegistry) {
    return { registry, catalog: describeCatalog(registry, this.session.commands.values()) };
  }

  get catalog(): SessionCatalog {
    const sources = { ...this.codeSources };
    for (const [file, data] of this.session.data) {
      const format = this.session.kindOf(file);
      if (format) sources[file] = dataSource(file, format, data);
    }
    const { registry } = this.session;
    if (this.definitions.registry !== registry)
      this.definitions = this.describeDefinitions(registry);
    return { ...this.definitions.catalog, sources };
  }
  private nextId: FileId = 1;
  // Undo can still name a displaced file by ID after its path was reused.
  private readonly byId = new Map<FileId, FileRecord>();
  private readonly bySession = new Map<string, FileRecord>();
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
  /** Session path of the file currently being resolved via `resolveConflict`/`resolvePlaces` (exempt from self-conflict block). */
  private resolvingFile: string | null = null;
  private readonly ownership = new ManagedOwnership();
  private readonly undoHistory: UndoHistory;
  private readonly ctx: DocumentsContext;

  private constructor(
    private readonly project: ProjectFiles,
    private readonly authoring: ProjectAuthoring,
    documents: ReadonlyMap<string, SourceDocument>,
    data: ReadonlyMap<string, DataRoot>,
    private readonly assetsDir: string,
    ownerOf: OwnerOf,
    options?: ProjectDocumentsOptions,
  ) {
    this.source = options?.source ?? "session";
    this.readOnly = options?.readOnly ?? false;
    const maxUndoDepth = options?.maxUndoDepth ?? DEFAULT_MAX_UNDO_DEPTH;
    if (!Number.isInteger(maxUndoDepth) || maxUndoDepth < 1) {
      throw new Error(`[session] maxUndoDepth must be an integer >= 1, got ${maxUndoDepth}`);
    }
    this.undoHistory = new UndoHistory(maxUndoDepth);
    this.codeGuard = options?.codeGuard ?? null;
    this.prepareCodeGuard = options?.prepareCodeGuard ?? null;
    const { registry, dataKinds: kinds = [], commands = [] } = authoring;
    this.sessionDisk = {
      ownerOf,
      list: () => Object.values(project.scan()).flat(),
      unsaved: () => this.unsavedPaths(),
      saved: () => this.saved(),
      version: (file) => project.version(file),
      digest: (file, draft) => project.digest(file, draft),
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
    const targetGuard: ContentTargetGuard = {
      checkRemovable: ({ what, removed, onDiskRemoved, allowIncompleteCoverageTargets }) =>
        checkTargetsRemovable(
          this.ctx,
          what,
          removed,
          onDiskRemoved,
          allowIncompleteCoverageTargets,
        ),
    };
    this.session = new EditSession({
      registry,
      documents,
      kinds,
      data,
      commands,
      assetsDir,
      disk: this.sessionDisk,
      targetGuard,
    });
    // Fail a restart before it replaces the live session if a command schema cannot be exported.
    this.definitions = this.describeDefinitions(this.session.registry);
    this.codeSources = Object.fromEntries(
      project
        .list([".ts", ".tsx"])
        .filter((file) => file.startsWith("src/"))
        .map((file) => [
          file,
          {
            kind: file.endsWith(".tsx") ? "tsx" : "ts",
            owner: file,
            edit: "source",
          },
        ]),
    );
    this.ctx = this.createContext(options, targetGuard);
    // Before anybody else hears of it and asks for `state`.
    this.session.subscribe((event) => this.follow(event));
  }

  private createContext(
    options: ProjectDocumentsOptions | undefined,
    targetGuard: ContentTargetGuard,
  ): DocumentsContext {
    return {
      project: this.project,
      authoring: this.authoring,
      assetsDir: this.assetsDir,
      session: this.session,
      sessionDisk: this.sessionDisk,
      targetGuard,
      codeGuard: this.codeGuard,
      prepareCodeGuard: this.prepareCodeGuard,
      getLiveManagedBuffers: options?.getLiveManagedBuffers,
      getLiveSourceBuffers: options?.getLiveSourceBuffers,
      byId: this.byId,
      bySession: this.bySession,
      texts: this.texts,
      resolved: this.resolved,
      listeners: this.listeners,
      allowedIncompleteTargets: this.undoHistory.allowedIncompleteTargets,
      getClosed: () => this.closed,
      setClosed: (closed) => {
        this.closed = closed;
      },
      getWaiting: () => this.waiting,
      setWaiting: (waiting) => {
        this.waiting = waiting;
      },
      getResolvingFile: () => this.resolvingFile,
      setResolvingFile: (file) => {
        this.resolvingFile = file;
      },
      invalidateState: () => {
        this.known = null;
      },
      getState: () => this.state,
      content: (file) => this.content(file),
      ensureRecord: (sessionPath, diskPath) => this.ensureRecord(sessionPath, diskPath),
      resolveRecord: (path) => this.resolveRecord(path),
      sessionPathOf: (diskPath) => this.sessionPathOf(diskPath),
      isOnDisk: (record) => this.isOnDisk(record),
      isUnsaved: (file) => this.isUnsaved(file),
      writing: (file, content) => this.writing(file, content),
      saved: () => this.saved(),
      users: (file, content) => this.users(file, content),
      agree: (record, base) => this.agree(record, base),
      remember: (record, before, known) =>
        this.undoHistory.remember(
          this.session,
          this.authoring,
          this.assetsDir,
          record,
          before,
          known,
        ),
      forget: (record, changes) => this.undoHistory.forget(this.authoring, record, changes),
      transformBack: (record, edits) =>
        this.undoHistory.transformBack(this.assetsDir, record, edits),
      assertNoTransaction: () => this.assertNoTransaction(),
      syncVisualOwnership: (files) => this.syncVisualOwnership(files),
      getManagedOwner: (file) => this.getManagedOwner(file),
      assertNotSourceLocked: (files) => this.assertNotSourceLocked(files),
      assertStepNotSourceLocked: (step) =>
        this.ownership.assertStepNotSourceLocked(step, (diskPath) => this.sessionPathOf(diskPath)),
      deleteManagedOwner: (file) => this.ownership.delete(file),
      retainSourceOwnershipAfterSave: (file, ownerSessionId, docVersion) =>
        this.ownership.retainSourceOwnershipAfterSave(file, ownerSessionId, docVersion, (f) =>
          this.isUnsaved(f),
        ),
    };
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
    const { reads, documents, data, broken, closed } = scanInitialDocuments(files, authoring);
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
    for (const [file, read] of reads) {
      const text = read.text!;
      const content = project.content(file);
      const disk = content ?? unreadable(text);
      const issues = broken.get(file) ?? [];
      project.texts.set(disk, text);
      const record = project.ensureRecord(file);
      record.text = text;
      record.identity = read.identity;
      record.diskRead = read;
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
      this.conflicts = files.flatMap((file) => conflictOf(this.ctx, file) ?? []);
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
    const record = [...this.bySession.values()].find((each) => each.diskPath === diskPath);
    return record?.sessionPath ?? diskPath;
  }

  private ensureRecord(sessionPath: string, diskPath = sessionPath): FileRecord {
    const existing = this.bySession.get(sessionPath);
    if (existing) return existing;
    const record: FileRecord = {
      id: this.nextId++,
      pending: new Map(),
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
    this.byId.set(record.id, record);
    this.bySession.set(sessionPath, record);
    this.known = null;
    return record;
  }

  /** Finds the tracked record matching `path` on disk (same identity across case changes), or creates one if present. */
  private resolveRecord(path: string): FileRecord | undefined {
    const direct = this.bySession.get(path);
    if (direct) return direct;
    for (const record of this.bySession.values()) {
      if (record.diskPath === path) return record;
    }
    const { sameName } = this.project;
    const name = sameName(path);
    const spelled = safeSpelling(this.project, path);
    for (const record of this.bySession.values()) {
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

  private prepareInspection(refresh = true) {
    this.assertNoTransaction();
    if (refresh) {
      const changed = readDisk(this.ctx, everyFile(this.ctx), "inspect");
      takeOver(this.ctx, changed);
      if (changed.size) for (const listener of this.listeners) listener();
    }
  }

  private capture({
    refresh,
    ...options
  }: Parameters<typeof capture>[4] & { refresh?: boolean } = {}) {
    this.prepareInspection(refresh);
    const generation = `${this.incarnation}:${this.undoStatus(DISK).revision}:${this.ownership.revision}`;
    return capture(this.ctx, this.source, generation, this.sourceLockedFiles(), options);
  }

  /** @internal Read accepted edits synchronously under the document lock for a live preview. */
  inspectData<T>(read: (data: DataSet) => T, signal?: AbortSignal): Promise<T> {
    return this.inSession(() => {
      signal?.throwIfAborted();
      this.prepareInspection();
      return inspectionData(this.ctx, this.sourceLockedFiles(), read);
    });
  }

  inspect<T>(
    expectedRevision: string | undefined,
    inspect: (
      identity: ProjectSnapshot,
      parsed: ReadonlyMap<string, Content>,
      session: EditSession,
      binaries: ReadonlyMap<string, BinaryInput | undefined>,
    ) => T,
    binary?: (session: EditSession) => Iterable<string>,
  ): Promise<T> {
    return this.inSession(() => {
      const { snapshot, parsed, view, binaries } = this.capture({ binary });
      checkRevision(snapshot.revision, expectedRevision);
      return inspect(
        snapshot,
        parsed,
        view ?? inspectionSession(this.ctx, parsed),
        binaries ?? new Map(),
      );
    });
  }

  snapshot(expectedRevision?: string): Promise<ProjectSnapshot> {
    return this.inspect(expectedRevision, (snapshot) => snapshot);
  }

  publishSprites(input: Extract<SessionRequest, { type: "publishSprites" }>, signal: AbortSignal) {
    return this.exclusive(() =>
      publishSprites(this.project, this.assetsDir, input, () => this.capture().snapshot, signal),
    );
  }

  publishBake(input: BakePublication, signal: AbortSignal) {
    return this.exclusive(() =>
      publishBake(this.project, input, () => this.capture().snapshot, signal),
    );
  }

  private contributors(): ProjectListing["contributors"] {
    return Object.fromEntries(
      this.state.unsaved.map((file) => {
        const record = this.bySession.get(file)!;
        return [file, [...new Set(record.pending.values())].sort()];
      }),
    );
  }

  list(expectedRevision?: string): Promise<ProjectListing> {
    return this.inSession(() => {
      const {
        snapshot: { source, revision },
        parsed,
      } = this.capture({ allowConflicts: true });
      checkRevision(revision, expectedRevision);
      const files = [
        ...new Set([
          ...this.session.documents.keys(),
          ...this.session.data.keys(),
          ...parsed.keys(),
        ]),
      ].sort();
      return { source, revision, files, ...this.state, contributors: this.contributors() };
    });
  }

  /** Reads one editable document or data file using this session's exact `DataKind` generation. */
  readFile(file: string, expectedRevision?: string): Promise<ReadResult> {
    return this.inSession(() => {
      // Reading the last accepted value remains possible while resolving a disk conflict.
      const {
        snapshot: { source, revision },
        parsed,
      } = this.capture({ allowConflicts: true });
      checkRevision(revision, expectedRevision, [file]);
      inspectionSession(this.ctx, parsed);
      const { conflicts } = this.state;
      const content = parsed.get(file) ?? this.content(file);
      if (!content) {
        throw new CommandError({
          code: "DOCUMENT_NOT_FOUND",
          message: `there is no file ${file} that can be edited`,
        });
      }
      const kind = kindOf(this.authoring, file);
      if (kind?.format === "csv") {
        return {
          source,
          revision,
          conflicts,
          format: "csv" as const,
          text: kind.serialize(content as DataRoot),
        };
      }
      return { source, revision, conflicts, format: "json" as const, content: content as DataRoot };
    });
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

  /** Moves `base` without a step. */
  private agree(record: FileRecord, base: Content | undefined): void {
    const before = record.base;
    record.base = base;
    if (!this.isUnsaved(record.sessionPath)) record.pending.clear();
    this.known = null;
    this.undoHistory.remember(this.session, this.authoring, this.assetsDir, record, before);
  }

  /** Authoritative undo/redo stack metadata for `source`. */
  undoStatus(source: Source): UndoStatus {
    return this.undoHistory.undoStatus(source, this.session);
  }

  /** Whether `source` retains any undoable or redoable steps on the server. */
  hasUndoHistory(source: Source): boolean {
    return this.undoHistory.hasUndoHistory(source, this.session);
  }

  private follow({ kind, source, moves, diskMoves = [], ops, entry }: ChangeEvent): void {
    this.known = null;
    if (moves.length > 0 || diskMoves.length > 0) this.rename(moves, diskMoves);
    for (const op of ops) {
      if (this.content(op.file) !== undefined) this.ensureRecord(op.file);
    }
    if (entry) {
      this.undoHistory.recordUndoEvent(kind, source, entry, this.bySession);
      this.undoHistory.syncAllowedIncompleteTargets(kind, entry, this.authoring);
    }
    // `takeOver` knows what its step is about.
    if (!entry || source === DISK) return;
    const turns = this.undoHistory.turning(this.session, entry, entry.applied);
    for (const turn of turns) this.undoHistory.deleteBack(turn.entry.id);
    const touchedIds = new Set<FileId>();
    for (const op of [...ops, ...entry.ops]) {
      const rec = this.bySession.get(op.file);
      if (rec) touchedIds.add(rec.id);
    }
    for (const { back } of turns) {
      if (back) for (const id of back.keys()) touchedIds.add(id);
    }
    for (const id of touchedIds) {
      const record = this.byId.get(id);
      if (record) {
        this.undoHistory.applyTurn(
          {
            session: this.session,
            authoring: this.authoring,
            assetsDir: this.assetsDir,
            isOnDisk: (rec) => this.isOnDisk(rec),
            content: (file) => this.content(file),
            settleRecord: (rec, editor) => settle(this.ctx, rec, question(this.ctx, rec, editor)),
            invalidateState: () => {
              this.known = null;
            },
          },
          record,
          turns,
        );
        if (!this.isUnsaved(record.sessionPath)) record.pending.clear();
        else if (!record.pending.delete(entry.id)) record.pending.set(entry.id, source);
      }
    }
    this.syncVisualOwnership();
  }

  /** Whether files with this name are edited here, also if there is none. */
  isDocument(file: string): boolean {
    return isAuthoringDocument(this.authoring, file);
  }

  /** Choose and execute the move against the same refreshed disk and editor state. */
  renameProjectPath<T>(
    from: string,
    to: string,
    editorSource: () => Source,
    movePlain?: () => T,
  ): Promise<T | null> {
    let result: T | null = null;
    const step = this.step(true, () => {
      if (movePlain) {
        const { registry, kindOf, assetsDir } = this.session;
        const { sameName } = this.project;
        const disk = { ...this.saved(), registry, kindOf, assetsDir };
        if (
          !assetUses(this.session, from, sameName).length &&
          !assetUses(disk, from, sameName).length
        ) {
          assertSourceReferencesSurvive(this.ctx, [from]);
          result = movePlain();
          return null;
        }
      }
      return this.session.prepareRun("asset.rename", { from, to }, editorSource());
    });
    return this.inTurn(Effect.map(step, () => result));
  }

  private allTrackedFiles(): Iterable<string> {
    return [
      ...this.bySession.keys(),
      ...this.session.documents.keys(),
      ...this.session.data.keys(),
    ];
  }

  /** Returns the current mutual-exclusion edit ownership state for `file`. */
  getManagedOwner(file: string): ManagedEditOwner {
    return this.ownership.getManagedOwner(file, (f) => this.isUnsaved(f));
  }

  /** Returns all managed files currently locked in `source` edit mode. */
  sourceLockedFiles(): ReadonlyMap<string, Extract<ManagedEditOwner, { readonly mode: "source" }>> {
    return this.ownership.sourceLockedFiles();
  }

  /** Only accepted, managed edits can affect the other editors' previews. */
  draftStatus(
    assets: readonly string[],
  ): Pick<SessionStatus, "sourceDrafts" | "sourceDraftAssets"> {
    const locked = this.sourceLockedFiles();
    if (!locked.size) return {};
    const drafts: [string, string][] = [];
    const references: [string, string[]][] = [];
    for (const [file, buffer] of this.ctx.getLiveManagedBuffers?.() ?? []) {
      const owner = locked.get(file);
      if (
        !buffer.dirty ||
        owner?.ownerSessionId !== buffer.ownerSessionId ||
        owner.docVersion !== buffer.version ||
        !this.bySession.has(file)
      )
        continue;
      drafts.push([file, buffer.docId + ":" + buffer.version]);
      const kind = kindOf(this.authoring, file);
      if (!kind?.assets) continue;
      try {
        const paths = new Set<string>();
        for (const { asset, projectFile } of kind.assets(parseData(kind, buffer.text, file))) {
          if (
            !projectFile &&
            (assets.includes(asset) || this.session.data.has(this.assetsDir + "/" + asset))
          )
            paths.add(asset);
        }
        if (paths.size) references.push([file, [...paths]]);
      } catch (error) {
        // A half-written document has a revision, but no accepted references yet.
        if (!(error instanceof DocumentError)) throw error;
      }
    }
    return {
      ...(drafts.length && { sourceDrafts: Object.fromEntries(drafts) }),
      ...(references.length && { sourceDraftAssets: Object.fromEntries(references) }),
    };
  }

  /** Synchronizes visual ownership for all non-source-locked tracked documents. */
  private syncVisualOwnership(files?: Iterable<string>): void {
    this.ownership.syncVisualOwnership(
      (f) => this.isUnsaved(f),
      () => this.allTrackedFiles(),
      files,
    );
  }

  /** Throws `ManagedInSourceEditError` if any path in `files` is currently locked by a source editor. */
  assertNotSourceLocked(files: Iterable<string>): void {
    this.ownership.assertNotSourceLocked(files);
  }

  /** Atomically acquires `source` write ownership for a managed document (fails if visually dirty or owned by another source session). */
  acquireSourceEdit(
    file: string,
    ownerSessionId: string,
    docVersion: number,
  ): Promise<Extract<ManagedEditOwner, { readonly mode: "source" }>> {
    return this.exclusive(async () =>
      this.ownership.acquireSourceEdit(
        file,
        ownerSessionId,
        docVersion,
        (f) => this.isDocument(f),
        (f) => this.isUnsaved(f),
        () => this.allTrackedFiles(),
      ),
    );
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
    return this.ownership.advanceSourceEditVersion(file, ownerSessionId, docVersion, (f) =>
      this.isUnsaved(f),
    );
  }

  /** Transfers `source` write ownership of a managed document to `newOwnerSessionId` (for multi-tab takeOver). */
  transferSourceEdit(
    file: string,
    newOwnerSessionId: string,
    docVersion: number,
  ): Promise<Extract<ManagedEditOwner, { readonly mode: "source" }>> {
    return this.exclusive(async () =>
      this.ownership.transferSourceEdit(
        file,
        newOwnerSessionId,
        docVersion,
        (f) => this.isDocument(f),
        (f) => this.isUnsaved(f),
        () => this.allTrackedFiles(),
      ),
    );
  }

  /** Explicitly releases `source` write ownership back to `clean` (called on tab close or explicit `handoff`). */
  handoffSourceEdit(file: string, ownerSessionId?: string): Promise<ManagedEditOwner> {
    return this.exclusive(async () => this.ownership.handoffSourceEdit(file, ownerSessionId));
  }

  /** Atomically transfers `source` edit ownership from `oldSessionId` to `newSessionId` (e.g. 10s grace reconnect). */
  transferSourceEditSession(
    oldSessionId: string,
    newSessionId: string,
    excludeFiles?: ReadonlySet<string>,
  ): Promise<string[]> {
    return this.exclusive(async () =>
      this.ownership.transferSourceEditSession(oldSessionId, newSessionId, excludeFiles),
    );
  }

  /**
   * Preflights whether an entire set of files (managed documents, plain assets, or code files in a
   * directory impact set) can be deleted without violating `ownerOf`, `ManagedEditOwner`, disk/live
   * `assetUses`, or disk/live `ContentTarget` & TypeScript code reference invariants.
   */
  assertFilesDeletable(files: readonly string[]): Promise<void> {
    return this.exclusive(() => assertFilesDeletableCore(this.ctx, files));
  }

  /**
   * Atomically deletes one or more managed documents (`.scene`, `.prefab`, `.csv`, `.messages`)
   * through `planSafeSave` + `checkTargetsRemovable` + `executeSavePlan`, preserving unrelated
   * unsaved visual documents.
   */
  deleteManagedFiles(files: readonly string[]): Promise<void> {
    return this.exclusive(() => deleteManagedFilesCore(this.ctx, files));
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
    return this.exclusive(() =>
      saveManagedSourceCore(this.ctx, file, rawText, expectedDiskHash, options),
    );
  }

  /** Called when `state` may have changed for a reason other than a session event. */
  onDiskChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Writes independent changes, then reports any conflicts holding back atomic edits. The disk is
   * read again first: the watcher may not have reported somebody else's change yet, or that a file can be read again.
   *
   * When defined content targets (table rows / source message keys) are added or removed, validates a
   * safe per-file write plan up front (single-file atomic replace, multi-file ordered/coexistence steps,
   * rejecting unbreakable cycles before writing any bytes) and re-verifies source hashes and all valid
   * potential referencing files against `appliedDisk` immediately before any deletion step.
   */
  save(): Promise<void> {
    return this.exclusive(() => saveAllCore(this.ctx));
  }

  saveReviewed(request: Extract<SessionRequest, { type: "save"; files: readonly string[] }>) {
    return this.exclusive(async () => {
      const { expectedRevision, files } = request;
      const { snapshot } = this.capture();
      checkRevision(snapshot.revision, expectedRevision, files);
      await this.persistReviewed(request);
      const { source, revision } = this.capture({ refresh: false }).snapshot;
      return { source, revision, saved: files, unsaved: this.state.unsaved };
    });
  }

  private persistReviewed(
    request: Extract<SessionRequest, { type: "save"; files: readonly string[] }>,
  ) {
    this.assertNotSourceLocked(request.files);
    return saveReviewedCore(this.ctx, request, this.contributors(), (staged) => {
      const current = this.capture({ refresh: false, staged }).snapshot;
      checkRevision(current.revision, request.expectedRevision, request.files);
    });
  }

  /** Acquire a view under the session lock and release it before starting project code. */
  async script(
    project: Project,
    request: Extract<SessionRequest, { type: "scriptPreview" | "scriptApply" }>,
    source: Source,
    assertInsideProject: (input: unknown, move: boolean) => void,
    signal: AbortSignal,
  ) {
    const { runScript } = await import("./script");
    return Effect.runPromise(runScript(project, this, request, source, assertInsideProject), {
      signal,
    });
  }

  /** One serialized authority for preflight, revision checks, disk moves and atomic history. */
  edit(
    request: Extract<SessionRequest, { type: "preview" | "edit" }>,
    source: Source,
  ): Promise<EditPreview | EditReceipt> {
    const { commands, label, expectedRevision } = request;
    const turn = Effect.gen({ self: this }, function* (): Effect.fn.Return<
      EditPreview | EditReceipt,
      unknown
    > {
      if (this.prepareCodeGuard) {
        yield* Effect.tryPromise({ try: this.prepareCodeGuard, catch: (cause) => cause });
      }
      const { snapshot, parsed } = this.capture();
      const { revision, source: origin } = snapshot;
      checkRevision(revision, expectedRevision);
      const operation = sha256Hex(
        JSON.stringify(["edit", origin, revision, label, commandsFingerprint(commands)]),
      );
      const view = inspectionSession(this.ctx, parsed);
      // Only the final preview needs resolved occurrences. Commit preflight compares canonical ops.
      const report = this.session.dryRunBatch(
        commands,
        source,
        request.type === "preview" && view === this.session ? undefined : { impact: false },
      );
      this.assertNotSourceLocked(report.affectedFiles);
      const exclusive = commands.length === 1 && FILE_COMMANDS.has(commands[0]!.name);
      const prepare = () => this.session.prepareRun(commands[0]!.name, commands[0]!.input, source);
      if (exclusive) {
        const step = prepare();
        if (step) {
          this.ctx.assertStepNotSourceLocked(step);
          validateStepOnDisk(this.ctx, step);
        }
      }
      const preview =
        view === this.session
          ? report
          : view.dryRunBatch(
              commands,
              source,
              request.type === "preview" ? undefined : { impact: false },
            );
      if (!isDeepStrictEqual(preview.ops, report.ops)) {
        throw new CommandError({
          code: "CONFLICT",
          message: `source edits change this operation: ${[...parsed.keys()].join(", ")}`,
        });
      }
      if (request.type === "preview")
        return { ...preview, dryRun: true, source: origin, revision, operation };
      const entry = exclusive
        ? yield* stepOnDiskEffect(this.ctx, () => {
            checkRevision(this.capture({ refresh: false }).snapshot.revision, revision);
            return prepare();
          })
        : this.session.runBatch(commands, source, { label });
      const changed = [...new Set(entry?.ops.map((op) => op.file))].sort();
      if (origin === "disk" && this.state.unsaved.length) {
        const base = this.capture({ refresh: false }).snapshot;
        yield* Effect.tryPromise({
          try: () =>
            this.persistReviewed({
              type: "save",
              files: this.state.unsaved,
              expectedRevision: base.revision,
            }),
          catch: (cause) => cause,
        });
      }
      const after = this.capture({ refresh: false }).snapshot;
      const unsaved = changed.filter((file) => this.isUnsaved(file));
      return {
        source: origin,
        baseRevision: revision,
        revision: after.revision,
        operation,
        changed,
        unsaved,
        moved: entry?.moves ?? [],
      };
    });
    const owner = this.source === "session" ? this.incarnation : "disk";
    return this.inTurn(
      Effect.scoped(withEditLedger(this.project.root, owner, request, turn)).pipe(
        Effect.ensuring(this.notify),
      ),
    );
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

  private travel(kind: "undo" | "redo", source: Source): Promise<HistoryEntry | null> {
    return this.inTurn(
      Effect.suspend(() => {
        const stackEntry = this.undoHistory.peekTravelEntry(kind, source);
        if (stackEntry === undefined) return Effect.succeed(null);
        const touchesDisk = this.session.willTouchDisk(kind, source);
        return this.step(touchesDisk, () => {
          if (!touchesDisk && source !== DISK) {
            this.undoHistory.guardExternalConflictsBeforeTravel(
              {
                session: this.session,
                authoring: this.authoring,
                bySession: this.bySession,
                read: (paths) => readDisk(this.ctx, paths),
                takeOver: (changed) => takeOver(this.ctx, changed),
                notifyListeners: () => {
                  for (const listener of this.listeners) listener();
                },
                getConflicts: () => this.state.conflicts,
              },
              kind,
              stackEntry,
            );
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
      this.undoHistory.discardTopUndo(source, this.session);
    });
  }

  /** Forgets undo/redo state for `source` under the session lock. */
  dropSource(source: Source): void {
    this.undoHistory.dropSource(source, this.session);
  }

  /**
   * Runs an in-memory session mutation (`begin`, `update`, `commit`, `bail`, `dropSource`) under the same lock as disk
   * operations. When a transaction ends with queued disk changes in `waiting`, takes them over before releasing the lock.
   */
  inSession<T>(action: () => T): Promise<T> {
    return this.inTurn(
      Effect.sync(() => {
        const out = action();
        if (!this.session.openTransaction && this.waiting.size > 0) drainWaitingSync(this.ctx);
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
          this.ctx.assertStepNotSourceLocked(prepared);
          return prepared.commit();
        }),
      );
    }
    return Effect.andThen(ensureLiveGuard, stepOnDiskEffect(this.ctx, prepare)).pipe(
      Effect.ensuring(this.notify),
    );
  }

  /**
   * Takes over files that may have changed on disk. Other paths are ignored, except folders, which stand for
   * everything in them, and "", which stands for the whole project.
   */
  filesChanged(paths: Iterable<string>): Promise<void> {
    const changed = [...paths];
    const files = changed.filter((path) => this.isDocument(path));
    const folders = changed.some((path) => isFolder(this.ctx, path));
    if (files.length === 0 && !folders) return Promise.resolve();
    return this.exclusive(async () => {
      const all = folders ? everyFile(this.ctx) : files;
      // What a drag changed is not an unsaved edit yet: it may still be cancelled.
      if (this.session.openTransaction) for (const file of all) this.waiting.add(file);
      else takeOver(this.ctx, readDisk(this.ctx, all));
    });
  }

  /**
   * `disk` drops the unsaved edits, as a step that `source` can undo; `editor` lets the next save overwrite the file.
   * `seen` is the version that the person saw. Throws an `OutdatedError` if either side is another one by now.
   */
  resolveConflict(file: string, keep: Side, seen: string, source: Source): Promise<void> {
    return this.deciding(file, () => resolveConflictCore(this.ctx, file, keep, seen, source));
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
    return this.deciding(file, () => resolvePlacesCore(this.ctx, file, keep, seen, source));
  }

  /**
   * The watcher may not have reported a change yet that makes the decision another one. What is new is taken over after it,
   * also if it was refused.
   */
  private deciding(file: string, decide: () => void): Promise<void> {
    return this.exclusive(async () => {
      this.assertNoTransaction();
      const changed = readDisk(this.ctx, [file]);
      try {
        decide();
      } finally {
        takeOver(this.ctx, changed);
      }
    });
  }

  /** Input of `document.write`. Data files pass their canonical `DataRoot` directly (never `JSON.parse(csv)`). */
  private writing(
    file: string,
    content: Content | undefined,
  ): { file: string; document: JsonValue } {
    if (isDataFile(this.authoring, file)) return { file, document: (content ?? null) as JsonValue };
    return {
      file,
      document: content ? JSON.parse(serializeContent(this.authoring, file, content)) : null,
    };
  }

  /** The versions on disk that are valid. */
  private saved() {
    const valid = [...this.bySession.values()].filter(({ issues }) => issues.length === 0);
    const of = <T>(isData: boolean) =>
      new Map(
        valid.flatMap(({ sessionPath, disk }) =>
          disk && isDataFile(this.authoring, sessionPath) === isData
            ? [[sessionPath, disk as T] as const]
            : [],
        ),
      );
    return { documents: of<SourceDocument>(false), data: of<DataRoot>(true) };
  }

  private users(file: string, content: Content | undefined) {
    const { registry, kindOf: sessionKindOf } = this.session;
    const isData = isDataFile(this.authoring, file);
    return {
      documents: new Map(isData || !content ? [] : [[file, content as SourceDocument]]),
      data: new Map(isData && content ? [[file, content as DataRoot]] : []),
      registry,
      kindOf: sessionKindOf,
      assetsDir: this.assetsDir,
    };
  }

  /** Updates identities for moved documents. */
  private rename(moves: readonly FileMove[], diskMoves: readonly FileMove[]): void {
    const after = new Map(moves.map(({ from, to }) => [from, to]));
    const diskAfter = new Map(diskMoves.map(({ from, to }) => [from, to]));
    for (const record of this.bySession.values()) {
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
}
