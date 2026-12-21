import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join, sep } from "node:path";
import { BuildServiceKey, loadAuthoring, withOneAuthoringEffect } from "@takten/build";
import {
  applyMoves,
  CommandError,
  commandsFingerprint,
  EditSession,
  FILE_COMMANDS,
  type CommandCall,
  type ContentTargetGuard,
  type DataRoot,
  type DryRunReport,
  type FileMove,
  type ProjectDisk,
} from "@takten/commands";
import { formatIssue } from "@takten/scene";
import {
  commandCall,
  openSession,
  ProjectDocuments,
  ProjectFiles,
  type AgentSession,
  type SessionCatalog,
} from "@takten/session";
import { RequestError, type SessionClient } from "@takten/session/client";
import {
  acquireLeaseScoped,
  ensureEngineDirSafe,
  formatProblem,
  writeEngineFileAtomic,
  type Problem,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, JsonSchema, Option, Schema } from "effect";

/** They cannot be taken back together with others when one of those fails. */
const isAlone = (name: string) => FILE_COMMANDS.has(name);
const alone = [...FILE_COMMANDS].join(", ");
const MAX_LEDGER_ENTRIES = 256;
const IDEMPOTENCY_FILE = "idempotency.json";
const IDEMPOTENCY_LOCK = "idempotency.lock";

/**
 * What `takten apply` and the tool `edit` take. Which commands there are and what they take is left to the session
 * that runs the edit: the one of an open editor can have other commands than the code on disk.
 */
export const editSchema = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1))
    .annotate({ default: "Edit", description: "Names the undo step in the editor" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed("Edit"))),
  commands: Schema.Array(commandCall)
    .check(
      Schema.isMinLength(1),
      Schema.makeFilter(
        (commands) =>
          commands.length === 1 ||
          !commands.some(({ name }) => isAlone(name)) ||
          `each of these moves files, so it has to be the only command of an edit: ${alone}`,
      ),
    )
    .annotate({
      description: `Run in order; if one fails, none of them has any effect. Each of these has to be the only one: ${alone}`,
    }),
  dryRun: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Preview expected entity/component diffs and validate without mutating files or session",
    }),
  ),
  idempotencyKey: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter((text) => text.trim().length > 0 || "idempotencyKey must not be empty"),
    ).annotate({
      description:
        "Optional bounded idempotency key to deduplicate identical retries and reject conflicts",
    }),
  ),
});

/**
 * The JSON Schema of an edit that tells agents the commands, which a session has told this process: see
 * `SessionCatalog`. It is for reading; the session that runs an edit checks it.
 */
export function editInputOf({
  commands,
  definitions,
}: Pick<SessionCatalog, "commands" | "definitions">): object {
  const { schema } = Schema.toJsonSchemaDocument(editSchema, { onExcessProperty: "error" });
  const properties = schema.properties as Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  const calls = commands.map(({ name, description, input }) => ({
    type: "object",
    description,
    properties: {
      name: { type: "string", const: name },
      input,
    },
    required: ["name", "input"],
    additionalProperties: false,
  }));
  return {
    $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
    ...schema,
    properties: {
      ...properties,
      commands: { ...properties.commands, items: { oneOf: calls } },
    },
    ...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}),
  };
}

export interface Edit {
  readonly label: string;
  readonly commands: readonly CommandCall[];
  readonly dryRun?: boolean;
  readonly idempotencyKey?: string;
}

export interface EditResult {
  /** Files that are different now. */
  readonly changed: readonly string[];
  /** Those of them that are only changed in the open editor until somebody saves there. */
  readonly unsaved: readonly string[];
  /** Files that have another name now. */
  readonly moved: readonly FileMove[];
  /** True when the edit matched an earlier committed `idempotencyKey` and was deduplicated. */
  readonly replay?: boolean;
}

export interface DryRunEditResult extends DryRunReport {
  readonly dryRun: true;
}

interface LedgerEntry {
  readonly key: string;
  readonly fingerprint: string;
  readonly changed: readonly string[];
  readonly unsaved: readonly string[];
  readonly moved: readonly FileMove[];
}

function normalizeLedgerKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  if (key.trim().length === 0) {
    throw new Error("[edit] INVALID_INPUT: idempotencyKey must not be empty");
  }
  return key;
}

