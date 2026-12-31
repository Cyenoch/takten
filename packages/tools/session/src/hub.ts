import { relative } from "node:path";
import {
  CommandError,
  FILE_COMMANDS,
  type ChangeEvent,
  type DocumentOp,
  type FileMove,
  type HistoryEntry,
  type Mark,
  type Source,
  type Transaction,
} from "@takten/commands";
import { logger } from "@takten/log";
import type { Project } from "@takten/tools-host";
import { Schema } from "effect";

import {
  ManagedInSourceEditError,
  NotSavedError,
  OutdatedError,
  SessionEndedError,
  type ProjectDocuments,
} from "./documents";
import { assertProjectPath, OutsideProjectError } from "./files";
import { StaleRevisionError } from "./documents/snapshot";
import { inspectContent } from "./inspection";
import {
  clientMessage,
  type SessionResult,
  type SessionError,
  type SessionRequest,
  type HistoryItem,
  type ServerMessage,
  type SessionStatus,
} from "./protocol";

export const logFailure = (error: unknown): void => {
  // The one that came after has read the disk itself, and knows nothing of who was connected here.
  if (error instanceof SessionEndedError) return;
  logger("session").error("an operation failed: {error}", { error });
};

export type ClientKind = "user" | "agent" | "editor-service";

export interface HubClient {
  /** Handles one text frame. Never rejects: a problem goes back to the client as the reply. */
  receive(text: string): Promise<void>;
  /** The connection is gone. A transaction it left open is taken back. */
  close(): void;
}

/** How long a disconnected `agent` client keeps its undo steps before cleanup. */
const KEEP_AGENT_UNDO_MS = 60_000;

interface OpenTransaction {
  readonly transaction: Transaction;
  readonly start: Mark;
}

/** More are not readable in one line anyway, and a command can change thousands. */
const MAX_VALUES = 20;

const isSingle = (value: unknown) => typeof value !== "object" || value === null;

const historyItem = (entry: HistoryEntry, time: number): HistoryItem => {
  const { id, source, label, commands, applied, moves, ops } = entry;
  const values = ops.filter(({ before, after }) => isSingle(before) && isSingle(after));
  return {
    id,
    source,
    label,
    time,
    commands,
    applied,
    moves,
    values: values.slice(0, MAX_VALUES),
    changes: ops.length,
  };
};

/** Commands name files in these; the session itself does not know where the project ends. */
function assertInsideProject(input: unknown, checkMoveEndpoints = false): void {
  if (typeof input !== "object" || input === null) return;
  const obj = input as Readonly<Record<string, unknown>>;
  if (typeof obj.file === "string") assertProjectPath(obj.file);
  if (checkMoveEndpoints) {
    for (const key of ["from", "to"]) {
      const path = obj[key];
      if (typeof path === "string") assertProjectPath(path);
    }
  }
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (typeof item === "string") assertProjectPath(item);
      else assertInsideProject(item, true);
    }
  }
  if (Array.isArray(obj.entries)) {
    for (const item of obj.entries) assertInsideProject(item, false);
  }
}

/** Collects file paths referenced in a command's input so transaction updates honor `source` edit locks. */
function filesReferencedInInput(input: unknown, out: Set<string>): void {
  if (typeof input !== "object" || input === null) return;
  const obj = input as Readonly<Record<string, unknown>>;
  for (const key of ["file", "from", "to"]) {
    const val = obj[key];
    if (typeof val === "string") out.add(val);
  }
  if (Array.isArray(obj.files)) {
    for (const item of obj.files) {
      if (typeof item === "string") out.add(item);
      else filesReferencedInInput(item, out);
    }
  }
  if (Array.isArray(obj.entries)) {
    for (const item of obj.entries) filesReferencedInInput(item, out);
  }
}

export interface SessionProjectInfo {
  readonly startScene: Project["config"]["startScene"];
  readonly assetsFolder: string;
}

