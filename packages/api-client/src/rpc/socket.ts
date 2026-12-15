import { Platform, type PlatformSocket } from "@takten/platform";
import { Array as EffectArray, Duration, Effect, Layer, Scope } from "effect";
import { Socket } from "effect/socket";

import { truncateUtf8ByCodePoint, utf8ByteLength } from "./utf8";

export const DEFAULT_WS_OPEN_TIMEOUT_MS = 10_000;
export const DEFAULT_WS_MAX_BUFFERED_FRAMES = 512;
export const DEFAULT_WS_HIGH_WATER_MARK_BYTES = 4 * 1024 * 1024;
export const WS_CLOSE_REASON_MAX_BYTES = 123;

/**
 * Maps internal/RFC WebSocket close codes to the subset permitted by browser & mini-game
 * client `WebSocket.close(code, reason)` (`1000` or `3000..4999`).
 */
export function mapClientCloseCode(code: number | undefined): number {
  if (code === undefined || code === 1000) {
    return 1000;
  }
  if (code >= 3000 && code <= 4999) {
    return code;
  }
  if (code === 1008) {
    return 4008;
  }
  if (code === 1009) {
    return 4009;
  }
  return 1000;
}

export function sanitizeCloseReason(reason: string | undefined): string {
  if (!reason) {
    return "";
  }
  return truncateUtf8ByCodePoint(reason, WS_CLOSE_REASON_MAX_BYTES);
}

export interface PlatformRpcSocketOptions {
  readonly protocols?: readonly string[];
  /** When set, verifies `open.protocol === expectedProtocol` during handshake. */
  readonly expectedProtocol?: string;
  readonly openTimeout?: Duration.Input;
  readonly maxBufferedFrames?: number;
  readonly highWaterMarkBytes?: number;
  /** Invoked on every failed handshake attempt with the monotonic consecutive open failure count. */
  readonly onOpenFailure?: (consecutiveOpenFailures: number, error: Socket.SocketError) => void;
  /** Invoked when a connection handshake succeeds (`consecutiveOpenFailures` resets to `0`). */
  readonly onOpenSuccess?: (generation: number) => void;
}

function frameByteSize(frame: Uint8Array | string): number {
  if (typeof frame === "string") {
    return Math.max(1, utf8ByteLength(frame));
  }
  return Math.max(1, frame.byteLength);
}

/**
 * Adapts `@takten/platform`'s `connectSocket` into an `effect/socket` `Socket.Socket`
 * enforcing all 6 Takten V2 cross-platform client invariants:
 * 1. `reader` resolves only after `"open"` (`openTimeout` default `10s`) + optional subprotocol check;
 * 2. Binary frames are copied immediately (`event.data.slice()`) before host invalidates view;
 * 3. `writer` is bound to connection generation `gen` and fails immediately with `SocketWriteError` when disconnected;
 * 4. Bounded non-blocking inbound queue (`maxBufferedFrames` & `highWaterMarkBytes`) draining queued batches (`isArrayNonEmpty`) before surfacing terminal close/error;
 * 5. Immediate wakeup of suspended `pull` on local `Scope` close;
 * 6. Client close code mapping (`1000`/`3000-4999`, `1008->4008`, `1009->4009`, else `1000`) & UTF-8 codepoint-safe `<= 123B` reason truncation.
 */
