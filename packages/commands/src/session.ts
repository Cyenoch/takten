import { canBeRenamed } from "@takten/assets";
import { Effect, Result, Schema, SchemaIssue } from "effect";
import {
  DocumentError,
  changedEntities,
  compareKeys,
  documentKind,
  entitiesOf,
  isObject,
  isReservedKey,
  jsonPointer,
  normalizeDocument,
  normalizeEntities,
  own,
  sortedKeys,
  type ComponentRegistry,
  type Diagnostic,
  type DocumentIssue,
  type DocumentSet,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";

import { assertNotSaved, isStaged, readVersions, type Versions } from "./assetFiles";
import { assetKeyOf, invertRefEdits, type RefEdit } from "./assetKeys";
import { checkRefEdits } from "./assetRename";
import { assetUses, eachReference, filesAt, fileSlots, type AssetUsers } from "./assetUses";
import { rejectBareEmptyStruct, type Command } from "./command";
import {
  contentRefsInFiles,
  definedTargetsIn,
  formatContentTarget,
  knownTableNames,
} from "./contentRefs";
import {
  assetIssueFor,
  contentTargetKey,
  dataEqual,
  diffData,
  editingRegistry,
  findDataKind,
  getData,
  isDataObject,
  shareData,
  writeDataOps,
  type ContentTarget,
  type DataKind,
  type DataRoot,
  type DataSet,
  type ProjectView,
  type RemovalCheck,
} from "./data";
import { Draft, ResolveCache } from "./draft";
import { CommandError } from "./errors";
import {
  compareImpact,
  type DependencyImpact,
  type EditImpact,
  type ImpactOptions,
} from "./impact";
import {
  applyMoves,
  assertMoveOwnership,
  invertMoves,
  moveOnDisk,
  sameNameOn,
  type FileMove,
  type ProjectDisk,
} from "./moves";
import {
  diffDocument,
  diffEntity,
  getAt,
  invertOps,
  opsOverlap,
  writeOps,
  type DocumentOp,
} from "./ops";
import { authoredOps, diskEditsAfterSave } from "./refOrigins";
import { planPlacements } from "./placements";
import { dependentsOf } from "./rename";
import { builtinCommands, FILE_COMMANDS } from "./table";

/**
 * Who changed the documents, e.g. `user:3f2a` for one browser tab. Each source has its own undo and redo
 * stack, so nobody undoes the steps of somebody else.
 */
export type Source = `${"user" | "agent" | "file"}:${string}`;

export interface CommandCall {
  readonly name: string;
  readonly input: unknown;
}

/** One line of the command log. Plain JSON: `replayLog` runs it again on the same base documents. */
export type LogEntry =
  | { readonly kind: "commit"; readonly source: Source; readonly commands: readonly CommandCall[] }
  | { readonly kind: "undoStep"; readonly source: Source; readonly step: number }
  | {
      readonly kind: "undo" | "redo" | "discardUndo" | "dropSource";
      readonly source: Source;
    };

/** One undo step. */
export interface HistoryEntry {
  readonly id: number;
  readonly source: Source;
  readonly label: string;
  readonly commands: readonly CommandCall[];
  /** Files that got another name, before `ops`, which use the new names. */
  readonly moves: readonly FileMove[];
  /** On-disk moves recorded for this step when disk and session spellings differed. */
  readonly diskMoves?: readonly FileMove[];
  readonly ops: readonly DocumentOp[];
  /** `ops` without the keys that this step, when it was last done or undone, gave the same new name on disk. */
  readonly authored: readonly DocumentOp[];
  /** Exact reference edits applied to editor versions, keyed by post-move file path. */
  readonly editorRefEdits?: ReadonlyMap<string, readonly RefEdit[]>;
  /**
   * The references on disk that this step has changed, or a save that wrote what it had made in the editor: those that undo
   * and redo change there. Keyed by post-move file path.
   */
  readonly diskRefEdits?: ReadonlyMap<string, readonly RefEdit[]>;
  /** False while it is undone. */
  readonly applied: boolean;
  /** The step that this one took back, if it came from `undoStep`. */
  readonly reverts?: number;
  /** Subset of removed content target keys (`contentTargetKey`) explicitly opted into `"unknown-code"` override. */
  readonly allowedIncompleteTargets?: readonly string[];
}

export interface ChangeEvent {
  /** `update` is a change inside an open transaction; `commit` ends it or is a single command. */
  readonly kind: "update" | "commit" | "bail" | "undo" | "redo";
  readonly source: Source;
  /** Files that got another name; for `applyMoves`, before `ops`. */
  readonly moves: readonly FileMove[];
  /** On-disk moves for this event when disk and session spellings differed. */
  readonly diskMoves?: readonly FileMove[];
  /** What this event changed in the documents; empty when a transaction commits. */
  readonly ops: readonly DocumentOp[];
  /** The undo step, except for `update` and `bail`. */
  readonly entry?: HistoryEntry;
}

export interface PreparedStep {
  readonly kind: "commit" | "undo" | "redo";
  readonly label: string;
  readonly source: Source;
  /** Document/data operations produced by this step. */
  readonly ops: readonly DocumentOp[];
  /** Session-path moves (`documents`, `data`, and `FileRecord` keys). */
  readonly moves: readonly FileMove[];
  /** On-disk moves (`diskPath`s and plain assets). */
  readonly diskMoves: readonly FileMove[];
  /** Known staged-file versions from a previous run of this entry (for undo/redo). */
  readonly knownVersions?: Versions | undefined;
  /** Exact reference edits for editor versions, keyed by post-move session path. */
  readonly editorRefEdits: ReadonlyMap<string, readonly RefEdit[]>;
  /** Exact reference edits for disk versions, keyed by post-move session path. */
  readonly diskRefEdits: ReadonlyMap<string, readonly RefEdit[]>;
  /** Pre-computed post-edit disk contents for forward commits, keyed by post-move session path. */
  readonly diskContents: ReadonlyMap<string, SourceDocument | DataRoot>;
  /** What undo or redo goes back to, in the editor and on disk: what was not there for a file then may be missing again. */
  readonly goals?: readonly Files[];
  /** Commits the prepared step into `session.current`, `history`, and listeners after disk I/O succeeds. */
  commit(versions?: Versions): HistoryEntry;
}

/** Everything that is edited. Never mutated. */
export interface Files {
  readonly documents: DocumentSet;
  readonly data: DataSet;
}

interface Entry extends HistoryEntry {
  ops: readonly DocumentOp[];
  applied: boolean;
  authored: readonly DocumentOp[];
  diskRefEdits?: ReadonlyMap<string, readonly RefEdit[]>;
  /** The files around the entry when it was last done or undone: what was wrong in them may be so again. */
  before: Files;
  after: Files;
  /** What was on disk before that, for a step that moves files there. */
  saved?: Files | undefined;
  /** When it was last done or undone, as a number of steps and their way back. */
  time: number;
  versions?: Versions;
}

interface Stacks {
  readonly undo: Entry[];
  readonly redo: Entry[];
}

export interface Mark extends Files {
  readonly commands: number;
  readonly allowedIncompleteTargets?: readonly string[];
}

/** A group of commands that becomes one undo step, e.g. a drag. */
export interface Transaction {
  readonly open: boolean;
  run(name: string, input: unknown): void;
  mark(): Mark;
  /**
   * Goes back to a mark of this transaction and leaves nothing to redo. Marks made after it are gone;
   * the mark itself can be used again.
   */
  bailTo(mark: Mark): void;
  /** Ends the transaction without a trace. */
  bail(): void;
  /** Ends the transaction; null if it changed nothing. */
  commit(): HistoryEntry | null;
}

export interface TargetRemovalCheck {
  readonly what: string;
  /** Every content target removed by the transition (using pre-move paths). */
  readonly removed: readonly ContentTarget[];
  /** Subset of `removed` that exists on disk (or whose disk presence cannot be ruled out); unsaved newly added targets are excluded. */
  readonly onDiskRemoved: readonly ContentTarget[];
  /** Removed target keys (`contentTargetKey`) explicitly opted in for `"unknown-code"` override (never bypasses confirmed refs/stale/unavailable). */
  readonly allowIncompleteCoverageTargets?: ReadonlySet<string>;
}

export interface TargetRemovalDecision {
  readonly ok: boolean;
  readonly reason?: string;
  readonly issues?: readonly DocumentIssue[];
}

export interface ContentTargetGuard {
  checkRemovable(check: TargetRemovalCheck): TargetRemovalDecision;
}

export interface RunOptions {
  /** Optional bounded idempotency key to deduplicate identical retries and reject conflicting payloads. */
  readonly idempotencyKey?: string;
}

export interface RunBatchOptions extends RunOptions {
  /** Undo step label for multi-command atomic edits. */
  readonly label?: string;
}

export interface DryRunEntityImpact {
  readonly file: string;
  readonly entity: string;
  readonly action: "created" | "updated" | "deleted";
  readonly components: readonly string[];
  readonly paths: readonly string[];
}

export interface DryRunReport {
  readonly impact?: EditImpact;
  readonly changed: boolean;
  readonly ops: readonly DocumentOp[];
  readonly moves: readonly FileMove[];
  readonly diskMoves: readonly FileMove[];
  readonly affectedFiles: readonly string[];
  readonly entities: readonly DryRunEntityImpact[];
  readonly replay?: boolean;
}

export interface SessionOptions {
  readonly registry: ComponentRegistry;
  readonly documents: DocumentSet;
  /** Formats of other files that are edited too, e.g. tile sets. */
  readonly kinds?: readonly DataKind[];
  /** The files of those kinds, as `parseData` returns them. */
  readonly data?: DataSet;
  /** Those of the project besides the built-in ones, as `projectCommands` returns them. */
  readonly commands?: readonly Command[];
  /** Project path of the assets folder, which the paths in documents are relative to. Default `assets`. */
  readonly assetsDir?: string;
  /** Without it, `asset.rename` renames documents and references only. */
  readonly disk?: ProjectDisk;
  /** Optional external guard checking disk health and TS code-reference coverage before removing targets. */
  readonly targetGuard?: ContentTargetGuard;
  /** Maximum number of `idempotencyKey` records retained per session (default 1024). */
  readonly maxIdempotencyEntries?: number;
}

const GONE = "what it belongs to no longer exists";

interface MovedReference {
  /** Project path compared by the disk's rules. The issue preserves the spelling in the document. */
  readonly name: string;
  readonly issue: DocumentIssue;
}

const referenceKey = ({ name, issue }: MovedReference) => JSON.stringify([issue.path, name]);

/** What comes from the disk has happened there already. */
const isFromDisk = (source: Source) => source.startsWith("file:");

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function copyPlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyPlain);
  if (
    value !== null &&
    typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    return Object.fromEntries(
      Object.entries(value).flatMap(([k, v]) => (v === undefined ? [] : [[k, copyPlain(v)]])),
    );
  }
  return value;
}