function resolveLedgerPathForRead(root: string): string | undefined {
  const rootReal = realpathSync(root);
  const engineDir = join(rootReal, ".takten");
  let dirInfo: ReturnType<typeof lstatSync>;
  try {
    dirInfo = lstatSync(engineDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(
      `[edit] INVALID_IDEMPOTENCY_LEDGER: refusing unsafe ".takten" directory at ${engineDir}`,
    );
  }
  const realEngineDir = realpathSync(engineDir);
  if (!realEngineDir.startsWith(`${rootReal}${sep}`)) {
    throw new Error(`[edit] INVALID_IDEMPOTENCY_LEDGER: ".takten" resolves outside project root`);
  }
  const ledgerPath = join(realEngineDir, IDEMPOTENCY_FILE);
  let fileInfo: ReturnType<typeof lstatSync>;
  try {
    fileInfo = lstatSync(ledgerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new Error(
      `[edit] INVALID_IDEMPOTENCY_LEDGER: refusing unsafe ledger file at ${ledgerPath}`,
    );
  }
  const realLedgerPath = realpathSync(ledgerPath);
  if (realLedgerPath !== ledgerPath || !realLedgerPath.startsWith(`${realEngineDir}${sep}`)) {
    throw new Error(`[edit] INVALID_IDEMPOTENCY_LEDGER: ledger resolves outside ".takten"`);
  }
  return realLedgerPath;
}

function readLedger(root: string): LedgerEntry[] {
  const path = resolveLedgerPathForRead(root);
  if (path === undefined) return [];
  let raw: string;
  try {
    const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    throw new Error(
      `[edit] INVALID_IDEMPOTENCY_LEDGER: cannot read ledger file at ${path}: ${(cause as Error).message}`,
      { cause },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(
      `[edit] INVALID_IDEMPOTENCY_LEDGER: corrupted ledger file at ${path}: ${(cause as Error).message}`,
      { cause },
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Array.isArray((parsed as { readonly entries?: unknown }).entries)
  ) {
    throw new Error(`[edit] INVALID_IDEMPOTENCY_LEDGER: expected { entries: [...] } in ${path}`);
  }
  const rawEntries = (parsed as { readonly entries: readonly unknown[] }).entries;
  const valid: LedgerEntry[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const item = rawEntries[i];
    if (
      typeof item !== "object" ||
      item === null ||
      typeof (item as LedgerEntry).key !== "string" ||
      typeof (item as LedgerEntry).fingerprint !== "string"
    ) {
      throw new Error(`[edit] INVALID_IDEMPOTENCY_LEDGER: invalid entry at index ${i} in ${path}`);
    }
    valid.push(item as LedgerEntry);
  }
  return valid;
}

function writeLedgerEffect(
  projectRealPath: string,
  entries: readonly LedgerEntry[],
): Effect.Effect<string, unknown> {
  return writeEngineFileAtomic(
    projectRealPath,
    IDEMPOTENCY_FILE,
    JSON.stringify({ entries: entries.slice(-MAX_LEDGER_ENTRIES) }),
    0o600,
  );
}

function checkLedger(
  entries: readonly LedgerEntry[],
  key: string,
  fingerprint: string,
): LedgerEntry | undefined {
  const existing = entries.find((item) => item.key === key);
  if (!existing) return undefined;
  if (existing.fingerprint !== fingerprint) {
    throw new Error(
      `[edit] CONFLICT: idempotencyKey "${key}" was already used with different commands`,
    );
  }
  return existing;
}

function recordLedgerEffect(
  projectRealPath: string,
  entries: readonly LedgerEntry[],
  next: LedgerEntry,
): Effect.Effect<string, unknown> {
  const filtered = entries.filter((item) => item.key !== next.key);
  filtered.push(next);
  return writeLedgerEffect(projectRealPath, filtered.slice(-MAX_LEDGER_ENTRIES));
}

const mapRequestError = (error: unknown): unknown => {
  if (error instanceof RequestError || error instanceof CommandError) {
    const issues = error.issues.map((issue) => `\n  ${formatIssue(issue)}`).join("");
    return new Error(`[edit] ${error.code}: ${error.message}${issues}`, { cause: error });
  }
  return error;
};

/** Connects to the project for one piece of work, and reports refusals as errors of the project. */
export function withSession<T>(
  host: ToolHost,
  work: (session: AgentSession) => Promise<T>,
): Effect.Effect<T, unknown> {
  return Effect.scoped(
    Effect.gen(function* () {
      const session = yield* Effect.acquireRelease(
        openSession(host).pipe(Effect.mapError(mapRequestError)),
        (active) => Effect.sync(() => active.close()),
      );
      return yield* Effect.tryPromise({
        try: () => work(session),
        catch: mapRequestError,
      });
    }),
  );
}

/** Scenes, prefabs and data files such as tile sets, with unsaved changes. Values are shared until they change. */
export const filesOf = ({ state }: SessionClient): ReadonlyMap<string, DataRoot> =>
  new Map<string, DataRoot>([...state.documents, ...state.data]);

/**
 * Non-destructive preview of an edit against the current session state (including unsaved editor changes).
 * Validates all commands and preconditions and returns entity/component diffs without modifying files or history.
 */
export function dryRunEdit(host: ToolHost, edit: Edit): Effect.Effect<DryRunEditResult, unknown> {
  return Effect.gen(function* () {
    const project = yield* host.project.current;
    const key = normalizeLedgerKey(edit.idempotencyKey);
    const fingerprint = key !== undefined ? commandsFingerprint(edit.commands) : undefined;
    if (key !== undefined && fingerprint !== undefined) {
      const existing = checkLedger(readLedger(project.root), key, fingerprint);
      if (existing) {
        return {
          dryRun: true as const,
          changed: false,
          ops: [],
          moves: [],
          diskMoves: [],
          affectedFiles: [],
          entities: [],
          replay: true,
        };
      }
    }

    const buildServiceOption = yield* host.serviceOption(BuildServiceKey);
    const ownerOf = (file: string): string | undefined =>
      Option.isSome(buildServiceOption) ? buildServiceOption.value.ownerOf(file) : undefined;

    const authoring = yield* withOneAuthoringEffect(
      Effect.tryPromise({
        try: () => loadAuthoring(project),
        catch: (error) => error,
      }),
    );

    return yield* withSession(host, async ({ client, live }) => {
      if (live) {
        const known = new Set(client.state.catalog.commands.map((c) => c.name));
        for (const cmd of edit.commands) {
          if (!known.has(cmd.name)) {
            throw new Error(`[edit] UNKNOWN_COMMAND: there is no command "${cmd.name}"`);
          }
        }
      }
      const [files, diskDocs] = await Promise.all([
        ProjectFiles.open(project.root),
        ProjectDocuments.open(project, authoring, ownerOf),
      ]);
      const savedSnapshot = {
        documents: diskDocs.session.documents,
        data: diskDocs.session.data,
      };
      const readOnlyDisk: ProjectDisk = {
        ownerOf,
        list: () => Object.values(files.scan()).flat(),
        unsaved: () => new Set(client.state.status.unsaved),
        saved: () => savedSnapshot,
        version: (file) => files.version(file),
        isOther: (from, to) => files.isOther(from, to),
        spelling: (path) => files.spelling(path),
        sameName: files.sameName,
        diskPathOf: (doc) =>
          savedSnapshot.documents.has(doc) || savedSnapshot.data.has(doc)
            ? files.spelling(doc)
            : doc,
        rename: (from, to) => {
          throw new Error(
            `[edit] INTERNAL: dryRun attempted read-only disk.rename("${from}", "${to}")`,
          );
        },
        mkdir: (folder) => {
          throw new Error(`[edit] INTERNAL: dryRun attempted read-only disk.mkdir("${folder}")`);
        },
        removeEmptyFolder: (folder) => {
          throw new Error(
            `[edit] INTERNAL: dryRun attempted read-only disk.removeEmptyFolder("${folder}")`,
          );
        },
      };
      const status = live ? client.state.status : diskDocs.state;
      const targetGuard: ContentTargetGuard = {
        checkRemovable: ({ what, removed, onDiskRemoved }) => {
          if (removed.length === 0) return { ok: true };
          if (status.diskProblems.length > 0) {
            const firstProblem = status.diskProblems[0]!;
            return {
              ok: false,
              reason: `${what}: ${firstProblem.file} (${firstProblem.message}); cannot prove zero references`,
            };
          }
          if (status.conflicts.length > 0) {
            return {
              ok: false,
              reason: `${what}: ${status.conflicts[0]!.file} has an unanswered disk conflict; cannot prove zero references`,
            };
          }
          if (onDiskRemoved.length > 0) {
            return {
              ok: false,
              reason: `${what}: code reference coverage is unavailable (no LSP code guard attached); cannot remove saved key(s)`,
            };
          }
          return { ok: true };
        },
      };
      const previewSession = new EditSession({
        registry: authoring.registry,
        documents: client.state.documents,
        data: client.state.data,
        kinds: authoring.dataKinds,
        commands: authoring.commands,
        assetsDir: client.state.assetsFolder,
        disk: readOnlyDisk,
        targetGuard,
      });
      const report = previewSession.dryRunBatch(edit.commands, "agent:dry-run");
      return { dryRun: true as const, ...report };
    });
  });
}

/**
 * Runs the commands as one undo step. Files are written, unless the project is open in the editor: saving
 * there would also write what other people have not finished. Renamed files are moved at once in any case, and the
 * session saves what names them.
 */
export function applyEdit(host: ToolHost, edit: Edit): Effect.Effect<EditResult, unknown> {
  return Effect.gen(function* () {
    const project = yield* host.project.current;
    const key = normalizeLedgerKey(edit.idempotencyKey);
    const fingerprint = key !== undefined ? commandsFingerprint(edit.commands) : undefined;

    const executeEdit = (): Effect.Effect<EditResult, unknown> =>
      withSession(host, async ({ client, live }) => {
        const before = filesOf(client);
        const [first] = edit.commands;
        if (first && isAlone(first.name)) {
          await client.run(first.name, first.input);
        } else {
          const step = client.drag(edit.label);
          step.update(edit.commands);
          await step.commit();
        }
        // After a rename it says which files could not get the new names.
        if (!live) await client.request({ type: "save" });
        const { source, history, status } = client.state;
        const moved = history.findLast((step) => step.source === source)?.moves ?? [];
        const old = applyMoves(before, moved);
        const after = filesOf(client);
        const changed = [...new Set([...old.keys(), ...after.keys()])]
          .filter((file) => old.get(file) !== after.get(file))
          .sort();
        return {
          changed,
          unsaved: changed.filter((file) => status.unsaved.includes(file)),
          moved,
        };
      });

    if (key === undefined || fingerprint === undefined) {
      return yield* executeEdit();
    }

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const projectRealPath = yield* Effect.try({
          try: () => realpathSync(project.root),
          catch: (cause) => cause,
        });
        const engineDir = yield* ensureEngineDirSafe(projectRealPath);
        yield* acquireLeaseScoped(join(engineDir, IDEMPOTENCY_LOCK));

        const ledger = yield* Effect.try({
          try: () => readLedger(project.root),
          catch: (cause) => cause,
        });
        const existing = yield* Effect.try({
          try: () => checkLedger(ledger, key, fingerprint),
          catch: (cause) => cause,
        });
        if (existing) {
          if (ledger.at(-1)?.key !== existing.key) {
            yield* recordLedgerEffect(projectRealPath, ledger, existing);
          }
          return {
            changed: [],
            unsaved: [],
            moved: [],
            replay: true,
          } satisfies EditResult;
        }

        const result = yield* executeEdit();
        const latestLedger = yield* Effect.try({
          try: () => readLedger(project.root),
          catch: (cause) => cause,
        });
        yield* recordLedgerEffect(projectRealPath, latestLedger, {
          key,
          fingerprint,
          changed: result.changed,
          unsaved: result.unsaved,
          moved: result.moved,
        });
        return result;
      }),
    );
  });
}

/** Runs the imports, and returns what a refused one says: somebody may have opened the project to repair that. */
export function importProject(host: ToolHost): Effect.Effect<readonly Problem[], unknown> {
  return Effect.gen(function* () {
    const build = yield* host.service(BuildServiceKey);
    const refused: Problem[] = [];
    yield* build.generateModules((problems) => refused.push(...problems));
    return refused;
  });
}

/** What an edit has done for an import that was refused before it. */
export function importAgain(host: ToolHost): Effect.Effect<string, unknown> {
  return Effect.gen(function* () {
    const refused = yield* importProject(host);
    if (refused.length === 0) return "the import that was refused before is done now";
    return `still refused:\n${refused.map(formatProblem).join("\n")}`;
  });
}

export function describeEdit({ changed, unsaved, moved, replay }: EditResult): string {
  if (replay) return "replayed idempotently (no duplicate changes)";
  const saved = changed.filter((file) => !unsaved.includes(file));
  const lines = moved.map(({ from, to }) => `moved ${from} to ${to}`);
  if (saved.length > 0) lines.push(`saved: ${saved.join(", ")}`);
  if (unsaved.length > 0) {
    lines.push(`changed in the open editor, not saved yet: ${unsaved.join(", ")}`);
  }
  return lines.join("\n") || "nothing changed";
}
