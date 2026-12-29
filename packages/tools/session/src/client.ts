import {
  applyDataOps,
  applyDocumentOps,
  applyMoves,
  type CommandCall,
  type DataSet,
  type DocumentOp,
  type ExpectedValue,
  type FileMove,
  type Source,
} from "@takten/commands";
import {
  documentKind,
  type DocumentIssue,
  type DocumentSet,
  type SceneTarget,
} from "@takten/scene";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";

import type { SessionCatalog } from "./catalog";
export type { ScriptPlan } from "./protocol";
export { authoringScriptName } from "./scriptName";
import type {
  ReadResult,
  ReplyFor,
  SessionResult,
  SessionError,
  SessionRequest,
  HistoryItem,
  ServerMessage,
  SessionStatus,
} from "./protocol";

export {
  contentCatalog,
  dataSource,
  type ContentSource,
  type ContentSources,
} from "./contentCatalog";
export type {
  HistoryItem,
  ExplanationPage,
  ImpactPage,
  ProjectSnapshot,
  ReadResult,
  SessionStatus,
  UndoStatus,
} from "./protocol";

export const SOCKET_PATH = "/_session/socket";

export interface ClientState {
  /**
   * While it is not `open`, the rest is what the service said last, and nothing can be edited. A `lost`
   * connection is tried again. `refused` is final: the token belongs to another run of the service.
   */
  readonly connection: "connecting" | "open" | "lost" | "refused";
  /** This client, as the history names it; null before the first connection. */
  readonly source: Source | null;
  /** Never mutated: a change produces a new set that shares the untouched documents. */
  readonly documents: DocumentSet;
  /** Data files such as tile sets, by path; shared the same way, down to the values inside. */
  readonly data: DataSet;
  /** Layout selected by path, or an empty string if the game defines the target. */
  readonly startScene: string;
  readonly startTarget?: SceneTarget;
  /** Project-relative path of the assets folder (POSIX separators, e.g. `"assets"`). */
  readonly assetsFolder: string;
  /** Every file of the assets folder, by the name documents use. */
  readonly assets: readonly string[];
  /** The commands and components of the session; other ones after it restarted with other code. */
  readonly catalog: SessionCatalog;
  /** Every step by anybody, oldest first, including undone ones. */
  readonly history: readonly HistoryItem[];
  readonly status: SessionStatus;
}

/** The service refused a request. */
export class RequestError extends Error {
  readonly detail: SessionError;
  readonly currentRevision?: string;
  readonly code: SessionError["code"];
  readonly issues: readonly DocumentIssue[];
  /** Structured current value returned on conditional write conflicts (`expected` mismatch). */
  readonly actual?: ExpectedValue;

  constructor(error: Omit<SessionError, "code"> & { readonly code: RequestError["code"] }) {
    super(error.message);
    this.detail = error;
    this.name = "RequestError";
    this.code = error.code;
    this.issues = error.issues;
    if (error.currentRevision !== undefined) this.currentRevision = error.currentRevision;
    if (error.actual !== undefined) this.actual = error.actual;
  }
}

/** A group of edits that becomes one undo step. */
export interface Drag {
  /** Replaces everything this drag did so far. Call it as often as you like: only the latest state is sent. */
  update(commands: readonly CommandCall[]): void;
  /** Rejects with the first edit that was refused; then the whole drag is taken back. */
  commit(): Promise<void>;
  bail(): Promise<void>;
}

/** The part of `WebSocket` that is needed. */
export interface Wire {
  send(text: string): void;
  close(): void;
}

export interface WireEvents {
  message(text: string): void;
  closed(refused?: boolean): void;
}

/** `client` is the id this client had before, to get its undo steps back. */
export type OpenWire = (events: WireEvents, client: string | null) => Wire;

const RETRY_MS = 1000;

const NOTHING: ClientState = {
  connection: "connecting",
  source: null,
  documents: new Map(),
  data: new Map(),
  startScene: "",
  assetsFolder: "",
  assets: [],
  catalog: { commands: [], definitions: {}, components: {}, presets: [] },
  history: [],
  status: {
    unsaved: [],
    conflicts: [],
    diskProblems: [],
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    redoIds: [],
    depth: 0,
    revision: 0,
    busy: null,
  },
};

function withEntry(history: readonly HistoryItem[], entry: HistoryItem | null) {
  if (!entry) return history;
  const at = history.findIndex((item) => item.id === entry.id);
  return at < 0 ? [...history, entry] : history.with(at, entry);
}

interface DeferredPromise<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

/** Avoids `Promise.withResolvers()`, which system webviews before macOS 14.4 lack. */
function deferredPromise<T>(): DeferredPromise<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Reply = DeferredPromise<SessionResult | undefined>;

