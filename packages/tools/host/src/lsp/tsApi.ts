import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "@takten/log";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, FiberSet, Predicate, Scope } from "effect";
import type * as TsAst from "typescript/ast";
import type * as TsAsync from "typescript/async";
import type * as TsFs from "typescript/fs";

import { isCaseInsensitiveRoot } from "../pathPolicy";
import { createJsonRpcFrameReader, encodeJsonRpcFrame } from "./framing";
import { startLspTransport, type LspTransport } from "./transport";
import { LspClosedError, LspExecutableError, LspTimeoutError } from "./types";

const log = logger("lsp");

export type TsAsyncModule = typeof TsAsync;
export type TsAstModule = typeof TsAst;
export type TsFsModule = typeof TsFs;
export type TsLspApi = TsAsync.API<true>;
export type TsSnapshot = TsAsync.Snapshot;
export type TsProject = TsAsync.Project;
export type TsChecker = TsAsync.Checker;
export type TsSymbol = TsAsync.Symbol;
export type TsType = TsAsync.Type;
export type TsNodeHandle = TsAsync.NodeHandle;
export type TsCallExpression = TsAst.CallExpression;
export type TsExpression = TsAst.Expression;
export type TsIdentifier = TsAst.Identifier;
export type TsPropertyAccessExpression = TsAst.PropertyAccessExpression;
export type TsElementAccessExpression = TsAst.ElementAccessExpression;
export type TsObjectBindingPattern = TsAst.ObjectBindingPattern;
export type TsTemplateExpression = TsAst.TemplateExpression;
export type TsAsExpression = TsAst.AsExpression;
export type TsTypeAssertion = TsAst.TypeAssertion;
export type TsObjectLiteralExpression = TsAst.ObjectLiteralExpression;
export type TsArrayLiteralExpression = TsAst.ArrayLiteralExpression;
export type TsVariableDeclaration = TsAst.VariableDeclaration;
export type TsTypeNode = TsAst.TypeNode;
export type TsNode = TsAst.Node;
export type TsSourceFile = TsAst.SourceFile;

export interface TsApiModules {
  readonly async: TsAsyncModule;
  readonly ast: TsAstModule;
  readonly fs?: TsFsModule;
}

/**
 * Keep the disk compiler separate from editor overlays and external mappers. The SDK's spawn
 * mode waits for snapshot releases in API.close() and exposes no way to stop a stalled compiler.
 */
export const acquireDiskApi = Effect.fn("ProjectLsp.acquireDiskApi")(function* (
  tsApi: TsApiModules,
  projectRoot: string,
  executable: string,
  lookupDeadlineMs: number,
) {
  const processScope = yield* Scope.fork(yield* Effect.scope);
  const compiler = yield* startLspTransport({
    executable,
    cwd: projectRoot,
    args: [
      "--api",
      "--async",
      "--cwd",
      projectRoot,
      `--useCaseSensitiveFileNames=${!isCaseInsensitiveRoot(projectRoot)}`,
    ],
  }).pipe(Scope.provide(processScope));
  const run = yield* FiberSet.makeRuntimePromise();
  const decoder = new TextDecoder();
  const deadline = Duration.millis(lookupDeadlineMs);
  // Each request has its own deadline so large projects can keep making progress.
  const send = (method: string, payload: string) =>
    run(
      compiler.request(method, payload === "" ? undefined : JSON.parse(payload)).pipe(
        Effect.timeoutOrElse({
          duration: deadline,
          orElse: () =>
            Effect.andThen(
              compiler.kill(),
              Effect.fail(
                new LspTimeoutError({ what: `disk API ${method}`, timeoutMs: lookupDeadlineMs }),
              ),
            ),
        }),
      ),
    );
  const transport: TsAsync.AsyncClientTransportOptions["transport"] = {
    async request(method, payload) {
      const value = JSON.stringify(await send(method, payload)) ?? "";
      return {
        value,
        bytesSent: Buffer.byteLength(payload),
        bytesReceived: Buffer.byteLength(value),
      };
    },
    async requestBinary(method, payload) {
      // The JSON-RPC server wraps binary source files in a base64 data field.
      const result = await send(method, decoder.decode(payload));
      const data = result == null ? "" : Predicate.hasProperty(result, "data") && result.data;
      if (typeof data !== "string") {
        throw new Error(`Invalid binary response from tsc for ${method}`);
      }
      const value = Buffer.from(data, "base64");
      return { value, bytesSent: payload.byteLength, bytesReceived: value.byteLength };
    },
    close: () => run(Scope.close(processScope, Exit.void)),
  };
  const api = yield* Effect.acquireDisposable(
    Effect.sync(() => new tsApi.async.API({ transport })),
  );
  return { api, compiler, tsApi };
});

