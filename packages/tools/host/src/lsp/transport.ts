import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logger } from "@takten/log";
import { Deferred, Duration, Effect, Scope } from "effect";

import { LspClosedError, LspProtocolError, LspSpawnError } from "./types";

const log = logger("lsp");

export interface LspTransportOptions {
  readonly executable: string;
  readonly cwd: string;
  readonly args?: readonly string[];
  readonly onNotification?: (method: string, params: unknown) => void;
  readonly onServerRequest?: (method: string, params: unknown) => unknown;
}

export interface LspTransport {
  readonly pid: number;
  /** Completes when the underlying `tsc --lsp` process exits. */
  readonly exited: Deferred.Deferred<number | null>;
  /**
   * Completes when the host gives this process up, with the reason. Such a tsc may still run and hold what the host
   * can neither name nor release, so whoever supervises the process ends it and starts another.
   */
  readonly givenUp: Deferred.Deferred<LspClosedError>;
  /** Gives this process up: see `givenUp`. A write to tsc that fails does so by itself, with its cause. */
  giveUp(reason: string): void;
  /**
   * Asks tsc and waits for its answer, however long that takes: whoever asks holds the deadline. A caller that stops
   * waiting tells tsc so, and the late answer finds nobody.
   */
  request(
    method: string,
    params?: unknown,
  ): Effect.Effect<unknown, LspProtocolError | LspClosedError>;
  notify(method: string, params?: unknown): Effect.Effect<void, LspClosedError>;
  /** Ends the server process at once, without asking it to shut down, and waits until it is gone. */
  kill(): Effect.Effect<void>;
}