const diagnosticKey = (d: Diagnostic) => `${d.code}\n${d.file}\n${d.path}\n${d.message}`;

/** Project paths before `moves` to those after them. */
function pathsAfter(moves: readonly FileMove[]): (file: string) => string {
  const to = new Map(moves.map((move) => [move.from, move.to]));
  return (file) => to.get(file) ?? file;
}

const moveFiles = ({ documents, data }: Files, moves: readonly FileMove[]): Files => ({
  documents: applyMoves(documents, moves),
  data: applyMoves(data, moves),
});

const DEFAULT_MAX_IDEMPOTENCY_ENTRIES = 1024;

interface IdempotencyRecord {
  readonly fingerprint: string;
  readonly entry: HistoryEntry | null;
}

function canonicalizeForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForFingerprint);
  if (
    value !== null &&
    typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys(value)) {
      const next = (value as Record<string, unknown>)[key];
      if (next !== undefined) out[key] = canonicalizeForFingerprint(next);
    }
    return out;
  }
  return value === 0 ? 0 : value;
}

/** Deterministic canonical JSON string for command payload fingerprinting (sorts keys inside nested arrays too). */
export function commandsFingerprint(calls: readonly CommandCall[]): string {
  return JSON.stringify(
    calls.map(({ name, input }) => ({
      name,
      input: input === undefined ? null : canonicalizeForFingerprint(input),
    })),
  );
}

function normalizeIdempotencyKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  if (key.trim().length === 0) {
    throw new CommandError({
      code: "INVALID_INPUT",
      message: "idempotencyKey must be a non-empty string",
    });
  }
  return key;
}

/** Holds the documents being edited. Every change goes through a command. */
export class EditSession {
  private readonly baseRegistry: ComponentRegistry;
  get registry(): ComponentRegistry {
    return editingRegistry(this.baseRegistry, this.data, this.kinds);
  }

  readonly commands: ReadonlyMap<string, Command>;
  readonly assetsDir: string;
  private readonly disk: ProjectDisk | null;
  private readonly targetGuard: ContentTargetGuard | null;
  private readonly initialTargets: ReadonlySet<string>;
  private readonly kinds: readonly DataKind[];
  private readonly maxIdempotencyEntries: number;
  private readonly idempotencyLedger = new Map<string, IdempotencyRecord>();
  private current: Files;
  private readonly cache: ResolveCache;
  private readonly entries: Entry[] = [];
  private readonly stacks = new Map<Source, Stacks>();
  private readonly logEntries: LogEntry[] = [];
  private readonly listeners = new Set<(event: ChangeEvent) => void>();
  private time = 0;
  /** Monotonic state epoch bumped on every session mutation to reject stale `PreparedStep.commit()` calls. */
  private revision = 0;
  /** Files that a step has moved away, and when. */
  private readonly left = new Map<string, number>();
  private transaction: { readonly source: Source; readonly label: string } | null = null;