/**
 * Scoped TS 7 API connection. Its scope owns the pipe bridge, the API client and the queries that use
 * it, without accessing private TypeScript internals.
 */
export interface ManagedTsApiSession {
  /** Completes with `LspClosedError` when the API pipe closes/errors or its connection scope shuts down. */
  readonly closed: Deferred.Deferred<LspClosedError>;
  /**
   * Retires the connection, and waits until it is closed: its queries end and release their snapshots first, and
   * then tsc answers every request that went out on the pipe. Only then the pipe closes: 7.0.2 panics when it
   * answers on an API pipe that its client left, and it may answer the release of a snapshot before a request
   * that the query of that snapshot left behind.
   */
  readonly drain: Effect.Effect<void>;
  /**
   * Runs a query that the connection owns: acquires a `TsSnapshot`, invokes `use` with a caller-only cancellation
   * `AbortSignal`, and releases the snapshot on completion, caller interruption, or when the connection closes.
   * Fails with `LspTimeoutError` when tsc does not finish the query within the lookup deadline.
   */
  withSnapshot<A>(
    use: (snapshot: TsSnapshot, callerSignal: AbortSignal) => Promise<A>,
  ): Effect.Effect<A, LspClosedError | LspTimeoutError>;
}

/**
 * Relays JSON-RPC frames between `API.fromLSPConnection` (downstream, on `localPipe`) and the API pipe of
 * `tsc --lsp` (upstream). It is the host's only handle on the API session behind that pipe: tsc ends the session
 * when the bridge leaves.
 *
 * The bridge never answers for a tsc that is busy: an answer that it made up would leave tsc with what the real one
 * names, such as a snapshot, and nobody to release it.
 */
export interface ApiPipeBridge {
  readonly localPipe: string;
  /** Completes once both ends are connected, or fails when the bridge closed first. */
  readonly ready: Deferred.Deferred<void, LspClosedError>;
  /** Completes when the bridge enters its closed state. */
  readonly closed: Deferred.Deferred<LspClosedError>;
  currentFailure(): LspClosedError | null;
  /**
   * Enters the closed state: stops forwarding to `tsc` and answers every registered in-flight request of the API
   * client with an error, also those that arrive later, so nothing waits on the compiler any more. Idempotent.
   */
  fail(reason: string): LspClosedError;
  /**
   * Enters the closed state as soon as tsc has answered every request that went out to it: at once if none waits.
   * The bridge closes in the step in which it sees the last answer, so what the client sends after that is answered
   * here and never reaches tsc.
   */
  closeOnceAnswered(reason: string): void;
  /** Closes the bridge, then frees the local end and its pipe file. */
  shutdown(): Promise<void>;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (Array.isArray(error) && error[0] instanceof Error) return error[0].message;
  return String(error);
}