interface JsonRpcMessage {
  readonly jsonrpc?: string;
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

/** tsc puts its API pipe at `$TMPDIR/tsgo-api-<16 hex>-<16 hex>`. */
const TSC_PIPE_NAME = "/tsgo-api-0123456789abcdef-0123456789abcdef";
/** Of a Unix socket path, without the final NUL; macOS has the least room. */
const MAX_SOCKET_PATH = 103;

/** Where a private folder of tsc's still leaves room for the path of its API pipe. Windows pipes are no files. */
function tscTempBase(): string {
  const base = tmpdir();
  const fits = base.length + "/ets-tsc-XXXXXX".length + TSC_PIPE_NAME.length <= MAX_SOCKET_PATH;
  return fits || process.platform === "win32" ? base : "/tmp";
}

interface WritableSink {
  write(chunk: string): unknown;
  flush(): unknown;
}

const catchSinkError = (result: unknown, onError: (cause: unknown) => void): void => {
  if (
    result !== null &&
    (typeof result === "object" || typeof result === "function") &&
    "then" in result &&
    typeof result.then === "function"
  ) {
    Promise.resolve(result).catch(onError);
  }
};

/** Writes and flushes a frame onto a Bun FileSink, routing both sync throws and async rejections to `onError`. */
export function safeWriteSink(
  sink: WritableSink,
  frame: string,
  onError: (cause: unknown) => void,
): void {
  try {
    catchSinkError(sink.write(frame), onError);
    catchSinkError(sink.flush(), onError);
  } catch (cause) {
    onError(cause);
  }
}

/**
 * Spawns `tsc --lsp --stdio` and binds its lifetime to the enclosing Effect `Scope`.
 *
 * Speaks LSP JSON-RPC 2.0 directly over stdio using `Content-Length` byte framing. Closing the scope sends `shutdown`
 * and `exit`, closes stdin, and kills the process if it does not exit promptly so no orphan compiler processes remain.
 * tsc gets a temporary folder of its own, removed after it exited, so pipes that a killed tsc could not remove go too.
 */
export const startLspTransport = Effect.fn("ProjectLsp.startTransport")(function* (
  options: LspTransportOptions,
): Effect.fn.Return<LspTransport, LspSpawnError, Scope.Scope> {
  const args = options.args ?? ["--lsp", "--stdio"];
  const exited = yield* Deferred.make<number | null>();
  const givenUp = yield* Deferred.make<LspClosedError>();
  /** The requests that somebody waits for an answer to. */
  const pending = new Map<
    number,
    {
      readonly method: string;
      readonly deferred: Deferred.Deferred<unknown, LspProtocolError | LspClosedError>;
    }
  >();
  let nextId = 1;
  let closed = false;

  const giveUp = (reason: string): void => {
    Deferred.doneUnsafe(givenUp, Effect.succeed(new LspClosedError({ reason })));
  };

  const failPending = (reason: string) => {
    const err = new LspClosedError({ reason });
    for (const entry of pending.values()) Deferred.doneUnsafe(entry.deferred, Effect.fail(err));
    pending.clear();
  };

  // Acquired first, so it is removed after the process exited.
  const tempDir = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tscTempBase(), "ets-tsc-")),
      catch: (cause) =>
        new LspSpawnError({
          executable: options.executable,
          reason: `cannot create a temporary folder for tsc: ${String(cause)}`,
        }),
    }),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
  );

  const proc = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn([options.executable, ...args], {
          cwd: options.cwd,
          env: { ...process.env, TMPDIR: tempDir },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          onExit: (_child, exitCode, signal) => {
            closed = true;
            const reason =
              signal !== null ? `killed by ${signal}` : `exited with code ${exitCode ?? "unknown"}`;
            failPending(reason);
            Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
          },
        }),
      catch: (cause) =>
        new LspSpawnError({ executable: options.executable, reason: String(cause) }),
    }),
    (child) =>
      Effect.gen(function* () {
        if (!closed) {
          closed = true;
          writeFrame("request shutdown", { id: nextId++, method: "shutdown" });
          writeFrame("notification exit", { method: "exit" });
          try {
            catchSinkError(child.stdin.end(), () => undefined);
          } catch {
            // Pipe already closed during scope teardown.
          }
          failPending("scope closed");
        }
        const finished = yield* Effect.promise(() => child.exited).pipe(
          Effect.timeoutOption(Duration.millis(500)),
        );
        if (finished._tag === "None") {
          child.kill("SIGKILL");
          yield* Effect.promise(() => child.exited);
        }
      }),
  );

  /**
   * Writes one frame to tsc and flushes it: only the flush tells that the pipe is broken. A tsc that takes no frame
   * serves nothing, so a failed write gives the process up, with what was written and why it failed.
   */
  const writeFrame = (what: string, payload: object): void => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...payload });
    const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
    safeWriteSink(proc.stdin, header + body, (cause) =>
      giveUp(`writing ${what} to tsc failed: ${String(cause)}`),
    );
  };

  // Drain stderr into @takten/log so the pipe never fills up. The stream ends when the process does, so a read that
  // fails is a fault of its own.
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) {
      const text = decoder.decode(chunk, { stream: true }).trim();
      if (text.length > 0) log.debug("tsc stderr: {text}", { text });
    }
  })().catch((cause: unknown) => {
    log.warn("reading the stderr of tsc (pid {pid}) failed: {cause}", {
      pid: proc.pid,
      cause: String(cause),
    });
  });

  // Parse Content-Length framed JSON-RPC messages from stdout.
  void (async () => {
    const reader = proc.stdout.getReader();
    let buffer = Buffer.alloc(0);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer = Buffer.concat([buffer, Buffer.from(value)]);
        while (true) {
          const sep = buffer.indexOf("\r\n\r\n");
          if (sep === -1) break;
          const header = buffer.subarray(0, sep).toString("ascii");
          const match = /Content-Length:\s*(\d+)/i.exec(header);
          if (!match) {
            log.warn("malformed LSP header from tsc: {header}", { header });
            buffer = buffer.subarray(sep + 4);
            continue;
          }
          const length = Number(match[1]);
          const end = sep + 4 + length;
          if (buffer.length < end) break;
          const raw = buffer.subarray(sep + 4, end).toString("utf8");
          buffer = buffer.subarray(end);
          let message: JsonRpcMessage;
          try {
            message = JSON.parse(raw) as JsonRpcMessage;
          } catch (error) {
            log.warn("malformed JSON-RPC payload from tsc: {error}", { error: String(error) });
            continue;
          }
          if (message.id !== undefined && message.method === undefined) {
            const entry = pending.get(message.id);
            if (!entry) continue;
            pending.delete(message.id);
            Deferred.doneUnsafe(
              entry.deferred,
              message.error
                ? Effect.fail(
                    new LspProtocolError({
                      method: entry.method,
                      code: message.error.code,
                      detail: message.error.message,
                    }),
                  )
                : Effect.succeed(message.result),
            );
          } else if (message.id !== undefined && message.method !== undefined) {
            // Server-to-client request (e.g. workspace/configuration, client/registerCapability, workspace/diagnostic/refresh).
            const result = options.onServerRequest?.(message.method, message.params) ?? null;
            if (!closed) writeFrame(`response to ${message.method}`, { id: message.id, result });
          } else if (message.method !== undefined) {
            options.onNotification?.(message.method, message.params);
          }
        }
      }
    } catch (error) {
      if (!closed) log.warn("LSP stdout reader ended: {error}", { error: String(error) });
    }
  })();

  const request = Effect.fn("ProjectLsp.request")(function* (
    method: string,
    params?: unknown,
  ): Effect.fn.Return<unknown, LspProtocolError | LspClosedError> {
    if (closed) return yield* new LspClosedError({ reason: "transport already closed" });
    const id = nextId++;
    const deferred = yield* Deferred.make<unknown, LspProtocolError | LspClosedError>();
    pending.set(id, { method, deferred });
    writeFrame(`request ${method}`, params === undefined ? { id, method } : { id, method, params });
    return yield* Deferred.await(deferred).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          pending.delete(id);
          if (!closed) {
            writeFrame(`cancellation of ${method}`, { method: "$/cancelRequest", params: { id } });
          }
        }),
      ),
    );
  });

  const notify = Effect.fn("ProjectLsp.notify")(function* (
    method: string,
    params?: unknown,
  ): Effect.fn.Return<void, LspClosedError> {
    if (closed) return yield* new LspClosedError({ reason: "transport already closed" });
    writeFrame(`notification ${method}`, params === undefined ? { method } : { method, params });
  });

  const kill = Effect.fn("ProjectLsp.kill")(function* () {
    if (closed) return;
    proc.kill("SIGKILL");
    yield* Deferred.await(exited);
  });

  return { pid: proc.pid, exited, givenUp, giveUp, request, notify, kill };
});