  constructor(options: SessionOptions) {
    this.baseRegistry = options.registry;
    this.kinds = [...(options.kinds ?? [])].sort((a, b) => b.suffix.length - a.suffix.length);
    this.current = { documents: options.documents, data: options.data ?? new Map() };
    this.cache = new ResolveCache(options.registry, this.kinds);
    this.assetsDir = options.assetsDir ?? "assets";
    this.disk = options.disk ?? null;
    this.targetGuard = options.targetGuard ?? null;
    const maxEntries = options.maxIdempotencyEntries ?? DEFAULT_MAX_IDEMPOTENCY_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(
        `[commands] maxIdempotencyEntries must be an integer >= 1, got ${maxEntries}`,
      );
    }
    this.maxIdempotencyEntries = maxEntries;
    this.initialTargets = new Set(definedTargetsIn(this.current.data, this.kindOf).keys());
    const commands = new Map<string, Command>();
    for (const command of [...builtinCommands, ...(options.commands ?? [])]) {
      if (commands.has(command.name)) {
        throw new Error(`[commands] two commands are named "${command.name}"`);
      }
      rejectBareEmptyStruct(`[commands] ${command.name}`, command.input);
      commands.set(command.name, command);
    }
    this.commands = commands;
  }

  /** Never mutated: a later change produces a new set. */
  get documents(): DocumentSet {
    return this.current.documents;
  }

  /** The files of the session's `kinds`. Never mutated either. */
  get data(): DataSet {
    return this.current.data;
  }

  /** Undefined for scenes, prefabs and files that are not edited here. */
  readonly kindOf = (file: string): DataKind | undefined => findDataKind(this.kinds, file);

  /** Every committed step, oldest first, including undone ones. */
  get history(): readonly HistoryEntry[] {
    return this.entries;
  }

  get log(): readonly LogEntry[] {
    return this.logEntries;
  }

  /** The open transaction, if any; a host whose client disappears must bail it. */
  get openTransaction(): { readonly source: Source; readonly label: string } | null {
    return this.transaction;
  }

  /** A document with its prefabs expanded, and its diagnostics. Cached per document version. */
  resolve(file: string): ResolvedDocument {
    return this.cache.get(this.current, file);
  }

  subscribe(listener: (event: ChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Validates and prepares one command without mutating session state or moving files on disk. */
  prepareRun(
    name: string,
    input: unknown,
    source: Source,
    options?: RunOptions,
  ): PreparedStep | null {
    this.assertNoTransaction();
    const idempotency = this.resolveIdempotency([{ name, input }], options, false);
    if (idempotency?.hit !== undefined) return null;
    return this.prepareSingle(name, input, source, idempotency);
  }

  /** Runs one command as its own undo step; null if it changed nothing. */
  run(name: string, input: unknown, source: Source, options?: RunOptions): HistoryEntry | null {
    this.assertNoTransaction();
    const idempotency = this.resolveIdempotency([{ name, input }], options, true);
    if (idempotency?.hit !== undefined) return idempotency.hit.entry;
    const step = this.prepareSingle(name, input, source, idempotency);
    if (!step) {
      if (idempotency) this.recordIdempotency(idempotency.key, idempotency.fingerprint, null);
      return null;
    }
    const versions = isFromDisk(source) ? new Map() : this.moveOnDisk(step.diskMoves);
    return step.commit(versions);
  }

  private prepareSingle(
    name: string,
    input: unknown,
    source: Source,
    idempotency: { readonly key: string; readonly fingerprint: string } | undefined,
  ): PreparedStep | null {
    const expectedRevision = this.revision;
    const before = this.current;
    const {
      call,
      moves,
      diskMoves,
      ops,
      files,
      editorRefEdits,
      diskRefEdits,
      diskContents,
      allowedIncompleteTargets,
    } = this.evaluate(name, input, source);
    if (ops.length === 0 && moves.length === 0 && diskMoves.length === 0) return null;
    if (!isFromDisk(source) && this.disk && diskMoves.length > 0) {
      assertNotSaved(this.disk, this, diskMoves);
    }
    const saved = this.savedBefore(diskMoves);
    return {
      kind: "commit",
      label: name,
      source,
      ops,
      moves,
      diskMoves,
      editorRefEdits,
      diskRefEdits,
      diskContents,
      commit: (versions = new Map()) => {
        this.assertRevision(expectedRevision, name);
        if (idempotency) {
          this.assertIdempotencyUnused(idempotency.key, idempotency.fingerprint);
        }
        this.revision++;
        this.noteMoves(moves);
        this.current = files;
        const entry = this.record(
          source,
          name,
          [call],
          moves,
          diskMoves,
          ops,
          before,
          undefined,
          editorRefEdits,
          diskRefEdits,
          allowedIncompleteTargets,
        );
        entry.versions = versions;
        entry.saved = saved;
        if (idempotency) {
          this.recordIdempotency(idempotency.key, idempotency.fingerprint, entry);
        }
        this.emit({
          kind: "commit",
          source,
          moves,
          ...(diskMoves.length > 0 && { diskMoves }),
          ops,
          entry,
        });
        return entry;
      },
    };
  }

  /** Non-destructive preview of one command: validates preconditions and returns diffs/impacts without committing. */
  dryRun(name: string, input: unknown, source: Source, options?: RunOptions): DryRunReport {
    return this.dryRunBatch([{ name, input }], source, options);
  }

  /** Non-destructive preview of a command batch: validates preconditions and returns diffs/impacts without committing. */
  dryRunBatch(
    commands: readonly CommandCall[],
    source: Source,
    options?: RunOptions & { readonly impact?: ImpactOptions | false },
  ): DryRunReport {
    this.assertNoTransaction();
    const idempotency = this.resolveIdempotency(commands, options, false);
    if (idempotency?.hit !== undefined) {
      return {
        changed: false,
        ops: [],
        moves: [],
        diskMoves: [],
        affectedFiles: [],
        entities: [],
        replay: true,
      };
    }
    if (commands.length === 0) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: "dryRunBatch requires at least one command",
      });
    }
    const renames: Array<(file: string, id: string) => string> = [];
    const dependencies = new Map<string, DependencyImpact>();
    const evaluated = this.evaluateBatch(
      commands,
      source,
      (map) => renames.push(map),
      options?.impact === false
        ? undefined
        : (item) => {
            dependencies.set(JSON.stringify([item.file, item.dependency]), item);
          },
    );
    if (!isFromDisk(source) && this.disk && evaluated.diskMoves.length > 0) {
      assertNotSaved(this.disk, this, evaluated.diskMoves);
      readVersions(this.disk, evaluated.diskMoves);
    }
    const report = this.buildDryRunReport(evaluated.ops, evaluated.moves, evaluated.diskMoves);
    if (options?.impact === false) return report;
    const impact = compareImpact({
      dependencies: [...dependencies.values()].sort(
        (a, b) => compareKeys(a.file, b.file) || compareKeys(a.dependency, b.dependency),
      ),
      before: this.documents,
      after: evaluated.files.documents,
      registry: this.registry,
      files: report.affectedFiles,
      previous: pathsAfter(invertMoves(report.moves)),
      rename: (file, id) => renames.reduce((value, map) => map(file, value), id),
      ...options?.impact,
    });
    return { ...report, impact };
  }

  /** Runs one or more commands atomically as a single undo step, with optional `idempotencyKey`. */
  runBatch(
    commands: readonly CommandCall[],
    source: Source,
    options?: RunBatchOptions,
  ): HistoryEntry | null {
    if (commands.length === 0) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: "runBatch requires at least one command",
      });
    }
    if (commands.length === 1 && options?.label === undefined) {
      const [only] = commands;
      return this.run(only!.name, only!.input, source, options);
    }
    this.assertNoTransaction();
    const idempotency = this.resolveIdempotency(commands, options, true);
    if (idempotency?.hit !== undefined) return idempotency.hit.entry;
    const label = options?.label ?? commands[0]!.name;
    const before = this.current;
    const {
      calls,
      moves,
      diskMoves,
      ops,
      files,
      editorRefEdits,
      diskRefEdits,
      allowedIncompleteTargets,
    } = this.evaluateBatch(commands, source);
    if (ops.length === 0 && moves.length === 0 && diskMoves.length === 0) {
      if (idempotency) this.recordIdempotency(idempotency.key, idempotency.fingerprint, null);
      return null;
    }
    if (!isFromDisk(source) && this.disk && diskMoves.length > 0) {
      assertNotSaved(this.disk, this, diskMoves);
    }
    const saved = this.savedBefore(diskMoves);
    const versions = isFromDisk(source) ? new Map() : this.moveOnDisk(diskMoves);
    this.revision++;
    this.noteMoves(moves);
    this.current = files;
    const entry = this.record(
      source,
      label,
      calls,
      moves,
      diskMoves,
      ops,
      before,
      undefined,
      editorRefEdits,
      diskRefEdits,
      allowedIncompleteTargets,
    );
    entry.versions = versions;
    entry.saved = saved;
    if (idempotency) {
      this.recordIdempotency(idempotency.key, idempotency.fingerprint, entry);
    }
    this.emit({
      kind: "commit",
      source,
      moves,
      ...(diskMoves.length > 0 && { diskMoves }),
      ops,
      entry,
    });
    return entry;
  }

  /** Effect boundary for `prepareRun`, surfacing `CommandError` in the typed error channel. */
  prepareRunEffect(
    name: string,
    input: unknown,
    source: Source,
    options?: RunOptions,
  ): Effect.Effect<PreparedStep | null, CommandError> {
    return captureCommandError(() => this.prepareRun(name, input, source, options));
  }

  /** Effect boundary for `run`, surfacing `CommandError` in the typed error channel. */
  runEffect(
    name: string,
    input: unknown,
    source: Source,
    options?: RunOptions,
  ): Effect.Effect<HistoryEntry | null, CommandError> {
    return captureCommandError(() => this.run(name, input, source, options));
  }

  /** Effect boundary for `dryRun`, surfacing `CommandError` in the typed error channel. */
  dryRunEffect(
    name: string,
    input: unknown,
    source: Source,
    options?: RunOptions,
  ): Effect.Effect<DryRunReport, CommandError> {
    return captureCommandError(() => this.dryRun(name, input, source, options));
  }

  /** Effect boundary for `dryRunBatch`, surfacing `CommandError` in the typed error channel. */
  dryRunBatchEffect(
    commands: readonly CommandCall[],
    source: Source,
    options?: RunOptions,
  ): Effect.Effect<DryRunReport, CommandError> {
    return captureCommandError(() => this.dryRunBatch(commands, source, options));
  }

  /** Effect boundary for `runBatch`, surfacing `CommandError` in the typed error channel. */
  runBatchEffect(
    commands: readonly CommandCall[],
    source: Source,
    options?: RunBatchOptions,
  ): Effect.Effect<HistoryEntry | null, CommandError> {
    return captureCommandError(() => this.runBatch(commands, source, options));
  }

  /** Effect boundary for `undo`, surfacing `CommandError` in the typed error channel. */
  undoEffect(source: Source): Effect.Effect<HistoryEntry | null, CommandError> {
    return captureCommandError(() => this.undo(source));
  }

  /** Effect boundary for `redo`, surfacing `CommandError` in the typed error channel. */
  redoEffect(source: Source): Effect.Effect<HistoryEntry | null, CommandError> {
    return captureCommandError(() => this.redo(source));
  }

  /**
   * Starts a transaction. Until it ends, every other command, undo and redo fails with
   * `TRANSACTION_OPEN`, so nothing can slip in between its first and last change.
   */
  begin(source: Source, label = "edit"): Transaction {
    this.assertNoTransaction();
    const token = { source, label };
    this.transaction = token;
    const before = this.current;
    const calls: CommandCall[] = [];
    const marks: Mark[] = [];
    const txAllowedTargets = new Set<string>();
    const checks: RemovalCheck[][] = [];
    const isOpen = () => this.transaction === token;
    const assertOpen = () => {
      if (!isOpen())
        throw new CommandError({
          code: "TRANSACTION_CLOSED",
          message: `"${label}" has already ended`,
        });
    };
    const backTo = (mark: Mark) => {
      const ops = diffFiles(this.current, mark);
      this.current = { documents: mark.documents, data: mark.data };
      this.revision++;
      calls.length = mark.commands;
      checks.length = mark.commands;
      txAllowedTargets.clear();
      for (const key of mark.allowedIncompleteTargets ?? []) {
        txAllowedTargets.add(key);
      }
      return ops;
    };
    return {
      get open() {
        return isOpen();
      },
      run: (name, input) => {
        assertOpen();
        const { call, moves, diskMoves, ops, files, allowedIncompleteTargets, removalChecks } =
          this.evaluateOn(this.current, name, input, source, false);
        if (moves.length > 0 || diskMoves.length > 0) {
          const message = `${name} moves files on disk, so it has to be a step of its own`;
          throw new CommandError({ code: "NOT_ALLOWED", message });
        }
        this.applyStepAllowedTargets(
          txAllowedTargets,
          this.current,
          files,
          allowedIncompleteTargets,
        );
        if (ops.length === 0) return;
        calls.push(call);
        checks.push(removalChecks);
        this.current = files;
        this.revision++;
        this.emit({ kind: "update", source, moves, ops });
      },
      mark: () => {
        assertOpen();
        const mark: Mark = {
          ...this.current,
          commands: calls.length,
          ...(txAllowedTargets.size > 0 && { allowedIncompleteTargets: [...txAllowedTargets] }),
        };
        marks.push(mark);
        return mark;
      },
      bailTo: (mark) => {
        assertOpen();
        const index = marks.indexOf(mark);
        if (index < 0) {
          throw new CommandError({
            code: "INVALID_MARK",
            message: `this mark is not on the way back in "${label}"`,
          });
        }
        marks.length = index + 1;
        const ops = backTo(mark);
        if (ops.length > 0) this.emit({ kind: "bail", source, moves: [], ops });
      },
      bail: () => {
        assertOpen();
        const ops = backTo({ ...before, commands: 0 });
        this.transaction = null;
        this.emit({ kind: "bail", source, moves: [], ops });
      },
      commit: () => {
        assertOpen();
        const committedAllowed = this.filterAllowedRemovedTargets(
          before,
          this.current,
          txAllowedTargets,
        );
        if (!isFromDisk(source)) {
          this.assertLinks(before, this.current);
          this.assertTargetsRemovable(
            `cannot commit "${label}"`,
            before,
            this.current,
            undefined,
            committedAllowed.size > 0 ? committedAllowed : undefined,
            checks.flat(),
          );
        }
        this.transaction = null;
        const ops = diffFiles(before, this.current);
        if (ops.length === 0) return null;
        this.revision++;
        const entry = this.record(
          source,
          label,
          calls,
          [],
          [],
          ops,
          before,
          undefined,
          undefined,
          undefined,
          committedAllowed.size > 0 ? [...committedAllowed] : undefined,
        );
        this.emit({ kind: "commit", source, moves: [], ops: [], entry });
        return entry;
      },
    };
  }

  canUndo(source: Source): boolean {
    return (this.stacks.get(source)?.undo.length ?? 0) > 0;
  }

  canRedo(source: Source): boolean {
    return (this.stacks.get(source)?.redo.length ?? 0) > 0;
  }

  /** Whether the next `undo` or `redo` of `source` moves files or rewrites references on disk. */
  willTouchDisk(kind: "undo" | "redo", source: Source): boolean {
    const stacks = this.stacks.get(source);
    const entry = (kind === "undo" ? stacks?.undo : stacks?.redo)?.at(-1);
    if (!entry) return false;
    return (
      entry.moves.length > 0 ||
      (entry.diskMoves?.length ?? 0) > 0 ||
      (entry.editorRefEdits?.size ?? 0) > 0 ||
      (entry.diskRefEdits?.size ?? 0) > 0
    );
  }

  /**
   * Takes back the last step of `source`; null if there is none. If another source has changed the same
   * values since, or something now depends on them, it throws `CONFLICT` and changes nothing.
   */
  undo(source: Source): HistoryEntry | null {
    return this.travel("undo", source);
  }

  redo(source: Source): HistoryEntry | null {
    return this.travel("redo", source);
  }

  /**
   * Takes back one step of anybody, also one that is not the last, as a new step of `source`. Throws `CONFLICT` if a later
   * step wrote to the same place or depends on it, or if it is about files that have another name now.
   */
  undoStep(id: number, source: Source): HistoryEntry | null {
    this.assertNoTransaction();
    const entry = this.entries.find((step) => step.id === id);
    if (!entry?.applied)
      throw new CommandError({ code: "NOT_ALLOWED", message: "there is no such step to undo" });
    const files = new Set(entry.ops.map((op) => op.file));
    const isMoved = this.entries.some(
      (e) => e.applied && e.id > id && e.moves.some(({ from }) => files.has(from)),
    );
    if (entry.moves.length > 0 || (entry.diskMoves?.length ?? 0) > 0 || isMoved) {
      throw new CommandError({
        code: "CONFLICT",
        message: `cannot undo "${entry.label}" alone: files were renamed`,
      });
    }
    const before = this.current;
    const next = this.applyOver(entry, "undo", []);
    const ops = diffFiles(before, next);
    if (ops.length === 0) return null;
    this.assertDeletable(`cannot undo "${entry.label}"`, before, next, [], entry.before);
    if (!isFromDisk(source)) {
      this.assertTargetsRemovable(`cannot undo "${entry.label}"`, before, next, entry.before);
    }
    this.assertSpelling(before, next, []);
    this.current = next;
    this.revision++;
    const label = "history.undoStep";
    const calls = [...files].map((file) => ({ name: label, input: { file, step: id } }));
    const revert = this.record(source, label, calls, [], [], ops, before, id);
    this.emit({ kind: "commit", source, moves: [], ops, entry: revert });
    return revert;
  }

  /** Gives up on undoing the last step of `source` (after a conflict), to reach the ones before it. */
  discardUndo(source: Source): void {
    this.assertNoTransaction();
    if (this.stacks.get(source)?.undo.pop()) {
      this.revision++;
      this.logEntries.push({ kind: "discardUndo", source });
    }
  }

  /**
   * Forgets the undo and redo steps of a source that is gone, e.g. a closed tab. Its changes stay.
   * An open transaction of it has to be bailed first.
   */
  dropSource(source: Source): void {
    if (this.transaction?.source === source) this.assertNoTransaction();
    if (this.stacks.delete(source)) {
      this.revision++;
      this.logEntries.push({ kind: "dropSource", source });
    }
  }

  /**
   * For a save that is about to replace `file` on disk with what the session has now; `written` is how the two differ. Call
   * the result once that is done: from then on undo and redo change on disk what this save took there from their steps.
   */
  prepareSave(file: string, written: readonly DocumentOp[]): () => void {
    const changed = diskEditsAfterSave(this.entries, file, written, this.assetsDir);
    return () => {
      let updated = false;
      for (const entry of this.entries) {
        const edits = changed.get(entry.id);
        // The same save may have written other files of this step since.
        if (edits) {
          const all = [...new Map([...(entry.diskRefEdits ?? []), ...edits])];
          entry.diskRefEdits = new Map(all.filter(([, list]) => list.length > 0));
          updated = true;
        }
      }
      if (updated) this.revision++;
    };
  }

  /** Validates and prepares an `undo` or `redo` step without mutating session state or moving files on disk. */
  prepareTravel(kind: "undo" | "redo", source: Source): PreparedStep | null {
    this.assertNoTransaction();
    const expectedRevision = this.revision;
    const undoing = kind === "undo";
    const stacks = this.stacks.get(source);
    const from = undoing ? stacks?.undo : stacks?.redo;
    const entry = from?.at(-1);
    if (!stacks || !from || !entry) return null;
    const moves = undoing ? invertMoves(entry.moves) : entry.moves;
    const recordedDiskMoves = entry.diskMoves ?? [];
    const { disk } = this;
    // Somebody else may have written the folders in another case since.
    const diskMoves = disk
      ? (undoing ? invertMoves(recordedDiskMoves) : recordedDiskMoves).map(({ from, to }) => ({
          from: disk.spelling?.(from) ?? from,
          to,
        }))
      : [];
    const after = pathsAfter(moves);
    const before = pathsAfter(invertMoves(moves));
    const mapEdits = (recorded: ReadonlyMap<string, readonly RefEdit[]> | undefined) =>
      undoing
        ? new Map(
            [...(recorded ?? [])].map(([file, edits]) => [
              after(file),
              invertRefEdits(edits, this.assetsDir),
            ]),
          )
        : new Map(recorded ?? []);
    const editorRefEdits = mapEdits(entry.editorRefEdits);
    const diskRefEdits = mapEdits(entry.diskRefEdits);
    // Editor-side RefEdit precondition: every recorded editor location must still hold the value the step wrote.
    for (const [postFile, edits] of editorRefEdits) {
      const preFile = before(postFile);
      const content = this.documents.get(preFile) ?? this.data.get(preFile);
      if (!content) {
        throw new CommandError({
          code: "CONFLICT",
          message: `cannot ${kind} "${entry.label}": ${preFile} is gone`,
          issues: [{ file: preFile, path: "", message: GONE }],
        });
      }
      const bad = checkRefEdits(content, edits, this.assetsDir, preFile);
      if (bad.length > 0) {
        throw new CommandError({
          code: "CONFLICT",
          message: `cannot ${kind} "${entry.label}": changed since`,
          issues: bad,
        });
      }
    }
    const files = this.applyOver(entry, kind, moves);
    const changes = diffFiles(moveFiles(this.current, moves), files);
    const goal = undoing ? entry.before : entry.after;
    const saved = this.savedBefore(diskMoves);
    if (!isFromDisk(source)) {
      this.assertDeletable(`cannot ${kind} "${entry.label}"`, this.current, files, moves, goal);
      this.assertTargetsRemovable(
        `cannot ${kind} "${entry.label}"`,
        this.current,
        files,
        goal,
        kind === "redo" && entry.allowedIncompleteTargets?.length
          ? new Set(entry.allowedIncompleteTargets)
          : undefined,
      );
      this.assertSpelling(this.current, files, moves, diskMoves);
      if (this.disk && (moves.length > 0 || diskMoves.length > 0)) {
        assertNotSaved(this.disk, this, diskMoves);
        for (const { from: src, to: dst } of diskMoves) {
          if (!isStaged(src) && !isStaged(dst) && this.disk.version(src) === null) {
            throw new CommandError({
              code: "CONFLICT",
              message: `cannot ${kind} "${entry.label}": ${src} is no longer on disk`,
              issues: [{ file: src, path: "", message: "is no longer on disk" }],
            });
          }
        }
      }
    }
    return {
      kind,
      label: entry.label,
      source,
      ops: changes,
      moves,
      diskMoves,
      knownVersions: entry.versions,
      editorRefEdits,
      diskRefEdits,
      diskContents: new Map(),
      goals: [goal, ...(entry.saved ? [entry.saved] : [])],
      commit: (versions = new Map()) => {
        this.assertRevision(expectedRevision, entry.label);
        this.revision++;
        entry.versions = versions;
        entry.saved = saved;
        if (
          !moves.length &&
          entry.commands.some((call) => this.commands.get(call.name)?.restoreReferences)
        )
          entry.ops = undoing ? invertOps(changes) : changes;
        entry.authored = this.authored(entry);
        this.noteMoves(moves);
        entry.time = this.time;
        from.pop();
        (undoing ? stacks.redo : stacks.undo).push(entry);
        entry.applied = !undoing;
        entry.before = undoing ? files : this.current;
        entry.after = undoing ? this.current : files;
        this.current = files;
        this.logEntries.push({ kind, source });
        this.emit({
          kind,
          source,
          moves,
          ...(diskMoves.length > 0 && { diskMoves }),
          ops: changes,
          entry,
        });
        return entry;
      },
    };
  }

  private travel(kind: "undo" | "redo", source: Source): HistoryEntry | null {
    const step = this.prepareTravel(kind, source);
    if (!step) return null;
    const versions = isFromDisk(source)
      ? new Map()
      : this.moveOnDisk(step.diskMoves, step.knownVersions);
    return step.commit(versions);
  }

  /** Begins the next moment. */
  private noteMoves(moves: readonly FileMove[]): void {
    this.time++;
    const sameName = sameNameOn(this.disk);
    for (const { from } of moves) this.left.set(sameName(from), this.time);
    for (const { to } of moves) this.left.delete(sameName(to));
  }

  /**
   * Where `content` names files that steps have moved away after `time`, if there is nothing at their old path. Of prefabs
   * the document itself says so.
   */
  namesOfMoved(file: string, content: SourceDocument | DataRoot, time = 0): MovedReference[] {
    if (this.left.size === 0) return [];
    const sameName = sameNameOn(this.disk);
    const isData = this.kindOf(file) !== undefined;
    const users = {
      documents: new Map(isData ? [] : [[file, content as SourceDocument]]),
      data: new Map(isData ? [[file, content as DataRoot]] : []),
      registry: this.registry,
      kindOf: this.kindOf,
    };
    const moved: MovedReference[] = [];
    eachReference(users, (reference) => {
      if (reference.kind === "prefab") return;
      for (const target of filesAt(reference, this.assetsDir)) {
        const name = sameName(target);
        if ((this.left.get(name) ?? 0) <= time) continue;
        moved.push({
          name,
          issue: { file, path: jsonPointer(reference.path), message: `names ${target}` },
        });
      }
    });
    if (moved.length === 0) return [];
    const files = this.disk?.list() ?? [...this.documents.keys(), ...this.data.keys()];
    const there = new Set(files.map(sameName));
    return moved.filter(({ name }) => !there.has(name));
  }

  private moveOnDisk(moves: readonly FileMove[], known?: Versions): Versions {
    const { disk } = this;
    if (!disk || moves.length === 0) return new Map();
    assertNotSaved(disk, this, moves);
    const versions = readVersions(disk, moves, known);
    moveOnDisk(disk, moves);
    return versions;
  }

  /**
   * No file goes that an import would bring back without what was added to it, or that another one names. `goal` is the
   * state that undo goes back to: what was broken there may be broken again.
   */
  private assertDeletable(
    what: string,
    base: Files,
    next: Files,
    moves: readonly FileMove[],
    goal?: Files,
  ): void {
    const { registry, kindOf, assetsDir } = this;
    const current = moveFiles(base, moves);
    const isGone = (file: string) => !next.documents.has(file) && !next.data.has(file);
    const gone = [...current.documents.keys(), ...current.data.keys()].filter(isGone);
    const usesOf = (files: Files, file: string) =>
      assetUses({ ...files, registry, kindOf, assetsDir }, file, sameNameOn(this.disk));
    const issues = gone.flatMap((file): DocumentIssue[] => {
      const owner = this.disk?.ownerOf?.(file);
      if (owner !== undefined) return [{ file, path: "", message: owner }];
      const known = new Set(goal && usesOf(goal, file).map((use) => use.file + use.path));
      return usesOf(next, file)
        .filter((use) => !known.has(use.file + use.path))
        .map((use) => ({ file: use.file, path: use.path, message: `names ${file}` }));
    });
    if (issues.length === 0) return;
    const reasons = issues.map(
      ({ file, path, message }) => `${file}${path && `#${path}`}: ${message}`,
    );
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${what}: it would delete ${gone.join(", ")}\n${reasons.join("\n")}`,
      issues,
    });
  }

  private removedTargetKeysBetween(before: Files, after: Files): readonly string[] {
    const beforeTargets = definedTargetsIn(before.data, this.kindOf);
    if (beforeTargets.size === 0) return [];
    const afterTargets = definedTargetsIn(after.data, this.kindOf);
    const keys: string[] = [];
    for (const [key] of beforeTargets) {
      if (!afterTargets.has(key)) keys.push(key);
    }
    return keys;
  }

  private applyStepAllowedTargets(
    allowed: Set<string>,
    stepBefore: Files,
    stepAfter: Files,
    stepAllowed: readonly string[] | undefined,
  ): void {
    const beforeTargets = definedTargetsIn(stepBefore.data, this.kindOf);
    const afterTargets = definedTargetsIn(stepAfter.data, this.kindOf);
    // Any target introduced (or re-introduced) by a step loses prior deletion opt-in so a later unopted deletion still blocks.
    for (const key of afterTargets.keys()) {
      if (!beforeTargets.has(key)) allowed.delete(key);
    }
    if (stepAllowed) {
      for (const key of stepAllowed) allowed.add(key);
    }
  }

  private filterAllowedRemovedTargets(
    before: Files,
    after: Files,
    allowed: ReadonlySet<string>,
  ): ReadonlySet<string> {
    if (allowed.size === 0) return allowed;
    const filtered = new Set<string>();
    for (const key of this.removedTargetKeysBetween(before, after)) {
      if (allowed.has(key)) filtered.add(key);
    }
    return filtered;
  }

  private projectView(files: Files): ProjectView {
    return new Draft(
      files.documents,
      files.data,
      editingRegistry(this.baseRegistry, files.data, this.kinds),
      this.cache,
      this.kindOf,
      this.assetsDir,
      null,
    );
  }

  /** Commands already know the changed files. Undo and redo apply operations directly. */
  private removalChecks(
    before: Files,
    next: Files,
    files: Iterable<string> = new Set([...before.data.keys(), ...next.data.keys()]),
    report?: (impact: DependencyImpact) => void,
  ): RemovalCheck[] {
    const checks: RemovalCheck[] = [];
    for (const file of files) {
      const previous = before.data.get(file);
      const current = next.data.get(file);
      if (previous === current) continue;
      const kind = this.kindOf(file);
      const checkEdit = kind?.checkEdit;
      if (checkEdit)
        checks.push((final) => checkEdit(final, file, this.current.data.get(file), report));
      const check = previous && kind?.removalCheck?.(previous, current);
      if (check) checks.push(check);
    }
    return checks;
  }

  /** A batch may attach a file and change its profile in either order. Check only the final pair. */
  private assertAssetBindings(before: Files, next: Files, goal?: Files): void {
    if (!this.kinds.some((kind) => kind.assetIssues)) return;
    const changedAssets =
      before.data !== next.data &&
      changedFiles(before.data, next.data).some((file) => this.kindOf(file)?.assetIssues);
    const documents = changedAssets
      ? next.documents
      : new Map([...next.documents].filter(([file, doc]) => before.documents.get(file) !== doc));
    const issues: DocumentIssue[] = [];
    // Only source documents contain component fields, including nested prefab overrides.
    const users = {
      documents,
      data: new Map(),
      registry: editingRegistry(this.baseRegistry, next.data, this.kinds),
      kindOf: this.kindOf,
    };
    eachReference(users, (ref) => {
      if (ref.kind !== "asset") return;
      const { file, field } = ref.use;
      const check = assetIssueFor(this.kinds, field);
      if (!check) return;
      const [asset] = filesAt(ref, this.assetsDir);
      if (!asset) return;
      const message = check(next.data.get(asset));
      if (!message) return;
      const known = (state: Files) =>
        getAt(state.documents.get(file), ref.path) === ref.written &&
        check(state.data.get(asset)) === message;
      if (known(before) || (goal && known(goal))) return;
      issues.push({ file, path: jsonPointer(ref.path), message: `${asset}: ${message}` });
    });
    if (issues.length) {
      throw new CommandError({
        code: "INVALID_DOCUMENT",
        message: new DocumentError({ issues }).message,
        issues,
      });
    }
  }

  /**
   * Ensures removing any defined content target (table row ID or source message key) leaves zero
   * residual references in documents/data and satisfies the external disk/code-coverage guard.
   * Extracts pre-transition targets using `before`'s real paths (never after `moveFiles`).
   */
  private assertTargetsRemovable(
    what: string,
    before: Files,
    next: Files,
    goal?: Files,
    allowIncompleteCoverageTargets?: ReadonlySet<string>,
    checks = this.removalChecks(before, next),
  ): void {
    this.assertAssetBindings(before, next, goal);
    if (checks.length) {
      const final = this.projectView(next);
      const historyGoal = goal && this.projectView(goal);
      for (const check of checks) check(final, historyGoal);
    }
    const beforeTargets = definedTargetsIn(before.data, this.kindOf);
    if (beforeTargets.size === 0) return;
    const afterTargets = definedTargetsIn(next.data, this.kindOf);
    const removed = [...beforeTargets.entries()]
      .filter(([key]) => !afterTargets.has(key))
      .map(([, entry]) => entry);
    if (removed.length === 0) return;

    const removedKeys = new Set(removed.map((entry) => contentTargetKey(entry.target)));
    const removedTargets = removed.map((entry) => entry.target);
    const tableNames = knownTableNames(next.data, this.kindOf, removedTargets);
    const refIdentity = (target: ContentTarget, file: string, path: readonly string[]) =>
      `${contentTargetKey(target)}\n${file}\n${jsonPointer(path)}`;
    const knownInGoal = goal
      ? new Set(
          contentRefsInFiles(goal, this.registry, this.kindOf, tableNames)
            .filter((ref) => removedKeys.has(contentTargetKey(ref.target)))
            .map((ref) => refIdentity(ref.target, ref.file, ref.path)),
        )
      : null;

    const residual = contentRefsInFiles(next, this.registry, this.kindOf, tableNames).filter(
      (ref) =>
        removedKeys.has(contentTargetKey(ref.target)) &&
        !knownInGoal?.has(refIdentity(ref.target, ref.file, ref.path)),
    );
    if (residual.length > 0) {
      const issues: DocumentIssue[] = residual.map((ref) => ({
        file: ref.file,
        path: jsonPointer(ref.path),
        message: `still references ${formatContentTarget(ref.target)}`,
      }));
      const summary = removedTargets.map(formatContentTarget).join(", ");
      const reasons = issues.map(
        ({ file, path, message }) => `${file}${path && `#${path}`}: ${message}`,
      );
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${what}: it would remove ${summary}\n${reasons.join("\n")}`,
        issues,
      });
    }

    if (!this.targetGuard) return;

    let onDiskRemoved: ContentTarget[];
    if (this.disk) {
      const savedData = this.disk.saved().data;
      const savedTargets = definedTargetsIn(savedData, this.kindOf);
      const diskFiles = new Set(this.disk.list());
      onDiskRemoved = removed
        .filter(({ target, file }) => {
          const key = contentTargetKey(target);
          if (savedTargets.has(key)) return true;
          const diskPath = this.disk?.diskPathOf?.(file) ?? file;
          // If the defining file exists on disk yet is absent from `savedData`, it is invalid/unreadable on disk -> fail closed.
          return diskFiles.has(diskPath) && !savedData.has(file);
        })
        .map((entry) => entry.target);
    } else {
      onDiskRemoved = removed
        .filter(({ target }) => this.initialTargets.has(contentTargetKey(target)))
        .map((entry) => entry.target);
    }

    const decision = this.targetGuard.checkRemovable({
      what,
      removed: removedTargets,
      onDiskRemoved,
      ...(allowIncompleteCoverageTargets && allowIncompleteCoverageTargets.size > 0
        ? { allowIncompleteCoverageTargets }
        : {}),
    });
    if (!decision.ok) {
      const summary = removedTargets.map(formatContentTarget).join(", ");
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: decision.reason ?? `${what}: cannot remove ${summary}`,
        issues: decision.issues ?? [],
      });
    }
  }

  /**
   * References lead to every file in the assets folder. What is new in the path that a file comes to is something that they
   * can say: see `canBeRenamed`. Undo and redo choose no names, they bring back those that were there.
   */
  private assertNameable(
    base: Files,
    next: Files,
    moves: readonly FileMove[],
    edits: ReadonlyMap<string, readonly RefEdit[]>,
  ): void {
    const folder = this.assetsDir === "" ? "" : `${this.assetsDir}/`;
    /** Its path in the assets folder, for references; null if it is not there. */
    const keyOf = (file: string) =>
      file.startsWith(folder) && !isStaged(file) ? assetKeyOf(file, this.assetsDir) : null;
    const isRefused = (from: string | null, to: string) => {
      const key = keyOf(to);
      return key !== null && !canBeRenamed(from, key);
    };
    const { documents, data } = moveFiles(base, moves);
    const created = [...next.documents.keys(), ...next.data.keys()]
      .filter((file) => !documents.has(file) && !data.has(file))
      .filter((file) => isRefused(null, file));
    // Without a disk only the references show that a picture gets another name.
    const renamed = [...moves, ...[...edits.values()].flat()]
      .filter(({ from, to }) => isRefused(keyOf(from), to))
      .map(({ to }) => to);
    const bad = [...new Set([...created, ...renamed])];
    if (bad.length === 0) return;
    const message = 'is no path that references can hold: "#" ends a path, and "fx:" begins a URL';
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${bad.join(", ")} ${message}`,
      issues: bad.map((file) => ({ file, path: "", message })),
    });
  }

  /**
   * A new document is no other way to write a file or folder that is there: the two would be one on disk. Nor does anything come
   * to a path that is another way to write one that a save has yet to make.
   */
  private assertSpelling(
    base: Files,
    next: Files,
    sessionMoves: readonly FileMove[],
    diskMoves: readonly FileMove[] = sessionMoves,
  ): void {
    const { disk } = this;
    if (!disk?.spelling) return;
    const { documents, data } = moveFiles(base, sessionMoves);
    const files = [...next.documents.keys(), ...next.data.keys()];
    const created = files.filter((file) => !documents.has(file) && !data.has(file));
    const arrivingSession = new Set([...created, ...sessionMoves.map(({ to }) => to)]);
    const arriving = new Set([...created, ...diskMoves.map(({ to }) => to)]);
    if (arriving.size === 0) return;
    const taken = (file: string, other: string) => {
      const issue = { file: other, path: "", message: "exists already" };
      return new CommandError({
        code: "TARGET_EXISTS",
        message: `on disk ${file} is ${other}`,
        issues: [issue],
      });
    };
    const there = new Set(disk.list());
    for (const file of created) {
      // Also if nobody may look into what is there.
      if (there.has(file) || there.has(`${file}/`)) continue;
      const spelled = disk.spelling(file);
      if (spelled !== file) throw taken(file, spelled);
    }
    const unsaved = files
      .filter((file) => !arrivingSession.has(file))
      .map((file) => disk.diskPathOf?.(file) ?? file)
      .filter((diskFile) => !there.has(diskFile) && !arriving.has(diskFile));
    const sameName = sameNameOn(disk);
    /** Every file and folder as it is written, by what is the same on disk. */
    const known = new Map<string, string>();
    for (const file of [...unsaved, ...arriving]) {
      const parts = file.split("/");
      for (let depth = 1; depth <= parts.length; depth++) {
        const path = parts.slice(0, depth).join("/");
        const same = known.get(sameName(path));
        if (same === undefined) known.set(sameName(path), path);
        else if (same !== path && arriving.has(file)) throw taken(file, same);
      }
    }
  }

  private applyOver(entry: Entry, kind: "undo" | "redo", moves: readonly FileMove[]): Files {
    const conflict = (message: string, issues?: readonly DocumentIssue[]) =>
      new CommandError({
        code: "CONFLICT",
        message: `cannot ${kind} "${entry.label}": ${message}`,
        ...(issues !== undefined && { issues }),
      });
    const after = pathsAfter(moves);
    const before = pathsAfter(invertMoves(moves));
    // Both with the paths this ends with.
    const ops =
      kind === "undo"
        ? invertOps(entry.ops).map((op) => ({ ...op, file: after(op.file) }))
        : entry.ops;
    const current = moveFiles(this.current, moves);
    // Comparing values is not enough: another source may have changed one away and back on purpose.
    const later = this.entries.filter((e) => e.applied && e.id > entry.id);
    this.assertMovable(moves, later, conflict);
    const firstWriter = ops.length > 1 && later.length > 0 ? laterWriters(later) : undefined;
    for (const op of ops) {
      const now = { ...op, file: before(op.file) };
      const other = firstWriter
        ? firstWriter(now)
        : later.find((e) => e.ops.some((o) => opsOverlap(o, now)));
      const value = this.kindOf(op.file)
        ? getData(current.data.get(op.file), op.path)
        : getAt(current.documents.get(op.file), op.path);
      if (!other && dataEqual(value, op.before)) continue;
      const who = other ? `"${other.label}" by ${other.source}` : "another change";
      const message = `${who} changed it later`;
      throw conflict(message, [issueAt(now, message)]);
    }
    const [start, goal] =
      kind === "undo" ? [entry.after, entry.before] : [entry.before, entry.after];
    const data = this.applyData(
      ops.filter((op) => this.kindOf(op.file)),
      current.data,
      applyMoves(start.data, moves),
      goal.data,
      conflict,
    );
    const written = writeOps(
      current.documents,
      ops.filter((op) => !this.kindOf(op.file)),
    );
    if ("failed" in written) {
      throw conflict(GONE, [issueAt(written.failed, GONE)]);
    }
    // The same object as before the step, so that a host can write the same text again.
    let documents = new Map(written.documents);
    for (const file of new Set(ops.map((op) => op.file))) {
      const known = goal.documents.get(file);
      if (known && dataEqual(documents.get(file), known)) documents.set(file, known);
    }
    if (kind === "undo") {
      for (const call of [...entry.commands].reverse()) {
        const restore = this.commands.get(call.name)?.restoreReferences;
        if (!restore) continue;
        const draft = new Draft(
          documents,
          data,
          editingRegistry(this.baseRegistry, data, this.kinds),
          this.cache,
          this.kindOf,
          this.assetsDir,
          null,
        );
        restore(draft, this.projectView(current), this.projectView(goal), call.input);
        const restored = new Map(draft.documents);
        for (const file of changedFiles(documents, draft.documents)) {
          const doc = draft.documents.get(file);
          if (doc) restored.set(file, normalizeDocument(doc, file, draft.registry));
        }
        documents = restored;
      }
    }
    const next = { documents, data };
    const sameName = sameNameOn(this.disk);
    const arriving = new Set(moves.map(({ to }) => sameName(to)));
    const stale = [...new Set(ops.map((op) => op.file))].flatMap((file) => {
      const content = documents.get(file) ?? data.get(file);
      const now = current.documents.get(file) ?? current.data.get(file);
      if (!content) return [];
      const known = new Set(now && this.namesOfMoved(file, now, entry.time).map(referenceKey));
      return this.namesOfMoved(file, content, entry.time)
        .filter((ref) => !arriving.has(ref.name) && !known.has(referenceKey(ref)))
        .map(({ issue }) => issue);
    });
    if (stale.length > 0) throw conflict("what it names was moved later", stale);
    const left = moveFiles(start, moves);
    const others = [
      ...changedFiles(left.documents, current.documents),
      ...changedFiles(left.data, current.data),
    ];
    if (others.length === 0) return next;

    // Another source may have built on this entry without touching it: parented something to an
    // entity it created, or placed an instance of its prefab. Or it has taken back what this one
    // was built on.
    const changed = new Set([...ops.map((op) => op.file), ...moves.map(({ to }) => to)]);
    const files = new Set([
      ...dependentsOf([documents], changed),
      ...[...dependentsOf([this.documents], new Set([...changed].map(before)))].map(after),
    ]);
    let broken: readonly DocumentIssue[];
    try {
      if (this.registryChanged(this.current, next)) {
        for (const file of next.documents.keys()) files.add(file);
      }
      const known = new Set(
        [
          ...this.diagnose(this.current, new Set([...files].map(before))).map((d) => ({
            ...d,
            file: after(d.file),
          })),
          ...this.diagnose(goal, files),
        ].map(diagnosticKey),
      );
      // What it changed inside an instance does not fit once that has been made local.
      for (const file of changedFiles(current.documents, documents)) {
        this.normalizeChanged(file, current.documents, documents);
      }
      broken = this.diagnose(next, files).filter((d) => !known.has(diagnosticKey(d)));
    } catch (error) {
      // A later edit can introduce a prefab cycle or a duplicate catalog entry.
      if (!(error instanceof DocumentError)) throw error;
      broken = error.issues;
    }
    if (broken.length === 0) broken = this.lostUses(next, goal, others, moves, entry.time);
    if (broken.length > 0) throw conflict("a later change depends on it", broken);
    return next;
  }

  private assertMovable(
    moves: readonly FileMove[],
    later: readonly Entry[],
    conflict: (message: string, issues: readonly DocumentIssue[]) => CommandError,
  ): void {
    const leaving = new Set(moves.map(({ from }) => from));
    const exists = (file: string) => this.documents.has(file) || this.data.has(file);
    for (const { from, to } of moves) {
      const other = later.find((e) => e.moves.some((m) => m.from === from));
      const message = other
        ? `"${other.label}" by ${other.source} moved ${from} later`
        : exists(to) && !leaving.has(to)
          ? `there is another ${to} now`
          : this.isDocument(from) && !exists(from)
            ? `${from} no longer exists`
            : null;
      if (message !== null) throw conflict(message, [{ file: from, path: "", message }]);
    }
  }

  private isDocument(file: string): boolean {
    return documentKind(file) !== null || this.kindOf(file) !== undefined;
  }

  /** References in files changed since `entry` to files that `moves` takes away, unless `goal` had them untouched since. */
  private lostUses(
    next: Files,
    goal: Files,
    changedSince: readonly string[],
    moves: readonly FileMove[],
    sinceTime: number,
  ): DocumentIssue[] {
    if (moves.length === 0 || changedSince.length === 0) return [];
    const { registry, kindOf, assetsDir } = this;
    const sameName = sameNameOn(this.disk);
    const gone = new Set(moves.map(({ from }) => sameName(from)));
    for (const { to } of moves) gone.delete(sameName(to));
    if (gone.size === 0) return [];
    const subset: AssetUsers = {
      documents: new Map(
        changedSince.flatMap((f) => {
          const doc = next.documents.get(f);
          return doc ? [[f, doc] as const] : [];
        }),
      ),
      data: new Map(
        changedSince.flatMap((f) => {
          const dat = next.data.get(f);
          return dat !== undefined ? [[f, dat] as const] : [];
        }),
      ),
      registry,
      kindOf,
      assetsDir,
    };
    const after = pathsAfter(moves);
    const touchedSince = this.entries.filter((e) => e.time > sinceTime);
    const issues: DocumentIssue[] = [];
    eachReference(subset, (reference) => {
      const { file } = reference.use;
      const goalContent = goal.documents.get(file) ?? goal.data.get(file);
      for (const { slot, file: slotFile } of fileSlots(reference, assetsDir)) {
        const name = sameName(slotFile);
        if (!gone.has(name)) continue;
        let hadInGoal = false;
        if (goalContent !== undefined) {
          if (reference.key) {
            const obj = getData(goalContent, reference.path.slice(0, -1));
            const keyName = reference.path.at(-1);
            hadInGoal = keyName !== undefined && isDataObject(obj) && Object.hasOwn(obj, keyName);
          } else {
            const written = getData(goalContent, reference.path);
            hadInGoal =
              typeof written === "string" &&
              fileSlots({ kind: reference.kind, written }, assetsDir).some(
                (s) => s.slot === slot && sameName(s.file) === name,
              );
          }
        }
        const touched =
          !hadInGoal ||
          touchedSince.some((e) =>
            e.ops.some(
              (op) =>
                after(op.file) === file && opsOverlap(op, { file: op.file, path: reference.path }),
            ),
          );
        if (touched) {
          issues.push({ file, path: jsonPointer(reference.path), message: `names ${slotFile}` });
        }
      }
    });
    return issues;
  }

  private applyData(
    ops: readonly DocumentOp[],
    current: DataSet,
    from: DataSet,
    goal: DataSet,
    conflict: (message: string, issues: readonly DocumentIssue[]) => CommandError,
  ): DataSet {
    const next = new Map(current);
    for (const file of new Set(ops.map((op) => op.file))) {
      let after = goal.get(file);
      const now = current.get(file);
      if (now !== from.get(file)) {
        // Somebody changed other parts of the file since; together the two can be invalid.
        const mine = ops.filter((op) => op.file === file);
        const written = writeDataOps(current, mine);
        if ("failed" in written) throw conflict(GONE, [issueAt(written.failed, GONE)]);
        try {
          after = this.normalizeData(file, now, written.data.get(file));
        } catch (error) {
          if (!(error instanceof DocumentError)) throw error;
          throw conflict("a later change depends on it", error.issues);
        }
      }
      if (after) next.set(file, after);
      else next.delete(file);
    }
    return next;
  }

  private normalizeData(
    file: string,
    now: DataRoot | undefined,
    data: DataRoot | undefined,
  ): DataRoot | undefined {
    if (data === undefined || data === now) return data;
    const kind = this.kindOf(file);
    if (!kind) throw new Error(`[commands] the session has no data kind for ${file}`);
    return shareData(now, kind.normalize(data, file, now));
  }

  private diagnose(project: Files, files: ReadonlySet<string>): Diagnostic[] {
    return [...files].flatMap((file) =>
      project.documents.has(file) ? this.cache.get(project, file).diagnostics : [],
    );
  }

  private assertNoTransaction(): void {
    if (!this.transaction) return;
    const { source, label } = this.transaction;
    throw new CommandError({
      code: "TRANSACTION_OPEN",
      message: `"${label}" by ${source} is still in progress`,
    });
  }

  private assertRevision(expected: number, label: string): void {
    this.assertNoTransaction();
    if (this.revision !== expected) {
      throw new CommandError({
        code: "CONFLICT",
        message: `cannot commit "${label}": session changed since this step was prepared`,
      });
    }
  }

  private savedBefore(diskMoves: readonly FileMove[]): Files | undefined {
    return diskMoves.length > 0 ? this.disk?.saved() : undefined;
  }

  private authored({
    ops,
    editorRefEdits = new Map(),
    diskRefEdits = new Map(),
  }: Pick<HistoryEntry, "ops" | "editorRefEdits" | "diskRefEdits">): readonly DocumentOp[] {
    return authoredOps(ops, editorRefEdits, diskRefEdits, this.kindOf, this.assetsDir);
  }

  private record(
    source: Source,
    label: string,
    commands: readonly CommandCall[],
    moves: readonly FileMove[],
    diskMoves: readonly FileMove[],
    ops: readonly DocumentOp[],
    before: Files,
    reverts?: number,
    editorRefEdits?: ReadonlyMap<string, readonly RefEdit[]>,
    diskRefEdits?: ReadonlyMap<string, readonly RefEdit[]>,
    allowedIncompleteTargets?: readonly string[],
  ): Entry {
    const after = this.current;
    const id = this.entries.length + 1;
    const { time } = this;
    const made: Entry = {
      id,
      source,
      label,
      commands,
      moves,
      ...(diskMoves.length > 0 && { diskMoves }),
      ops,
      authored: this.authored({ ops, editorRefEdits, diskRefEdits }),
      before,
      after,
      time,
      applied: true,
      ...(editorRefEdits && editorRefEdits.size > 0 && { editorRefEdits }),
      ...(diskRefEdits && diskRefEdits.size > 0 && { diskRefEdits }),
      ...(allowedIncompleteTargets &&
        allowedIncompleteTargets.length > 0 && { allowedIncompleteTargets }),
    };
    const entry: Entry = reverts === undefined ? made : { ...made, reverts };
    this.entries.push(entry);
    let stacks = this.stacks.get(source);
    if (!stacks) this.stacks.set(source, (stacks = { undo: [], redo: [] }));
    stacks.undo.push(entry);
    stacks.redo.length = 0;
    this.logEntries.push(
      reverts === undefined
        ? { kind: "commit", source, commands }
        : { kind: "undoStep", source, step: reverts },
    );
    return entry;
  }

  private emit(event: ChangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /** Checks what is not as in `current`, and returns the changes in their canonical form. */
  private normalizeChanged(
    file: string,
    current: DocumentSet,
    documents: DocumentSet,
  ): DocumentOp[] {
    const doc = documents.get(file);
    const before = current.get(file);
    const ids = before && doc && changedEntities(before, doc);
    if (!ids) {
      return diffDocument(file, before, doc && normalizeDocument(doc, file, this.registry));
    }
    const entities = entitiesOf(before);
    return [...normalizeEntities(doc, ids, file, this.registry)].flatMap(([id, entity]) =>
      diffEntity(file, id, own(entities, id), entity),
    );
  }

  /** Runs a command on a copy and checks the result. */
  private evaluate(name: string, input: unknown, source: Source) {
    return this.evaluateOn(this.current, name, input, source, true);
  }

  private evaluateOn(
    base: Files,
    name: string,
    input: unknown,
    source: Source,
    checkTargetsRemovable: boolean,
    trackRename?: Draft["trackRename"],
    report?: (impact: DependencyImpact) => void,
  ): {
    call: CommandCall;
    moves: readonly FileMove[];
    diskMoves: readonly FileMove[];
    ops: DocumentOp[];
    files: Files;
    editorRefEdits: ReadonlyMap<string, readonly RefEdit[]>;
    diskRefEdits: ReadonlyMap<string, readonly RefEdit[]>;
    diskContents: ReadonlyMap<string, SourceDocument | DataRoot>;
    allowedIncompleteTargets: readonly string[] | undefined;
    removalChecks: RemovalCheck[];
  } {
    const command = this.commands.get(name);
    if (!command)
      throw new CommandError({ code: "UNKNOWN_COMMAND", message: `there is no command "${name}"` });
    const parsed = Schema.decodeUnknownResult(command.input)(copyPlain(input), {
      errors: "all",
      onExcessProperty: "error",
    });
    if (Result.isFailure(parsed)) {
      throw formatCommandInputError(name, parsed.failure.issue, input);
    }
    // The log keeps the caller's original JSON input so `replayLog` parses it once and later mutations do not touch it.
    const call: CommandCall = {
      name,
      input: input === undefined ? undefined : cloneJson(input),
    };
    const draft = new Draft(
      base.documents,
      base.data,
      editingRegistry(this.baseRegistry, base.data, this.kinds),
      this.cache,
      this.kindOf,
      this.assetsDir,
      isFromDisk(source) ? null : this.disk,
      trackRename,
    );
    try {
      command.apply(draft, parsed.success);
      const { moves, diskMoves } = draft;
      // A generated input's owner can explain a refused move before its dependent fields change.
      if (!isFromDisk(source) && this.disk && diskMoves.length)
        assertMoveOwnership(this.disk, diskMoves);
      const current = moveFiles(base, moves);
      const ops: DocumentOp[] = [];
      for (const file of changedFiles(current.documents, draft.documents)) {
        ops.push(...this.normalizeChanged(file, current.documents, draft.documents));
      }
      const written = writeOps(current.documents, ops);
      if ("failed" in written) {
        const { path } = issueAt(written.failed, "");
        throw new Error(`[commands] ${name}: cannot write ${path}`);
      }
      const { documents } = written;
      const touched = new Set(ops.map((op) => op.file));

      const data = new Map(current.data);
      const changedData = changedFiles(current.data, draft.data);
      for (const file of changedData) {
        const now = current.data.get(file);
        const next = this.normalizeData(file, now, draft.data.get(file));
        if (!isFromDisk(source)) this.kindOf(file)?.checkWrite?.(file, now, next, name);
        for (const op of diffData(file, now, next)) ops.push(op);
        if (next) data.set(file, next);
        else data.delete(file);
      }
      const files = { documents, data: changedData.length ? data : current.data };
      if (files.data !== base.data) editingRegistry(this.baseRegistry, files.data, this.kinds);
      this.assertNoNewErrors(base, files, touched, moves);
      const removalChecks = this.removalChecks(
        base,
        files,
        moves.length ? undefined : changedData,
        report,
      );
      const allowedIncompleteTargets = draft.incompleteCoverageAllowed
        ? this.removedTargetKeysBetween(base, files)
        : undefined;
      if (!isFromDisk(source)) {
        this.assertDeletable(`cannot run ${name}`, base, files, moves);
        if (checkTargetsRemovable) {
          this.assertLinks(base, files, moves);
          this.assertTargetsRemovable(
            `cannot run ${name}`,
            base,
            files,
            undefined,
            allowedIncompleteTargets && allowedIncompleteTargets.length > 0
              ? new Set(allowedIncompleteTargets)
              : undefined,
            removalChecks,
          );
        }
        this.assertNameable(base, files, moves, draft.editorRefEdits);
        this.assertSpelling(base, files, moves, diskMoves);
      }
      return {
        call,
        removalChecks,
        moves,
        diskMoves,
        ops,
        files,
        editorRefEdits: draft.editorRefEdits,
        diskRefEdits: draft.diskRefEdits,
        diskContents: draft.diskContents,
        allowedIncompleteTargets:
          allowedIncompleteTargets && allowedIncompleteTargets.length > 0
            ? allowedIncompleteTargets
            : undefined,
      };
    } catch (error) {
      if (error instanceof DocumentError) {
        throw new CommandError({
          code: "INVALID_DOCUMENT",
          message: `${name}: ${error.message}`,
          issues: error.issues,
        });
      }
      throw error;
    }
  }

  /** Prepare a conservative batch without touching the session or undo history. */
  planScript(
    calls: readonly CommandCall[],
    source: Source,
    replace: readonly { readonly file: string; readonly entity: string }[],
  ): ReturnType<typeof planPlacements> {
    this.assertNoTransaction();
    return planPlacements(
      this.registry,
      this.current,
      calls,
      replace,
      (files, { name, input }) => this.evaluateOn(files, name, input, source, false).files,
    );
  }

  private evaluateBatch(
    commands: readonly CommandCall[],
    source: Source,
    trackRename?: Draft["trackRename"],
    report?: (impact: DependencyImpact) => void,
  ) {
    if (commands.length === 1) {
      const [only] = commands;
      const single = this.evaluateOn(
        this.current,
        only!.name,
        only!.input,
        source,
        true,
        trackRename,
        report,
      );
      return { ...single, calls: [single.call] };
    }
    const fileCommand = commands.find(({ name }) => FILE_COMMANDS.has(name));
    if (fileCommand) {
      const alone = [...FILE_COMMANDS].join(", ");
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${fileCommand.name} moves files on disk, so it has to be the only command of an edit: ${alone}`,
      });
    }
    let working = this.current;
    const calls: CommandCall[] = [];
    const batchAllowedTargets = new Set<string>();
    const checks: RemovalCheck[] = [];
    for (const { name, input } of commands) {
      const step = this.evaluateOn(working, name, input, source, false, trackRename, report);
      if (step.moves.length > 0 || step.diskMoves.length > 0) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: `${name} moves files on disk, so it has to be a step of its own`,
        });
      }
      this.applyStepAllowedTargets(
        batchAllowedTargets,
        working,
        step.files,
        step.allowedIncompleteTargets,
      );
      calls.push(step.call);
      checks.push(...step.removalChecks);
      working = step.files;
    }
    const committedAllowed = this.filterAllowedRemovedTargets(
      this.current,
      working,
      batchAllowedTargets,
    );
    if (!isFromDisk(source)) {
      this.assertLinks(this.current, working);
      this.assertTargetsRemovable(
        "cannot run batch",
        this.current,
        working,
        undefined,
        committedAllowed.size > 0 ? committedAllowed : undefined,
        checks,
      );
    }
    const ops = diffFiles(this.current, working);
    return {
      calls,
      moves: [] as readonly FileMove[],
      diskMoves: [] as readonly FileMove[],
      ops,
      files: working,
      editorRefEdits: new Map<string, readonly RefEdit[]>(),
      diskRefEdits: new Map<string, readonly RefEdit[]>(),
      diskContents: new Map<string, SourceDocument | DataRoot>(),
      allowedIncompleteTargets: committedAllowed.size > 0 ? [...committedAllowed] : undefined,
    };
  }

  private resolveIdempotency(
    calls: readonly CommandCall[],
    options: RunOptions | undefined,
    touch: boolean,
  ):
    | {
        readonly hit: IdempotencyRecord;
        readonly key?: undefined;
        readonly fingerprint?: undefined;
      }
    | { readonly hit?: undefined; readonly key: string; readonly fingerprint: string }
    | undefined {
    const key = normalizeIdempotencyKey(options?.idempotencyKey);
    if (key === undefined) return undefined;
    const fingerprint = commandsFingerprint(calls);
    const hit = this.lookupIdempotency(key, fingerprint, touch);
    return hit !== undefined ? { hit } : { key, fingerprint };
  }

  private lookupIdempotency(
    key: string,
    fingerprint: string,
    touch = true,
  ): IdempotencyRecord | undefined {
    const existing = this.idempotencyLedger.get(key);
    if (!existing) return undefined;
    if (existing.fingerprint !== fingerprint) {
      throw new CommandError({
        code: "CONFLICT",
        message: `idempotencyKey "${key}" was already used with a different command or input`,
      });
    }
    if (touch) {
      // Refresh LRU position on valid replay.
      this.idempotencyLedger.delete(key);
      this.idempotencyLedger.set(key, existing);
    }
    return existing;
  }

  private assertIdempotencyUnused(key: string, fingerprint: string): void {
    if (this.lookupIdempotency(key, fingerprint, false)) {
      throw new CommandError({
        code: "CONFLICT",
        message: `idempotencyKey "${key}" has already been committed`,
      });
    }
  }

  private recordIdempotency(key: string, fingerprint: string, entry: HistoryEntry | null): void {
    if (this.idempotencyLedger.has(key)) {
      this.idempotencyLedger.delete(key);
    } else if (this.idempotencyLedger.size >= this.maxIdempotencyEntries) {
      const oldest = this.idempotencyLedger.keys().next().value;
      if (oldest !== undefined) this.idempotencyLedger.delete(oldest);
    }
    this.idempotencyLedger.set(key, { fingerprint, entry });
  }

  private buildDryRunReport(
    ops: readonly DocumentOp[],
    moves: readonly FileMove[],
    diskMoves: readonly FileMove[],
  ): DryRunReport {
    const entityMap = new Map<
      string,
      {
        readonly file: string;
        readonly entity: string;
        action: "created" | "updated" | "deleted";
        readonly components: Set<string>;
        readonly paths: Set<string>;
      }
    >();
    const touchEntity = (
      file: string,
      entity: string,
      action: "created" | "updated" | "deleted",
      path: string,
      component?: string,
      componentSource?: unknown,
    ) => {
      const key = `${file}\n${entity}`;
      let entry = entityMap.get(key);
      if (!entry) {
        entry = {
          file,
          entity,
          action,
          components: new Set(),
          paths: new Set(),
        };
        entityMap.set(key, entry);
      } else if (action === "created" || action === "deleted") {
        entry.action = action;
      }
      entry.paths.add(path);
      if (component !== undefined && !isReservedKey(component)) {
        entry.components.add(component);
      }
      if (isObject(componentSource)) {
        for (const k of Object.keys(componentSource)) {
          if (!isReservedKey(k)) entry.components.add(k);
        }
      }
    };

    for (const op of ops) {
      if (this.kindOf(op.file) !== undefined) continue;
      const pointer = jsonPointer(op.path);
      const [rootKey, secondKey, thirdKey] = op.path;
      if (rootKey === "entities" && secondKey !== undefined) {
        if (op.path.length === 2) {
          if (op.before === undefined && op.after !== undefined) {
            touchEntity(op.file, secondKey, "created", pointer, undefined, op.after);
          } else if (op.before !== undefined && op.after === undefined) {
            touchEntity(op.file, secondKey, "deleted", pointer, undefined, op.before);
          } else {
            touchEntity(op.file, secondKey, "updated", pointer);
          }
        } else {
          touchEntity(op.file, secondKey, "updated", pointer, thirdKey);
        }
      } else if (
        (rootKey === "overrides" || rootKey === "added" || rootKey === "removed") &&
        secondKey !== undefined
      ) {
        touchEntity(op.file, secondKey, "updated", pointer, thirdKey);
      }
    }

    const entities: DryRunEntityImpact[] = [...entityMap.values()]
      .sort((a, b) => compareKeys(a.file, b.file) || compareKeys(a.entity, b.entity))
      .map((item) => ({
        file: item.file,
        entity: item.entity,
        action: item.action,
        components: [...item.components].sort(compareKeys),
        paths: [...item.paths].sort(compareKeys),
      }));

    const affectedFiles = [
      ...new Set([
        ...ops.map((op) => op.file),
        ...moves.flatMap(({ from, to }) => [from, to]),
        ...diskMoves.flatMap(({ from, to }) => [from, to]),
      ]),
    ].sort(compareKeys);

    return {
      changed: ops.length > 0 || moves.length > 0 || diskMoves.length > 0,
      ops,
      moves,
      diskMoves,
      affectedFiles,
      entities,
    };
  }

  private registryChanged(before: Files, after: Files): boolean {
    return (
      before.data !== after.data &&
      editingRegistry(this.baseRegistry, before.data, this.kinds) !==
        editingRegistry(this.baseRegistry, after.data, this.kinds)
    );
  }

  /** Validate dependent links only after the last edit, which may repair an intermediate removal. */
  private assertLinks(before: Files, after: Files, moves: readonly FileMove[] = []): void {
    const changed = new Set(changedFiles(before.documents, after.documents));
    // A data edit can remove a catalog entry referenced by an otherwise untouched scene.
    const registryChanged = this.registryChanged(before, after);
    if (changed.size === 0 && !registryChanged) return;
    // An external merge can retain orphaned overrides for manual repair. Only a change
    // to their source prefab can invalidate an otherwise valid downstream link here.
    const prefabs = new Set([...changed].filter((file) => documentKind(file) === "prefab"));
    const files = registryChanged
      ? new Set(after.documents.keys())
      : prefabs.size
        ? dependentsOf([before.documents, after.documents], changed)
        : changed;
    const problems = this.diagnose(after, files).filter(
      (d) =>
        d.severity === "error" ||
        (prefabs.size > 0 && d.code.startsWith("orphan-")) ||
        d.code === "dangling-reference",
    );
    if (problems.length === 0) return;
    const moved = pathsAfter(moves);
    const known = new Set(
      this.diagnose(before, files).map((d) => diagnosticKey({ ...d, file: moved(d.file) })),
    );
    const issues = problems.filter((d) => {
      const key = diagnosticKey(d);
      if (known.has(key)) return false;
      known.add(key);
      return true;
    });
    if (issues.length)
      throw new CommandError({
        code: "INVALID_DOCUMENT",
        message: new DocumentError({ issues }).message,
        issues,
      });
  }

  /** Errors that were there before do not block other edits, even if a rename changes their wording. */
  private assertNoNewErrors(
    base: Files,
    next: Files,
    files: ReadonlySet<string>,
    moves: readonly FileMove[],
  ): void {
    const errorsIn = (set: Files, of: ReadonlySet<string>) =>
      this.diagnose(set, of).filter((d) => d.severity === "error");
    const after = errorsIn(next, files);
    if (after.length === 0) return;
    const [oldPath, newPath] = [pathsAfter(invertMoves(moves)), pathsAfter(moves)];
    const before = errorsIn(base, new Set([...files].map(oldPath))).map((d) => ({
      ...d,
      file: newPath(d.file),
    }));
    const count = (list: readonly Diagnostic[], d: Diagnostic) =>
      list.filter((other) => other.code === d.code && other.file === d.file).length;
    const known = new Set(before.map(diagnosticKey));
    const created = after.filter(
      (d) => !known.has(diagnosticKey(d)) && count(after, d) > count(before, d),
    );
    if (created.length > 0) throw new DocumentError({ issues: created });
  }
}