function makeLocalPipePath(): string {
  const token = randomBytes(8).toString("hex");
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\ets-${token}-${randomBytes(8).toString("hex")}`;
  }
  const name = `ets-${token}.sock`;
  const resolvedTmp = realpathSync(tmpdir());
  const candidate = join(resolvedTmp, name);
  // macOS `sun_path` max is 103 chars; fall back to `/tmp` if `TMPDIR` is unusually deep.
  return candidate.length <= 100 ? candidate : join("/tmp", name);
}

function writeJsonRpcError(sock: Socket, id: number, reason: string): void {
  // A client that is gone has nobody left to wait for the answer.
  if (sock.destroyed || sock.writableEnded) return;
  const body = JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32097, message: reason } });
  sock.write(encodeJsonRpcFrame(body));
}

function createFrameReader(
  onFrame: (rawFrame: Buffer, bodyUtf8: string) => void,
  onMalformed: (detail: string) => void,
): (chunk: Buffer | string) => void {
  return createJsonRpcFrameReader({
    onFrame: (bodyUtf8, rawFrame) => onFrame(rawFrame, bodyUtf8),
    onError: (_reason, detail) => onMalformed(`TS 7 API pipe framing error: ${detail}`),
    abortOnError: true,
  });
}

/** A JSON-RPC request (which has a `method` and a numeric `id`), or null for responses and notifications. */
function requestOf(message: unknown): { readonly id: number; readonly method: string } | null {
  return Predicate.isObject(message) &&
    "id" in message &&
    Predicate.isNumber(message.id) &&
    "method" in message &&
    Predicate.isString(message.method)
    ? { id: message.id, method: message.method }
    : null;
}

/** The id of a JSON-RPC response (which has a numeric `id` and no `method`), or null. */
function responseIdOf(message: unknown): number | null {
  return Predicate.isObject(message) &&
    "id" in message &&
    Predicate.isNumber(message.id) &&
    !("method" in message)
    ? message.id
    : null;
}

/**
 * Creates both sockets of the bridge at once, so whoever owns the result owns them from the start. Connection and
 * listen results arrive through `ready`; socket errors only ever close the bridge.
 */
function openApiPipeBridge(remotePipe: string): ApiPipeBridge {
  const localPipe = makeLocalPipePath();
  const ready = Deferred.makeUnsafe<void, LspClosedError>();
  const closed = Deferred.makeUnsafe<LspClosedError>();
  /** The JSON-RPC ids of the requests of the API client that wait for an answer from `tsc`. */
  const inFlight = new Set<number>();
  let failure: LspClosedError | null = null;
  /** Why the bridge closes once tsc owes it no answer, from when it was told to. */
  let leaving: string | null = null;
  let downstream: Socket | null = null;
  let connected = false;
  let listening = false;

  const upstream = createConnection(remotePipe);
  upstream.pause();
  const server = createServer();

  const answerInFlight = (): void => {
    if (failure === null || downstream === null) return;
    for (const id of inFlight) writeJsonRpcError(downstream, id, failure.reason);
    inFlight.clear();
  };

  const fail = (reason: string): LspClosedError => {
    if (failure !== null) return failure;
    failure = new LspClosedError({ reason });
    upstream.destroy();
    answerInFlight();
    Deferred.doneUnsafe(ready, Effect.fail(failure));
    Deferred.doneUnsafe(closed, Effect.succeed(failure));
    return failure;
  };

  const leaveIfAnswered = (): void => {
    if (leaving !== null && inFlight.size === 0) fail(leaving);
  };

  const closeOnceAnswered = (reason: string): void => {
    leaving = reason;
    leaveIfAnswered();
  };

  const markReady = (): void => {
    if (connected && listening) Deferred.doneUnsafe(ready, Effect.void);
  };

  const readUpstream = createFrameReader((rawFrame, bodyUtf8) => {
    let message: unknown;
    try {
      message = JSON.parse(bodyUtf8);
    } catch (err) {
      fail(`malformed JSON-RPC message from tsc: ${errorMessageOf(err)}`);
      return;
    }
    const answered = responseIdOf(message);
    if (answered !== null) inFlight.delete(answered);
    downstream?.write(rawFrame, (err) => {
      if (err) fail(`TS 7 API client write error: ${errorMessageOf(err)}`);
    });
    leaveIfAnswered();
  }, fail);

  const readFrom = (client: Socket) =>
    createFrameReader((rawFrame, bodyUtf8) => {
      let message: unknown;
      try {
        message = JSON.parse(bodyUtf8);
      } catch (err) {
        fail(`malformed JSON-RPC message from TS 7 API: ${errorMessageOf(err)}`);
        return;
      }
      const request = requestOf(message);
      if (failure !== null) {
        if (request !== null) writeJsonRpcError(client, request.id, failure.reason);
        return;
      }
      if (request !== null) inFlight.add(request.id);
      upstream.write(rawFrame, (err) => {
        if (err) fail(`TS 7 API socket write error: ${errorMessageOf(err)}`);
      });
    }, fail);

  upstream.on("error", (err) => fail(`TS 7 API socket error: ${errorMessageOf(err)}`));
  upstream.on("end", () => fail("TS 7 API socket ended"));
  upstream.on("close", () => fail("TS 7 API socket closed"));
  upstream.once("connect", () => {
    connected = true;
    markReady();
  });
  upstream.on("data", readUpstream);

  server.on("connection", (sock) => {
    if (downstream !== null) {
      sock.destroy();
      return;
    }
    downstream = sock;
    sock.on("error", (err) => fail(`TS 7 API client socket error: ${errorMessageOf(err)}`));
    sock.on("close", () => fail("TS 7 API client socket closed"));
    sock.on("data", readFrom(sock));
    upstream.resume();
  });
  server.on("error", (err) => fail(`TS 7 API local pipe error: ${errorMessageOf(err)}`));
  server.listen(localPipe, () => {
    listening = true;
    markReady();
  });

  const shutdown = async (): Promise<void> => {
    fail("TS 7 API connection closed");
    downstream?.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        // A server whose `listen` never succeeded has nothing to close.
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (err && code !== "ERR_SERVER_NOT_RUNNING") reject(err);
        else resolve();
      });
    });
    if (process.platform !== "win32") await rm(localPipe, { force: true });
  };

  return {
    localPipe,
    ready,
    closed,
    currentFailure: () => failure,
    fail,
    closeOnceAnswered,
    shutdown,
  };
}

/**
 * Opens the bridge inside the caller's scope, which owns both sockets from their creation, and waits until both ends
 * are connected. The bridge closes as soon as the compiler process exits.
 *
 * tsc waits on a new API pipe for one client, and ends the session when that client leaves. The bridge connects as
 * it opens, so closing the scope ends the session in tsc, even a scope that had closed before tsc named the pipe.
 */
export const acquireApiPipeBridge = Effect.fn("ProjectLsp.acquireApiPipeBridge")(function* (
  remotePipe: string,
  tsc: Pick<LspTransport, "exited">,
): Effect.fn.Return<ApiPipeBridge, LspClosedError, Scope.Scope> {
  const bridge = yield* Effect.acquireRelease(
    Effect.try({
      try: () => openApiPipeBridge(remotePipe),
      catch: (error) =>
        new LspClosedError({
          reason: `cannot open a bridge to the TS 7 API pipe ${remotePipe}: ${errorMessageOf(error)}`,
        }),
    }),
    (opened) => Effect.promise(() => opened.shutdown()),
  );
  yield* Effect.forkScoped(
    Deferred.await(tsc.exited).pipe(
      Effect.map((code) => bridge.fail(`language server exited with code ${code ?? "signal"}`)),
    ),
  );
  yield* Deferred.await(bridge.ready);
  return bridge;
});

/**
 * Opens a TS 7 API client on a bridge to a running `tsc --lsp`, inside the scope that holds the bridge: the
 * per-connection `Scope`.
 *
 * Closing that scope runs its finalizers in reverse order of acquisition:
 * 1. the bridge enters its closed state, so every request still on its way is answered locally;
 * 2. the running queries end and release their snapshots (those `release` requests fail at once);
 * 3. `API.close()` finds no live snapshot, and no request is in flight while it disposes the client;
 * 4. the bridge frees the local socket and its pipe file.
 * Nothing in it waits for the compiler, so the scope closes even while `tsc` hangs.
 *
 * A cancelled query has `tsc` finish it and release its snapshot, and its caller waits for that. Only the compiler
 * can release the snapshot, and closing the connection instead would crash a `tsc` that is merely slow (7.0.2 panics
 * when its API client leaves with an answer unwritten).
 *
 * Each query has `lookup.deadlineMs`, whether or not its caller still waits for it. When it passes, `lookup.onOverdue`
 * runs, and then whoever waits fails with `LspTimeoutError`. The query itself stays with the connection: it ends, and
 * releases its snapshot, once `tsc` gets to it.
 */
export const acquireTsApiSession = Effect.fn("ProjectLsp.acquireApiSession")(function* (
  tsApi: TsApiModules,
  bridge: ApiPipeBridge,
  lookup: {
    readonly deadlineMs: number;
    readonly onOverdue: (
      session: ManagedTsApiSession,
      error: LspTimeoutError,
    ) => Effect.Effect<void>;
  },
): Effect.fn.Return<ManagedTsApiSession, LspClosedError, Scope.Scope> {
  const failureOf = (what: string, error: unknown): LspClosedError =>
    bridge.currentFailure() ?? new LspClosedError({ reason: `${what}: ${errorMessageOf(error)}` });

  /** Never rejects: a snapshot of a closed connection is gone with the session that `tsc` dropped. */
  const releaseSnapshot = (snapshot: TsSnapshot): Promise<void> =>
    snapshot.dispose().catch((error: unknown) => {
      if (bridge.currentFailure() !== null) return;
      log.warn("TS 7 snapshot release failed: {error}", { error: errorMessageOf(error) });
    });

  const api = yield* Effect.acquireRelease(
    Effect.callback<TsLspApi, LspClosedError>((resume) => {
      let cancelled = false;
      tsApi.async.API.fromLSPConnection({ pipe: bridge.localPipe }).then(
        (connected) => {
          if (!cancelled) return resume(Effect.succeed(connected));
          connected.close().catch((error: unknown) => {
            log.warn("abandoned TS 7 API session close failed: {error}", {
              error: errorMessageOf(error),
            });
          });
        },
        (error) => {
          if (!cancelled) {
            resume(Effect.fail(failureOf("could not connect to TS 7 API session", error)));
          }
        },
      );
      return Effect.sync(() => {
        cancelled = true;
        // The interrupted handshake leaves the connection unusable; its `initialize` is answered with an error.
        bridge.fail("TS 7 API initialize handshake interrupted");
      });
    }),
    (connected) => Effect.promise(() => connected.close()),
    { interruptible: true },
  );

  // Closing the connection waits until every query has ended, and so until its snapshot is released.
  const queries = yield* FiberSet.make<unknown, LspClosedError | LspTimeoutError>();
  yield* Effect.addFinalizer(() => Effect.sync(() => bridge.fail("TS 7 API connection closed")));

  // Not interruptible: a cancelled query waits for its snapshot and releases it. The closed bridge answers both at once.
  const acquireSnapshot = Effect.acquireRelease(
    Effect.tryPromise({
      try: () => {
        // Clear cached remote source files before fetching the latest LSP snapshot so
        // `textDocument/didChange` edits never resolve stale AST node handles.
        api.clearSourceFileCache();
        return api.getCurrentLanguageServerSnapshot();
      },
      catch: (error) => failureOf("TS 7 API getCurrentLanguageServerSnapshot failed", error),
    }),
    (snapshot) => Effect.promise(() => releaseSnapshot(snapshot)),
  );

  const runQuery = <A>(
    use: (snapshot: TsSnapshot, callerSignal: AbortSignal) => Promise<A>,
  ): Effect.Effect<A, LspClosedError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const snapshot = yield* acquireSnapshot;
        return yield* Effect.tryPromise({
          try: (callerSignal) => use(snapshot, callerSignal),
          catch: (error) => failureOf("TS 7 API request failed", error),
        });
      }),
    ).pipe(Effect.raceFirst(Deferred.await(bridge.closed).pipe(Effect.flatMap(Effect.fail))));

  const withSnapshot = <A>(
    use: (snapshot: TsSnapshot, callerSignal: AbortSignal) => Promise<A>,
  ): Effect.Effect<A, LspClosedError | LspTimeoutError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const query = yield* FiberSet.run(queries, runQuery(use));
        // The deadline runs with the connection, so a caller that leaves waits for what is left of it.
        const ended = yield* FiberSet.run(
          queries,
          Fiber.join(query).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(lookup.deadlineMs),
              orElse: () => {
                const error = new LspTimeoutError({
                  what: "TS 7 API lookup",
                  timeoutMs: lookup.deadlineMs,
                });
                query.interruptUnsafe();
                return Effect.andThen(lookup.onOverdue(session, error), Effect.fail(error));
              },
            }),
          ),
        );
        const exit = yield* restore(Fiber.await(ended)).pipe(
          // A caller that leaves has tsc end the query, and waits for its snapshot to be released.
          Effect.onInterrupt(() => {
            query.interruptUnsafe();
            return Fiber.await(ended);
          }),
        );
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
          // Only closing the connection interrupts a query whose caller still waits for it.
          return yield* bridge.fail("TS 7 API connection closed");
        }
        return yield* exit;
      }),
    );

  const session: ManagedTsApiSession = {
    closed: bridge.closed,
    drain: FiberSet.awaitEmpty(queries).pipe(
      Effect.andThen(
        Effect.sync(() =>
          bridge.closeOnceAnswered("TS 7 API session retired after a lookup timed out"),
        ),
      ),
      Effect.andThen(Deferred.await(bridge.closed)),
      Effect.asVoid,
    ),
    withSnapshot,
  };
  return session;
});

let cachedModules: TsApiModules | undefined;

async function defaultLoadTsApi(): Promise<TsApiModules> {
  if (cachedModules) return cachedModules;
  const [asyncMod, astMod, fsMod] = await Promise.all([
    import("typescript/async"),
    import("typescript/ast"),
    import("typescript/fs"),
  ]);
  cachedModules = { async: asyncMod, ast: astMod, fs: fsMod };
  return cachedModules;
}

/**
 * Dynamically loads TypeScript 7.1's `typescript/async` and `typescript/ast` modules.
 *
 * Isolates all `typescript/{async,ast}` imports behind one module boundary so a missing or
 * incompatible TS 7 API module surfaces as `LspExecutableError` ("LSP unavailable") instead of
 * crashing editor startup.
 */
export const loadTsApi = Effect.fn("ProjectLsp.loadTsApi")(function* (
  projectRoot: string,
  loader: () => Promise<TsApiModules> = defaultLoadTsApi,
): Effect.fn.Return<TsApiModules, LspExecutableError> {
  return yield* Effect.tryPromise({
    try: () => loader(),
    catch: (error) =>
      new LspExecutableError({
        projectRoot,
        reason: `TypeScript 7 API module unavailable: ${error instanceof Error ? error.message : String(error)}`,
      }),
  });
});