export function projectInfoOf(
  project: Pick<Project, "root" | "assetsDir" | "config">,
): SessionProjectInfo {
  return {
    startScene: project.config.startScene,
    assetsFolder: relative(project.root, project.assetsDir).replaceAll("\\", "/"),
  };
}

const EMPTY_PROJECT_INFO: SessionProjectInfo = { startScene: "", assetsFolder: "" };

/** Connects clients to the project's one `EditSession`. Knows nothing about sockets. */
export class SessionHub {
  private readonly editors = new Map<string, Source>();

  editorSource(connectionId: string): Source | undefined {
    return this.editors.get(connectionId);
  }

  private readonly clients = new Map<Source, (message: ServerMessage) => void>();
  /** Known `user:*` sources created or seen by this hub so reloads always reclaim their stack. */
  private readonly knownUsers = new Set<Source>();
  /** Disconnected `user:*` sources ordered oldest-to-newest; retained for the lifetime of the session. */
  private readonly disconnectedUsers: Source[] = [];
  /** Ephemeral `agent:*` clients that disconnected, with a cleanup timer. */
  private readonly goneAgents = new Map<Source, ReturnType<typeof setTimeout>>();
  private readonly unsubscribe: readonly (() => void)[];
  /** Changes of the update that is being handled. */
  private collecting: ChangeEvent[] | null = null;
  /** When each step happened, by its id. */
  private readonly times = new Map<number, number>();
  private readonly lifetime = new AbortController();
  private readonly reloads = new Set<Promise<void>>();