/** Match opsOverlap across a batch without comparing every pair of changed list items. */
function laterWriters(entries: readonly Entry[]) {
  interface Write {
    readonly first: Entry;
    direct?: Entry;
    children?: Map<string, Write>;
  }
  function record(writes: Map<string, Write>, key: string, entry: Entry) {
    let write = writes.get(key);
    if (!write) writes.set(key, (write = { first: entry }));
    return write;
  }
  const files = new Map<string, Write>();
  for (const entry of entries) {
    for (const { file, path } of entry.ops) {
      let write = record(files, file, entry);
      for (const key of path) write = record((write.children ??= new Map()), key, entry);
      write.direct ??= entry;
    }
  }
  return ({ file, path }: DocumentOp) => {
    // Writing an ancestor covers this path. At the path itself, a descendant also counts.
    let write = files.get(file);
    let first: Entry | undefined;
    for (const key of path) {
      if (!write) return first;
      if (write.direct && (!first || write.direct.id < first.id)) first = write.direct;
      write = write.children?.get(key);
    }
    return write && (!first || write.first.id < first.id) ? write.first : first;
  };
}

function issueAt(op: DocumentOp, message: string): DocumentIssue {
  return { file: op.file, path: jsonPointer(op.path), message };
}

function changedFiles<T>(before: ReadonlyMap<string, T>, after: ReadonlyMap<string, T>): string[] {
  const files = new Set([...before.keys(), ...after.keys()]);
  return [...files].filter((file) => before.get(file) !== after.get(file)).sort(compareKeys);
}

