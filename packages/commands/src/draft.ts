import {
  jsonPointer,
  resolveDocument,
  type ComponentRegistry,
  type Diagnostic,
  type DocumentSet,
  type JsonValue,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";

import type { RefEdit } from "./assetKeys";
import {
  editingRegistry,
  setData,
  type DataKind,
  type DataRoot,
  type DataSet,
  type DataValue,
} from "./data";
import { CommandError } from "./errors";
import { applyMoves, type FileMove, type ProjectDisk } from "./moves";
import { getAt, setAt } from "./ops";

const CACHED_SETS = 4;

/**
 * Remembers the expansions of the last few document sets. Sets are never mutated, so an entry cannot go
 * stale; the history keeps old sets alive, so the cache must not.
 */
export class ResolveCache {
  private readonly bySet = new Map<
    DocumentSet,
    { registry: ComponentRegistry; files: Map<string, ResolvedDocument> }
  >();
  /** The last expansion of each file, of which the next one reuses what did not change. */
  private readonly latest = new Map<string, ResolvedDocument>();

  constructor(
    private readonly registry: ComponentRegistry,
    private readonly kinds: readonly DataKind[],
  ) {}

  get(
    { documents, data }: { documents: DocumentSet; data: DataSet },
    file: string,
  ): ResolvedDocument {
    const registry = editingRegistry(this.registry, data, this.kinds);
    const entry = this.bySet.get(documents);
    const known =
      entry && entry.registry === registry ? entry.files : new Map<string, ResolvedDocument>();
    // The set that was used last goes to the end.
    this.bySet.delete(documents);
    this.bySet.set(documents, { registry, files: known });
    for (const oldest of this.bySet.keys()) {
      if (this.bySet.size <= CACHED_SETS) break;
      this.bySet.delete(oldest);
    }
    let resolved = known.get(file);
    if (!resolved) {
      resolved = resolveDocument(documents, registry, file, this.latest.get(file));
      known.set(file, resolved);
      this.latest.set(file, resolved);
    }
    return resolved;
  }
}

/** What a command edits. Nothing reaches the session until the command has finished and been checked. */
export class Draft {
  private moved: readonly FileMove[] = [];
  private movedOnDisk: readonly FileMove[] | null = null;
  private editorEdits: ReadonlyMap<string, readonly RefEdit[]> = new Map();
  private diskEdits: ReadonlyMap<string, readonly RefEdit[]> = new Map();
  private diskEditedContents: ReadonlyMap<string, SourceDocument | DataRoot> = new Map();
  private incompleteCoverageOverride = false;

  constructor(
    public documents: DocumentSet,
    /** Files of the kinds given to the session. */
    public data: DataSet,
    readonly registry: ComponentRegistry,
    private readonly cache: ResolveCache,
    readonly kindOf: (file: string) => DataKind | undefined,
    readonly assetsDir: string,
    /** Null for a session without files on disk. */
    readonly disk: Pick<
      ProjectDisk,
      "list" | "unsaved" | "saved" | "spelling" | "sameName" | "diskPathOf" | "digest"
    > | null,
    readonly trackRename?: (map: (file: string, id: string) => string) => void,
  ) {}

  /** Bind a command to the inputs actually reviewed, including earlier edits in this batch. */
  expectDependencies(expected?: Readonly<Record<string, string | null>>): void {
    if (!expected) return;
    for (const [file, digest] of Object.entries(expected)) {
      if (!this.disk?.digest) {
        throw new CommandError({
          code: "CONFLICT",
          message: `Cannot verify ${file} outside a project session`,
        });
      }
      const kind = this.kindOf(file);
      const data = this.data.get(file);
      const actual = kind && !data ? null : this.disk.digest(file, data && kind?.serialize(data));
      if (actual !== digest) {
        throw new CommandError({
          code: "CONFLICT",
          message: `${file} changed since inspection. Review it again before applying this edit.`,
        });
      }
    }
  }

  /** Files that get another name with this command. */
  get moves(): readonly FileMove[] {
    return this.moved;
  }

  /** On-disk moves for this command (uses observed `diskPath`s when session and disk spellings differ). */
  get diskMoves(): readonly FileMove[] {
    return this.movedOnDisk ?? (this.disk ? this.moved : []);
  }

  /** Exact reference edits applied to editor versions, keyed by post-move file path. */
  get editorRefEdits(): ReadonlyMap<string, readonly RefEdit[]> {
    return this.editorEdits;
  }

  /** Exact reference edits to apply to disk versions, keyed by post-move file path. */
  get diskRefEdits(): ReadonlyMap<string, readonly RefEdit[]> {
    return this.diskEdits;
  }

  /** Pre-computed post-edit disk contents for forward commits, keyed by post-move file path. */
  get diskContents(): ReadonlyMap<string, SourceDocument | DataRoot> {
    return this.diskEditedContents;
  }

  /** Whether the user explicitly confirmed deleting/renaming targets despite `"unknown-code"` coverage. */
  get incompleteCoverageAllowed(): boolean {
    return this.incompleteCoverageOverride;
  }

  /** Marks this command as explicitly overriding `"unknown-code"` coverage warnings. */
  allowIncompleteCoverage(): void {
    this.incompleteCoverageOverride = true;
  }

  /** Records the exact editor and disk reference edits produced by a rename command. */
  setRefEdits(
    editor: ReadonlyMap<string, readonly RefEdit[]>,
    disk: ReadonlyMap<string, readonly RefEdit[]>,
    diskContents: ReadonlyMap<string, SourceDocument | DataRoot> = new Map(),
  ): void {
    this.editorEdits = editor;
    this.diskEdits = disk;
    this.diskEditedContents = diskContents;
  }

  /** At most once, before other changes: those are in the documents with their new names. */
  move(moves: readonly FileMove[], diskMoves?: readonly FileMove[]): void {
    this.moved = moves;
    this.movedOnDisk = diskMoves ?? null;
    this.documents = applyMoves(this.documents, moves);
    this.data = applyMoves(this.data, moves);
  }

  document(file: string): SourceDocument {
    const doc = this.documents.get(file);
    if (!doc)
      throw new CommandError({
        code: "DOCUMENT_NOT_FOUND",
        message: `document ${file} does not exist`,
      });
    return doc;
  }

  resolve(file: string): ResolvedDocument {
    this.document(file);
    return this.cache.get(this, file);
  }

  /** Diagnostics per document, as each one sees its prefabs. */
  diagnoseAll(): Map<string, readonly Diagnostic[]> {
    return new Map(
      [...this.documents.keys()].map((file) => [file, this.resolve(file).diagnostics]),
    );
  }

  get(file: string, path: readonly string[]): JsonValue | undefined {
    return getAt(this.document(file), path);
  }

  /** Sets a value, or removes it when `value` is undefined. */
  set(file: string, path: readonly string[], value: JsonValue | undefined): void {
    const result = setAt(this.document(file), path, value);
    if (!result) {
      const message = `${file} has nothing at ${path.join(" > ")} to write to`;
      throw new CommandError({ code: "NOT_ALLOWED", message });
    }
    this.replace(file, result.document);
  }

  replace(file: string, doc: SourceDocument | undefined): void {
    const next = new Map(this.documents);
    if (doc) next.set(file, doc);
    else next.delete(file);
    this.documents = next;
  }

  dataFile(file: string): DataRoot {
    const data = this.data.get(file);
    if (!data)
      throw new CommandError({
        code: "DOCUMENT_NOT_FOUND",
        message: `data file ${file} does not exist`,
      });
    return data;
  }

  /** Like `set`, for a data file. A list only takes a value in place of one it has; else replace the list. */
  setData(file: string, path: readonly string[], value: DataValue | undefined): void {
    const result = setData(this.dataFile(file), path, value);
    if (!result) {
      const message = `${file} has nothing at ${path.join(" > ")} to write to`;
      throw new CommandError({
        code: "NOT_ALLOWED",
        message,
        issues: [{ file, path: jsonPointer(path), message: "nothing here can hold the value" }],
      });
    }
    this.replaceData(file, result.data);
  }

  /** Share what did not change with the old data: the format then only checks the rest. */
  replaceData(file: string, data: DataRoot | undefined): void {
    const next = new Map(this.data);
    if (data !== undefined) next.set(file, data);
    else next.delete(file);
    this.data = next;
  }
}