/** The service's documents as this client knows them, and the way to change them. */
export class SessionClient {
  private current = NOTHING;
  private activeId: string | undefined;

  get connectionId(): string | undefined {
    return this.activeId;
  }

  private wire: Wire | null = null;
  private nextId = 1;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private readonly pending = new Map<number, Reply>();
  private readonly listeners = new Set<() => void>();
  /** Drags and edits that need the previous result reserve their position at input time. */
  private ordered: Promise<void> = Promise.resolve();
  private reserved = 0;

  /** `previous` is the source this page had before it was reloaded. */
  constructor(
    private readonly open: OpenWire,
    private readonly previous: Source | null = null,
  ) {
    this.connect();
  }

  get state(): ClientState {
    return this.current;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Resolves once connected; rejects if the connection fails before that. */
  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      const settle = () => {
        const { connection } = this.current;
        if (connection === "connecting") return;
        stop();
        if (connection === "open") resolve();
        else reject(connectionLost());
      };
      const stop = this.subscribe(settle);
      settle();
    });
  }

  /** Waits for earlier drags and prepared requests. */
  async request<R extends SessionRequest>(request: R): Promise<ReplyFor<R>> {
    await this.ordered;
    return (await this.send(request)) as ReplyFor<R>;
  }

  /** Reads one editable document or data file using the session's current `DataKind` generation. */
  async read(file: string): Promise<ReadResult> {
    const result = await this.request({ type: "read", file });
    if (!result) {
      throw new RequestError({
        code: "INTERNAL",
        message: `session did not return file content for ${file}`,
        issues: [],
      });
    }
    return result;
  }

  run(name: string, input: CommandCall["input"]): Promise<void> {
    return this.request({ type: "run", name, input: input as never });
  }

  /** Something was asked for or is being dragged that `state` does not fully have yet. */
  get isWaiting(): boolean {
    return this.reserved > 0 || this.pending.size > 0;
  }

  /** Settles when `state` has everything that was asked for until now; never rejects. */
  async settled(): Promise<void> {
    await this.ordered;
    await Promise.allSettled([...this.pending.values()].map(({ promise }) => promise));
  }

  private reserve() {
    const before = this.ordered;
    const { promise, resolve } = deferredPromise<void>();
    this.ordered = promise;
    this.reserved++;
    const ended = () => {
      this.reserved--;
      resolve();
    };
    return { before, ended };
  }

  /** Prepare against the previous reply before a later save, undo or gesture can overtake this edit. */
  async requestOrdered<R extends SessionRequest>(prepare: () => Promise<R>): Promise<ReplyFor<R>> {
    const wire = this.wire;
    const { before, ended } = this.reserve();
    try {
      await before;
      if (!wire || wire !== this.wire) throw connectionLost();
      const request = await prepare();
      if (wire !== this.wire) throw connectionLost();
      return (await this.send(request)) as ReplyFor<R>;
    } finally {
      ended();
    }
  }

  /** Waits for the end of the drag before it, and then sends what it has become by then. */
  drag(label: string): Drag {
    const { before, ended } = this.reserve();
    let failure: unknown;
    let waiting: readonly CommandCall[] | null = null;
    /** Settles when nothing is on its way and nothing waits; never rejects. */
    let sending: Promise<void> | null = null;
    const started = before
      .then(() => this.send({ type: "begin", label }))
      .catch((error: unknown) => {
        failure = error;
      });
    const pump = async () => {
      await started;
      while (waiting && failure === undefined) {
        const commands = waiting as { name: string; input: never }[];
        waiting = null;
        try {
          await this.send({ type: "update", commands });
        } catch (error) {
          failure = error;
        }
      }
      sending = null;
    };
    const finish = async (type: "commit" | "bail") => {
      await started;
      const refused = failure;
      if (type === "bail") waiting = null;
      await sending;
      const began = !(refused instanceof RequestError && refused.code === "TRANSACTION_OPEN");
      // After a lost connection the service has already taken the drag back.
      if (began && this.current.connection === "open") {
        await this.send({ type: failure === undefined ? type : "bail" });
      }
      if (type === "commit" && failure !== undefined) throw failure;
    };
    return {
      update: (commands) => {
        waiting = commands;
        sending ??= pump();
      },
      commit: () => finish("commit").finally(ended),
      bail: () => finish("bail").finally(ended),
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.retry);
    this.wire?.close();
    this.listeners.clear();
    if (this.wire) this.lost(false);
  }

  private send(request: SessionRequest): Promise<SessionResult | undefined> {
    const { wire } = this;
    if (!wire || this.current.connection !== "open") return Promise.reject(connectionLost());
    const id = this.nextId++;
    const reply = deferredPromise<SessionResult | undefined>();
    this.pending.set(id, reply);
    wire.send(JSON.stringify({ id, request }));
    return reply.promise;
  }

  private connect(): void {
    const source = this.current.source ?? this.previous;
    const events = {
      message: (text: string) => this.receive(JSON.parse(text) as ServerMessage),
      closed: (refused = false) => this.lost(refused),
    };
    this.wire = this.open(events, source && source.slice(source.indexOf(":") + 1));
  }

  private lost(refused: boolean): void {
    this.wire = null;
    this.activeId = undefined;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    this.set({ connection: refused ? "refused" : "lost" });
    for (const { reject } of waiting) reject(connectionLost());
    if (!this.disposed && !refused) this.retry = setTimeout(() => this.connect(), RETRY_MS);
  }

  private receive(message: ServerMessage): void {
    const { history } = this.current;
    switch (message.type) {
      case "hello":
        this.activeId = message.connectionId;
        this.set({
          connection: "open",
          source: message.source,
          startScene: typeof message.startScene === "string" ? message.startScene : "",
          startTarget: message.startScene,
          assetsFolder: message.assetsFolder,
          assets: message.assets,
          catalog: message.catalog,
          documents: new Map(Object.entries(message.documents)),
          data: new Map(Object.entries(message.data)),
          history: message.history,
          status: message.status,
        });
        return;
      case "changed":
        this.set({
          ...this.applied(message.moves, message.ops),
          ...(message.sources && {
            catalog: { ...this.current.catalog, sources: message.sources },
          }),
          history: withEntry(history, message.entry),
          status: message.status,
        });
        return;
      case "status":
        this.set({ status: message.status });
        return;
      case "assets":
        this.set({ assets: message.assets });
        return;
      case "reply": {
        const waiting = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) waiting?.reject(new RequestError(message.error));
        else waiting?.resolve(message.result);
      }
    }
  }

  private applied(
    moves: readonly FileMove[],
    ops: readonly DocumentOp[],
  ): Pick<ClientState, "documents" | "data"> {
    const documents = applyMoves(this.current.documents, moves);
    const data = applyMoves(this.current.data, moves);
    const scenes = ops.filter(({ file }) => documentKind(file) !== null);
    const others = ops.filter(({ file }) => documentKind(file) === null);
    // Whoever watches one of the two compares by identity.
    return {
      documents: scenes.length === 0 ? documents : applyDocumentOps(documents, scenes),
      data: others.length === 0 ? data : applyDataOps(data, others),
    };
  }

  private set(change: Partial<ClientState>): void {
    this.current = { ...this.current, ...change };
    for (const listener of this.listeners) listener();
  }
}