function diffFiles(before: Files, after: Files): DocumentOp[] {
  return [
    ...changedFiles(before.documents, after.documents).flatMap((file) =>
      diffDocument(file, before.documents.get(file), after.documents.get(file)),
    ),
    ...changedFiles(before.data, after.data).flatMap((file) =>
      diffData(file, before.data.get(file), after.data.get(file)),
    ),
  ];
}

/**
 * Runs a log again, e.g. one recorded in the editor, from the command line. On the same base documents it
 * gives the same documents, byte for byte. `as` runs everything as one source.
 */
export function replayLog(session: EditSession, log: readonly LogEntry[], as?: Source): void {
  const sources = new Set(log.map((entry) => entry.source));
  if (as !== undefined && sources.size > 1 && log.some((entry) => entry.kind !== "commit")) {
    throw new Error(
      `[commands] a log with undo or redo by several sources cannot run as "${as}": each source undoes its own steps`,
    );
  }
  for (const entry of log) {
    const source = as ?? entry.source;
    if (entry.kind === "undoStep") {
      session.undoStep(entry.step, source);
      continue;
    }
    if (entry.kind !== "commit") {
      session[entry.kind](source);
      continue;
    }
    const [only, ...more] = entry.commands;
    // A command that moves files cannot be in a transaction.
    if (only && more.length === 0) {
      session.run(only.name, only.input, source);
      continue;
    }
    const transaction = session.begin(source, only?.name);
    try {
      for (const { name, input } of entry.commands) transaction.run(name, input);
      transaction.commit();
    } catch (error) {
      if (transaction.open) transaction.bail();
      throw error;
    }
  }
}