export const platformRpcSocket = (
  url: string | Effect.Effect<string>,
  options: PlatformRpcSocketOptions = {},
): Effect.Effect<Socket.Socket, never, Platform> =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const openTimeoutMs =
      options.openTimeout !== undefined
        ? Duration.toMillis(options.openTimeout)
        : DEFAULT_WS_OPEN_TIMEOUT_MS;
    const maxBufferedFrames = options.maxBufferedFrames ?? DEFAULT_WS_MAX_BUFFERED_FRAMES;
    const highWaterMarkBytes = options.highWaterMarkBytes ?? DEFAULT_WS_HIGH_WATER_MARK_BYTES;

    let nextGen = 0;
    let consecutiveOpenFailures = 0;
    let firstHandshakeSettled = false;
    let activeConn: { readonly gen: number; readonly socket: PlatformSocket } | undefined;

    // Waiters only for writes issued before the very first handshake settles (because
    // RpcClient.makeProtocolSocket acquires `socket.writer` prior to forking `socket.reader`).
    let initialWaiters: Array<(err?: Socket.SocketError) => void> = [];

    const settleInitialWaiters = (err?: Socket.SocketError) => {
      if (firstHandshakeSettled) return;
      firstHandshakeSettled = true;
      const due = initialWaiters;
      initialWaiters = [];
      for (const resume of due) {
        resume(err);
      }
    };

    const recordOpenFailure = (err: Socket.SocketError) => {
      consecutiveOpenFailures += 1;
      settleInitialWaiters(err);
      options.onOpenFailure?.(consecutiveOpenFailures, err);
    };

    const reader: Socket.Socket["reader"] = Effect.gen(function* () {
      const readerScope = yield* Scope.Scope;
      const targetUrl = typeof url === "string" ? url : yield* url;
      const gen = ++nextGen;

      const ws = yield* Scope.provide(
        platform.connectSocket(
          targetUrl,
          options.protocols !== undefined ? { protocols: options.protocols } : undefined,
        ),
        readerScope,
      );

      type PullResume = (
        eff: Effect.Effect<
          EffectArray.NonEmptyReadonlyArray<Uint8Array | string>,
          Socket.SocketError
        >,
      ) => void;

      let opened = ws.state === "open";
      let overflowed = false;
      let bufferedFrames: Array<Uint8Array | string> = [];
      let bufferedBytes = 0;
      let terminalError: Socket.SocketError | undefined;
      let pullWaiter: PullResume | undefined;
      let openResume: ((eff: Effect.Effect<void, Socket.SocketError>) => void) | undefined;

      const drainBatchUnsafe = ():
        EffectArray.NonEmptyReadonlyArray<Uint8Array | string> | undefined => {
        if (!EffectArray.isArrayNonEmpty(bufferedFrames)) {
          return undefined;
        }
        const batch = bufferedFrames;
        bufferedFrames = [];
        bufferedBytes = 0;
        return batch;
      };

      const failConnection = (err: Socket.SocketError) => {
        if (terminalError === undefined) {
          terminalError = err;
        }
        if (activeConn?.gen === gen) {
          activeConn = undefined;
        }
        if (openResume !== undefined) {
          const resume = openResume;
          openResume = undefined;
          resume(Effect.fail(terminalError));
        }
        if (pullWaiter !== undefined) {
          const resume = pullWaiter;
          pullWaiter = undefined;
          const batch = drainBatchUnsafe();
          if (batch !== undefined) {
            resume(Effect.succeed(batch));
          } else {
            resume(Effect.fail(terminalError));
          }
        }
      };

      const unsubscribe = ws.onEvent((event) => {
        switch (event.type) {
          case "open": {
            if (terminalError !== undefined) return;
            if (
              options.expectedProtocol !== undefined &&
              event.protocol !== options.expectedProtocol
            ) {
              const protoErr = new Socket.SocketError({
                reason: new Socket.SocketOpenError({
                  kind: "Unknown",
                  cause: new Error(
                    `WebSocket subprotocol mismatch: expected "${options.expectedProtocol}", received "${event.protocol}"`,
                  ),
                }),
              });
              try {
                ws.close(4002, sanitizeCloseReason("Subprotocol mismatch"));
              } catch {
                // Ignore close error on rejected handshake
              }
              failConnection(protoErr);
              return;
            }
            opened = true;
            if (openResume !== undefined) {
              const resume = openResume;
              openResume = undefined;
              resume(Effect.void);
            }
            break;
          }

          case "message": {
            if (overflowed || terminalError !== undefined) {
              return;
            }
            // Copy Uint8Array view immediately: PlatformSocket only guarantees view validity during callback.
            const copied = typeof event.data === "string" ? event.data : event.data.slice();
            const size = frameByteSize(copied);

            if (
              bufferedFrames.length + 1 > maxBufferedFrames ||
              bufferedBytes + size > highWaterMarkBytes
            ) {
              overflowed = true;
              const readErr = new Socket.SocketError({
                reason: new Socket.SocketReadError({
                  cause: new Error(
                    `Inbound WebSocket buffer exceeded (frames=${bufferedFrames.length + 1}/${maxBufferedFrames}, bytes=${bufferedBytes + size}/${highWaterMarkBytes})`,
                  ),
                }),
              });
              failConnection(readErr);
              try {
                ws.close(4008, sanitizeCloseReason("Inbound buffer limit exceeded"));
              } catch {
                // Socket may already be closing
              }
              return;
            }

            bufferedFrames.push(copied);
            bufferedBytes += size;

            if (pullWaiter !== undefined) {
              const batch = drainBatchUnsafe();
              if (batch !== undefined) {
                const resume = pullWaiter;
                pullWaiter = undefined;
                resume(Effect.succeed(batch));
              }
            }
            break;
          }

          case "close": {
            const sockErr = !opened
              ? new Socket.SocketError({
                  reason: new Socket.SocketOpenError({
                    kind: "Unknown",
                    cause:
                      event.error ??
                      new Error(`WebSocket closed before open (${event.code}: ${event.reason})`),
                  }),
                })
              : new Socket.SocketError({
                  reason: new Socket.SocketCloseError({
                    code: event.code,
                    ...(event.reason ? { closeReason: event.reason } : {}),
                  }),
                });
            failConnection(sockErr);
            break;
          }
        }
      });

      yield* Scope.addFinalizer(
        readerScope,
        Effect.sync(() => {
          unsubscribe();
          if (activeConn?.gen === gen) {
            activeConn = undefined;
          }
          const localCloseErr = new Socket.SocketError({
            reason: new Socket.SocketCloseError({
              code: 1000,
              closeReason: "Reader scope closed",
            }),
          });
          settleInitialWaiters(localCloseErr);
          failConnection(localCloseErr);
          try {
            ws.close(1000, "");
          } catch {
            // Already closed by platform scope
          }
        }),
      );

      if (!opened) {
        if (terminalError !== undefined) {
          recordOpenFailure(terminalError);
          return yield* Effect.fail(terminalError);
        }

        const waitOpen = Effect.callback<void, Socket.SocketError>((resume) => {
          if (opened) {
            resume(Effect.void);
            return;
          }
          if (terminalError !== undefined) {
            resume(Effect.fail(terminalError));
            return;
          }
          openResume = resume;
          return Effect.sync(() => {
            if (openResume === resume) {
              openResume = undefined;
            }
          });
        }).pipe(
          Effect.timeoutOrElse({
            duration: openTimeoutMs,
            orElse: () =>
              Effect.sync(() => {
                try {
                  ws.close(1000, sanitizeCloseReason("Open timeout"));
                } catch {
                  // Ignore
                }
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new Socket.SocketError({
                      reason: new Socket.SocketOpenError({
                        kind: "Timeout",
                        cause: new Error(`WebSocket open timed out after ${openTimeoutMs}ms`),
                      }),
                    }),
                  ),
                ),
              ),
          }),
        );

        const openResult = yield* Effect.exit(waitOpen);
        if (openResult._tag === "Failure") {
          const failureErr =
            terminalError ??
            new Socket.SocketError({
              reason: new Socket.SocketOpenError({
                kind: "Timeout",
                cause: new Error(`WebSocket open failed`),
              }),
            });
          recordOpenFailure(failureErr);
          return yield* Effect.fail(failureErr);
        }
      }

      if (terminalError !== undefined) {
        recordOpenFailure(terminalError);
        return yield* Effect.fail(terminalError);
      }

      consecutiveOpenFailures = 0;
      activeConn = { gen, socket: ws };
      settleInitialWaiters(undefined);
      options.onOpenSuccess?.(gen);

      const pull = Effect.callback<
        EffectArray.NonEmptyReadonlyArray<Uint8Array | string>,
        Socket.SocketError
      >((resume) => {
        const batch = drainBatchUnsafe();
        if (batch !== undefined) {
          resume(Effect.succeed(batch));
          return;
        }
        if (terminalError !== undefined) {
          resume(Effect.fail(terminalError));
          return;
        }
        pullWaiter = resume;
        return Effect.sync(() => {
          if (pullWaiter === resume) {
            pullWaiter = undefined;
          }
        });
      });

      return {
        pull,
        upgrade: Socket.SocketUpgradeError.unsupported,
      };
    });

    const waitInitialOpenIfPending: Effect.Effect<void, Socket.SocketError> = Effect.suspend(() => {
      if (firstHandshakeSettled) {
        return Effect.void;
      }
      return Effect.callback<void, Socket.SocketError>((resume) => {
        if (firstHandshakeSettled) {
          resume(Effect.void);
          return;
        }
        const cb = (err?: Socket.SocketError) => {
          if (err !== undefined) {
            resume(
              Effect.fail(
                new Socket.SocketError({
                  reason: new Socket.SocketWriteError({ cause: err }),
                }),
              ),
            );
          } else {
            resume(Effect.void);
          }
        };
        initialWaiters.push(cb);
        return Effect.sync(() => {
          const idx = initialWaiters.indexOf(cb);
          if (idx !== -1) {
            initialWaiters.splice(idx, 1);
          }
        });
      });
    });

    const sendSingle = (
      conn: { readonly gen: number; readonly socket: PlatformSocket },
      chunk: Uint8Array | string | Socket.CloseEvent,
    ): Effect.Effect<void, Socket.SocketError> =>
      Effect.sync(() => {
        if (activeConn?.gen !== conn.gen) {
          throw new Error("WebSocket generation changed before send");
        }
        if (Socket.isCloseEvent(chunk)) {
          const mappedCode = mapClientCloseCode(chunk.code);
          const safeReason = sanitizeCloseReason(chunk.reason);
          conn.socket.close(mappedCode, safeReason);
          if (activeConn?.gen === conn.gen) {
            activeConn = undefined;
          }
          return;
        }
        if (conn.socket.state !== "open") {
          throw new Error(`WebSocket is not open (state=${conn.socket.state})`);
        }
        conn.socket.send(chunk);
      }).pipe(
        Effect.catchDefect((cause) =>
          Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketWriteError({ cause }),
            }),
          ),
        ),
      );

    const write = (
      chunk: Uint8Array | string | Socket.CloseEvent,
    ): Effect.Effect<void, Socket.SocketError> =>
      Effect.gen(function* () {
        if (!firstHandshakeSettled && activeConn === undefined) {
          yield* waitInitialOpenIfPending;
        }
        const conn = activeConn;
        if (conn === undefined) {
          return yield* Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketWriteError({
                cause: new Error("WebSocket is disconnected"),
              }),
            }),
          );
        }
        yield* sendSingle(conn, chunk);
      });

    const writeAll = (
      chunks: EffectArray.NonEmptyReadonlyArray<Uint8Array | string>,
    ): Effect.Effect<void, Socket.SocketError> =>
      Effect.gen(function* () {
        if (!firstHandshakeSettled && activeConn === undefined) {
          yield* waitInitialOpenIfPending;
        }
        const conn = activeConn;
        if (conn === undefined) {
          return yield* Effect.fail(
            new Socket.SocketError({
              reason: new Socket.SocketWriteError({
                cause: new Error("WebSocket is disconnected"),
              }),
            }),
          );
        }
        for (let i = 0; i < chunks.length; i += 1) {
          yield* sendSingle(conn, chunks[i]!);
        }
      });

    const writer: Socket.Socket["writer"] = Effect.succeed({
      write,
      writeAll,
    });

    return Socket.make({ reader, writer });
  });

export const layerPlatformRpcSocket = (
  url: string | Effect.Effect<string>,
  options: PlatformRpcSocketOptions = {},
): Layer.Layer<Socket.Socket, never, Platform> =>
  Layer.effect(Socket.Socket, platformRpcSocket(url, options));