  /** Preserve command order while a replacement is waiting for one-shot readers.
   * After a successful swap the old documents refuse these queued writes. */
  deferWrites(): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.reloads.add(promise);
    return () => {
      this.reloads.delete(promise);
      resolve();
    };
  }

  constructor(
    private readonly documents: ProjectDocuments,
    /** Gets errors that are no mistake of the client, which only sees a short message. */
    private readonly onInternalError: (error: unknown) => void,
    private assets: readonly string[] = [],
    private readonly projectInfo: () => SessionProjectInfo = () => EMPTY_PROJECT_INFO,
    private readonly trustedProject?: Project,
  ) {
    this.unsubscribe = [
      documents.session.subscribe((event) => {
        if (this.collecting) this.collecting.push(event);
        else this.publish(event, event.moves, event.ops);
      }),
      documents.onDiskChange(() => this.broadcastStatus()),
    ];
  }

  private removeDisconnectedUser(source: Source): void {
    const idx = this.disconnectedUsers.indexOf(source);
    if (idx >= 0) this.disconnectedUsers.splice(idx, 1);
  }

  /**
   * Resolves the client's `Source` identity.
   * - Connected `user:*` clients keep distinct sources when duplicated simultaneously.
   * - Reconnecting `user:*` clients reclaim their previous source (without any timeout).
   * - Fresh `user` clients (or stale unknown ids) hydrate the most recently disconnected `user:*` stack
   *   when no active client holds it.
   */
  private identify(kind: ClientKind, wanted: string | null): Source {
    // The desktop save-all bridge must never claim a disconnected editor's undo stack.
    if (kind !== "user") {
      const source = `agent:${wanted}` as const;
      const timer = this.goneAgents.get(source);
      if (timer === undefined) return `agent:${crypto.randomUUID()}`;
      clearTimeout(timer);
      this.goneAgents.delete(source);
      return source;
    }
    const candidate = wanted !== null ? (`user:${wanted}` as const) : null;
    if (
      candidate !== null &&
      !this.clients.has(candidate) &&
      (this.knownUsers.has(candidate) || this.documents.hasUndoHistory(candidate))
    ) {
      this.removeDisconnectedUser(candidate);
      return candidate;
    }
    if (candidate === null || (!this.clients.has(candidate) && !this.knownUsers.has(candidate))) {
      for (let i = this.disconnectedUsers.length - 1; i >= 0; i--) {
        const previous = this.disconnectedUsers[i]!;
        if (!this.clients.has(previous) && this.documents.hasUndoHistory(previous)) {
          this.disconnectedUsers.splice(i, 1);
          return previous;
        }
      }
    }
    const created: Source = `user:${crypto.randomUUID()}`;
    this.knownUsers.add(created);
    return created;
  }

  private forgetLater(source: Source): void {
    if (source.startsWith("user:")) {
      this.knownUsers.add(source);
      this.removeDisconnectedUser(source);
      this.disconnectedUsers.push(source);
      return;
    }
    const timer = setTimeout(() => {
      // Only one transaction can be open, and the one of this source was bailed when it left.
      this.goneAgents.delete(source);
      this.documents.inSession(() => this.documents.dropSource(source)).catch(this.onInternalError);
    }, KEEP_AGENT_UNDO_MS);
    // Must not keep the process alive.
    timer.unref();
    this.goneAgents.set(source, timer);
  }

  setAssets(assets: readonly string[]): void {
    this.assets = assets;
    for (const send of this.clients.values()) send({ type: "assets", assets });
  }

  dispose(): void {
    this.lifetime.abort();
    for (const stop of this.unsubscribe) stop();
    for (const timer of this.goneAgents.values()) clearTimeout(timer);
    this.goneAgents.clear();
    this.disconnectedUsers.length = 0;
    this.knownUsers.clear();
    this.clients.clear();
    this.editors.clear();
  }

  /** `id` is what this client was called before, if it was connected before: its source without the kind. */
  connect(
    send: (message: ServerMessage) => void,
    { kind, id }: { readonly kind: ClientKind; readonly id: string | null },
  ): HubClient {
    const source = this.identify(kind, id);
    const connectionId = crypto.randomUUID();
    const lifetime = new AbortController();
    const { documents } = this;
    const { session } = documents;
    let open: OpenTransaction | null = null;
    let closed = false;
    /** Done with the last message. Some wait for the disk, and all that this client sends after it waits for them. */
    let last: Promise<void> | null = null;

    /** What it sent before it went still comes first. */
    const leave = async () => {
      await last;
      await documents
        .inSession(() => {
          if (!open?.transaction.open) return;
          open.transaction.bail();
          this.broadcastStatus();
        })
        .catch(this.onInternalError);
    };

    const current = (): OpenTransaction => {
      if (open) return open;
      throw new CommandError({
        code: "TRANSACTION_CLOSED",
        message: "this client has no transaction open",
      });
    };

    /** All session-mutating requests serialize through `documents` in the order received. */
    const handle = async (request: SessionRequest): Promise<SessionResult | void> => {
      if (this.reloads.size && !["read", "list", "snapshot"].includes(request.type)) {
        await Promise.all(this.reloads);
      }
      if (
        documents.readOnly &&
        !["read", "list", "snapshot", "preview", "scriptPreview", "explain", "impact"].includes(
          request.type,
        )
      ) {
        throw new CommandError({
          code: "NOT_ALLOWED",
          message: "disk edits require closing the live session or selecting session",
        });
      }
      switch (request.type) {
        case "publishSprites": {
          const receipt = await documents.publishSprites(
            request,
            AbortSignal.any([this.lifetime.signal, lifetime.signal]),
          );
          this.broadcastStatus();
          return receipt;
        }
        case "publishBake":
          return documents.publishBake(
            request.input,
            AbortSignal.any([this.lifetime.signal, lifetime.signal]),
          );
        case "explain":
        case "impact": {
          if (request.type === "explain") assertProjectPath(request.file);
          else
            for (const { name, input } of request.commands)
              assertInsideProject(input, FILE_COMMANDS.has(name));
          const signal = AbortSignal.any([this.lifetime.signal, lifetime.signal]);
          return documents.inspect(request.expectedRevision, (identity, _parsed, view) =>
            inspectContent(identity, view, request, source, signal),
          );
        }
        case "scriptPreview":
        case "scriptApply": {
          if (!this.trustedProject)
            throw new CommandError({
              code: "NOT_ALLOWED",
              message: "Project scripts require explicit trust",
            });
          const signal = AbortSignal.any([this.lifetime.signal, lifetime.signal]);
          return documents.script(
            this.trustedProject,
            request,
            source,
            assertInsideProject,
            signal,
          );
        }
        case "snapshot":
          return documents.snapshot(request.expectedRevision);
        case "list":
          return documents.list(request.expectedRevision);
        case "preview":
        case "edit":
          for (const { name, input } of request.commands) {
            assertInsideProject(input, FILE_COMMANDS.has(name));
          }
          return documents.edit(request, source);
        case "run":
          assertInsideProject(request.input, FILE_COMMANDS.has(request.name));
          await documents.run(request.name, request.input, source);
          return;
        case "begin":
          return documents.inSession(() => {
            const transaction = session.begin(source, request.label);
            open = { transaction, start: transaction.mark() };
            this.broadcastStatus();
          });
        case "update": {
          const touched = new Set<string>();
          for (const { name, input } of request.commands) {
            assertInsideProject(input, FILE_COMMANDS.has(name));
            filesReferencedInInput(input, touched);
          }
          return documents.inSession(() => {
            documents.assertNotSourceLocked(touched);
            const { transaction, start } = current();
            this.together(() => {
              transaction.bailTo(start);
              for (const { name, input } of request.commands) transaction.run(name, input);
            });
          });
        }
        case "commit":
        case "bail":
          return documents.inSession(() => {
            const { transaction } = current();
            transaction[request.type]();
            open = null;
            // A transaction that changed nothing ends without an event.
            this.broadcastStatus();
          });
        case "save":
          if ("files" in request) {
            for (const file of request.files) assertProjectPath(file);
            return documents.saveReviewed(request);
          }
          if (kind === "agent" && documents.source === "session") {
            throw new CommandError({
              code: "NOT_ALLOWED",
              message: "shared saves require files and expectedRevision from list",
            });
          }
          return documents.save();
        case "read":
          assertProjectPath(request.file);
          return documents.readFile(request.file, request.expectedRevision);
        case "resolveConflict": {
          const { file, keep, seen } = request;
          return typeof seen === "string"
            ? documents.resolveConflict(file, keep, seen, source)
            : documents.resolvePlaces(file, keep, seen, source);
        }
        case "undo":
        case "redo":
          return documents[request.type](source).then(() => this.broadcastStatus());
        case "undoStep":
          return documents.undoStep(request.step, source).then(() => this.broadcastStatus());
        case "discardUndo":
          return documents.discardUndo(source).then(() => this.broadcastStatus());
      }
    };

    const { startScene, assetsFolder } = this.projectInfo();
    send({
      type: "hello",
      connectionId,
      source,
      startScene,
      assetsFolder,
      assets: this.assets,
      catalog: this.documents.catalog,
      documents: Object.fromEntries(session.documents),
      data: Object.fromEntries(session.data),
      history: session.history.map((entry) => historyItem(entry, this.timeOf(entry))),
      status: this.status(source, this.documents.draftStatus(this.assets)),
    });
    this.clients.set(source, send);
    if (kind === "user") this.editors.set(connectionId, source);

    return {
      receive: async (text) => {
        if (closed) return;
        const before = last;
        let resolve!: () => void;
        const promise = new Promise<void>((res) => {
          resolve = res;
        });
        last = promise;
        if (before) await before;
        let id = 0;
        let error: SessionError | null = null;
        let result: SessionResult | void;
        try {
          const raw = JSON.parse(text);
          if (Number.isSafeInteger(raw?.id) && raw.id >= 0) id = raw.id;
          const message = Schema.decodeUnknownSync(clientMessage)(raw, {
            onExcessProperty: "error",
          });
          id = message.id;
          result = await handle(message.request);
        } catch (cause) {
          error = this.describe(cause);
          result = undefined;
        }
        if (last === promise) last = null;
        resolve();
        if (!closed) send({ type: "reply", id, error, ...(result !== undefined && { result }) });
      },
      close: () => {
        if (closed) return;
        closed = true;
        lifetime.abort();
        this.clients.delete(source);
        this.editors.delete(connectionId);
        this.forgetLater(source);
        void leave();
      },
    };
  }

  private timeOf({ id }: HistoryEntry): number {
    let time = this.times.get(id);
    if (time === undefined) this.times.set(id, (time = Date.now()));
    return time;
  }

  private describe(cause: unknown): SessionError {
    if (cause instanceof StaleRevisionError) {
      return {
        code: "CONFLICT",
        message: cause.message,
        currentRevision: cause.currentRevision,
        issues: cause.files.map((file) => ({
          file,
          path: "",
          message: "reviewed revision changed",
        })),
      };
    }
    if (cause instanceof CommandError) return cause.toJSON();
    if (cause instanceof ManagedInSourceEditError) {
      return {
        code: "MANAGED_IN_SOURCE_EDIT",
        message: cause.message,
        issues: [{ file: cause.file, path: "", message: cause.message }],
      };
    }
    if (cause instanceof NotSavedError) {
      const issues = cause.files.map((file) => ({ file, path: "", message: "changed on disk" }));
      return { code: "NOT_SAVED", message: cause.message, issues };
    }
    if (cause instanceof OutdatedError) {
      return { code: "OUTDATED", message: cause.message, issues: [] };
    }
    if (cause instanceof SessionEndedError) {
      return { code: "CONNECTION_LOST", message: cause.message, issues: [] };
    }
    if (cause instanceof OutsideProjectError) {
      return { code: "OUTSIDE_PROJECT", message: cause.message, issues: [] };
    }
    if (cause instanceof SyntaxError) {
      return { code: "BAD_MESSAGE", message: `not JSON: ${cause.message}`, issues: [] };
    }
    if (Schema.isSchemaError(cause)) {
      return { code: "BAD_MESSAGE", message: cause.message, issues: [] };
    }
    this.onInternalError(cause);
    const message = cause instanceof Error ? cause.message : String(cause);
    return { code: "INTERNAL", message, issues: [] };
  }

  private status(
    source: Source,
    drafts: ReturnType<ProjectDocuments["draftStatus"]>,
  ): SessionStatus {
    const { session, state } = this.documents;
    return {
      ...state,
      ...drafts,
      ...this.documents.undoStatus(source),
      busy: session.openTransaction,
    };
  }

  /** Clients never see the steps of an update: between taking back the last one and the next, things jump. */
  private together(action: () => void): void {
    const events: ChangeEvent[] = [];
    this.collecting = events;
    try {
      action();
    } finally {
      this.collecting = null;
      const last = events.at(-1);
      const ops = events.flatMap((event) => event.ops);
      // Files are never renamed inside of a transaction.
      if (last) this.publish(last, [], ops);
    }
  }

  private publish(
    event: ChangeEvent,
    moves: readonly FileMove[],
    ops: readonly DocumentOp[],
  ): void {
    const changes = ops.map(({ file, path, after }) => ({ file, path, after }));
    const sources =
      moves.length || ops.some((op) => op.path.length === 0)
        ? this.documents.catalog.sources
        : undefined;
    const entry = event.entry ? historyItem(event.entry, this.timeOf(event.entry)) : null;
    const drafts = this.documents.draftStatus(this.assets);
    for (const [client, send] of this.clients) {
      const { kind, source } = event;
      const status = this.status(client, drafts);
      send({
        type: "changed",
        kind,
        source,
        moves,
        ops: changes,
        entry,
        status,
        ...(sources && { sources }),
      });
    }
  }

  broadcastStatus(): void {
    const drafts = this.documents.draftStatus(this.assets);
    for (const [client, send] of this.clients) {
      send({ type: "status", status: this.status(client, drafts) });
    }
  }
}