function formatCommandInputError(
  name: string,
  issue: SchemaIssue.Issue,
  input: unknown,
): CommandError {
  const { issues } = SchemaIssue.makeFormatterStandardSchemaV1()(issue);
  const problems = issues.map((i) => {
    const path = (i.path ?? [])
      .map((seg) =>
        typeof seg === "object" && seg !== null && "key" in seg ? String(seg.key) : String(seg),
      )
      .join(".");
    return `${path || "input"}: ${i.message}`;
  });
  const location = isObject(input) && typeof input.file === "string" ? ` (${input.file})` : "";
  return new CommandError({
    code: "INVALID_INPUT",
    message: `${name}: ${problems.join("; ")}${location}`,
  });
}

/** Decodes command input strictly (`onExcessProperty: "error"`) in Effect, failing with `CommandError(INVALID_INPUT)`. */
export function decodeCommandInputEffect(
  command: Pick<Command, "name" | "input">,
  input: unknown,
): Effect.Effect<unknown, CommandError> {
  return Schema.decodeUnknownEffect(command.input as Schema.Decoder<unknown, never>)(
    copyPlain(input),
    {
      errors: "all",
      onExcessProperty: "error",
    },
  ).pipe(Effect.mapError((error) => formatCommandInputError(command.name, error.issue, input)));
}

function captureCommandError<A>(thunk: () => A): Effect.Effect<A, CommandError> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(thunk());
    } catch (error) {
      if (error instanceof CommandError) return Effect.fail(error);
      return Effect.die(error);
    }
  });
}