function connectionLost(): RequestError {
  const message = "there is no connection to the edit session";
  return new RequestError({ code: "CONNECTION_LOST", message, issues: [] });
}

/** Subprotocol echoed by `/_session/socket` on upgrade; the token travels as a second subprotocol entry, never in the URL. */
export const SESSION_WS_PROTOCOL = "engine-session-v2";

const SESSION_ALIVE_PATH = "/_session/alive";

/** `create` is for clients that have to set custom headers or WebSocket options. */
export function openWebSocket(
  url: URL,
  token: string,
  create: (url: string, protocols: readonly [string, string]) => WebSocket = (address, protocols) =>
    new WebSocket(address, [...protocols]),
): OpenWire {
  const protocols = wsAuthProtocols(SESSION_WS_PROTOCOL, token);
  const aliveUrl = new URL(SESSION_ALIVE_PATH, url);
  aliveUrl.protocol = url.protocol === "wss:" ? "https:" : "http:";
  // Reconnects must probe the same session even while Play intercepts page requests.
  const probe = globalThis.fetch.bind(globalThis);
  return (events, client) => {
    const address = new URL(url);
    if (client !== null) address.searchParams.set("client", client);
    const socket = create(address.href, protocols);
    let opened = false;
    let closedByCaller = false;
    let reported = false;
    const reportClosed = (refused: boolean) => {
      if (reported || closedByCaller) return;
      reported = true;
      events.closed(refused);
    };
    socket.onopen = () => {
      opened = true;
    };
    socket.onmessage = ({ data }) => events.message(data as string);
    // A refused HTTP upgrade closes before `open`; distinguish a wrong token (403 on `/_session/alive`)
    // from a lost/unreachable server so clients stop retrying stale tokens.
    socket.onclose = () => {
      if (opened || closedByCaller) {
        reportClosed(false);
        return;
      }
      void probe(aliveUrl, { headers: { Authorization: `Bearer ${token}` } })
        .then((response) => reportClosed(response.status === 403))
        .catch(() => reportClosed(false));
    };
    return {
      send: (text) => socket.send(text),
      close: () => {
        closedByCaller = true;
        socket.close();
      },
    };
  };
}
