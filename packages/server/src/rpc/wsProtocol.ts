import { Clock, Effect, Exit, Layer, Queue, Schema, type Scope } from "effect";
import { Rpc, type RpcGroup, type RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";

import { Unauthorized } from "../auth";
import type { ConnBudgetService, ConnPermit } from "./budgets";
import { type ActiveRpcRequestInstance, CurrentDispatchClientId } from "./services";
import type { StreamLeaseRegistryService } from "./streamLease";

export const DEFAULT_SERVER_MAX_INBOUND_FRAME_BYTES = 1_048_576;
export const DEFAULT_MAX_HEADER_ENTRIES = 64;
export const DEFAULT_MAX_HEADER_BYTES = 8_192;
/**
 * Soft high-water mark for queued inbound messages per connection before pausing the socket; a
 * single frame carrying more messages than this is rejected with close code `1009` (default `128`).
 * Frames already read by the transport may temporarily exceed this mark and are drained in order.
 */
export const DEFAULT_MAX_INBOUND_BACKLOG = 128;

export function schemaBinaryBoundedLayer(
  maxFrameSize = DEFAULT_SERVER_MAX_INBOUND_FRAME_BYTES,
): Layer.Layer<RpcSerialization.RpcSerialization> {
  return RpcSerialization.layerSchemaBinary({ maxFrameSize });
}

export interface BunRpcWsData {
  readonly kind: "takten-rpc-ws";
  readonly clientId: number;
  readonly permit: ConnPermit;
}

export interface BunRpcSocketLike {
  readonly data: BunRpcWsData;
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
  pause?(): void;
  resume?(): void;
}

export type EnvelopeValidationResult =
  | { readonly ok: true; readonly envelope: RpcMessage.FromClientEncoded }
  | { readonly ok: false; readonly closeCode: number; readonly reason: string };

const VALID_CLIENT_TAGS: ReadonlySet<string> = new Set([
  "Request",
  "Ack",
  "Interrupt",
  "Ping",
  "Eof",
]);

/**
 * Validates raw decoded RPC envelope BEFORE `RpcServer`'s `writeRequest` or `Headers.fromInput` runs:
 * - Rejects `null`, primitives, arrays, `{}` without `_tag` -> `1002` (prevents `request._tag` `TypeError`);
 * - Validates `Request.headers` tuple array bounds and rejects duplicate `authorization` headers
 *   before `Headers.fromInput` could comma-join them.
 */
export function validateRawClientEnvelope(msg: unknown): EnvelopeValidationResult {
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
    return {
      ok: false,
      closeCode: 1002,
      reason: "RPC frame must be a plain object envelope",
    };
  }

  const rec = msg as Record<string, unknown>;
  const tag = rec._tag;
  if (typeof tag !== "string" || !VALID_CLIENT_TAGS.has(tag)) {
    return {
      ok: false,
      closeCode: 1002,
      reason: "Invalid or missing RPC envelope _tag",
    };
  }

  if (tag === "Request") {
    const isNotification = rec.isNotification === true;
    if (!isNotification) {
      const id = rec.id;
      const validId =
        (typeof id === "string" && id.length > 0 && id.length <= 128) ||
        (typeof id === "number" && Number.isSafeInteger(id));
      if (!validId) {
        return {
          ok: false,
          closeCode: 1002,
          reason: "Invalid Request.id",
        };
      }
    }
    if (typeof rec.tag !== "string" || rec.tag.length === 0 || rec.tag.length > 128) {
      return {
        ok: false,
        closeCode: 1002,
        reason: "Invalid Request.tag",
      };
    }

    const headers = rec.headers;
    if (!Array.isArray(headers) || headers.length > DEFAULT_MAX_HEADER_ENTRIES) {
      return {
        ok: false,
        closeCode: 1002,
        reason: "Invalid Request.headers array",
      };
    }

    let headerBytes = 0;
    let authHeaderCount = 0;
    for (let i = 0; i < headers.length; i += 1) {
      const entry = headers[i];
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        typeof entry[1] !== "string" ||
        entry[0].length === 0
      ) {
        return {
          ok: false,
          closeCode: 1002,
          reason: "Malformed Request.headers tuple",
        };
      }
      headerBytes += entry[0].length + entry[1].length;
      if (headerBytes > DEFAULT_MAX_HEADER_BYTES) {
        return {
          ok: false,
          closeCode: 1009,
          reason: "Request headers exceed maximum byte budget",
        };
      }
      if (entry[0].toLowerCase() === "authorization") {
        authHeaderCount += 1;
        if (authHeaderCount > 1) {
          return {
            ok: false,
            closeCode: 1002,
            reason: "Duplicate authorization headers are forbidden",
          };
        }
      }
    }
  } else if (tag === "Ack" || tag === "Interrupt") {
    const reqId = rec.requestId;
    const validReqId =
      (typeof reqId === "string" && reqId.length > 0 && reqId.length <= 128) ||
      (typeof reqId === "number" && Number.isSafeInteger(reqId));
    if (!validReqId) {
      return {
        ok: false,
        closeCode: 1002,
        reason: `Invalid ${tag}.requestId`,
      };
    }
  }

  return {
    ok: true,
    envelope: msg as RpcMessage.FromClientEncoded,
  };
}

export interface ClientRequestTracker {
  readonly bindActiveInstance: (instance: ActiveRpcRequestInstance) => void;
  readonly markInstanceSettled: (instance: ActiveRpcRequestInstance) => void;
  readonly failClientInternalErrorSync?: (clientId: number, reason: string) => void;
}

export interface BunWsRpcProtocolHandle {
  readonly protocol: RpcServer.Protocol["Service"];
  readonly requestTracker: ClientRequestTracker;
  readonly sendSyntheticUnauthorizedExit: (
    clientId: number,
    requestId: RpcMessage.RequestId,
    reason: "expired" | "revoked",
  ) => void;
  readonly closeInternalErrorSync: (clientId: number, reason: string) => void;
  readonly onOpen: (ws: BunRpcSocketLike) => void;
  readonly onMessage: (ws: BunRpcSocketLike, rawData: string | Uint8Array) => void;
  readonly onClose: (ws: BunRpcSocketLike, code?: number, reason?: string) => void;
}

export interface MakeBunWsRpcProtocolOptions<Rpcs extends Rpc.Any> {
  readonly group: RpcGroup.RpcGroup<Rpcs>;
  readonly connBudget: ConnBudgetService;
  readonly streamLeaseRegistry: StreamLeaseRegistryService;
  readonly maxInboundFrameBytes?: number;
  /** When set (`"binary"` or `"json"`), enforces exact WebSocket frame opcode (`1003` on mismatch). */
  readonly strictFrameMode?: "binary" | "json";
  /**
   * Pause a socket once this many inbound messages are actually queued for it, and reject a single
   * frame that decodes to more messages (default `128`). Already-read frames may exceed this mark.
   */
  readonly maxInboundBacklog?: number;
}

function makeReqIdSlotKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Builds a Bun-native `RpcServer.Protocol` over `Queue.unbounded` + `Queue.offerUnsafe`:
 * - Enforces pre-`writeRequest` envelope, header, and frame-size validation (`1002` / `1003` / `1009`);
 * - Guards duplicate `requestId` reuse across BOTH wire execution AND async `Scope` finalizer teardown (`instance.settled`);
 * - Enforces post-`parser.encode` / pre-`ws.send` clock & `StreamLeaseHandle` seal checks;
 * - Cancels stalled `Ack` latches immediately on WS disconnect via `disconnects` queue.
 */
export const makeBunWsRpcProtocol = <Rpcs extends Rpc.Any>(
  options: MakeBunWsRpcProtocolOptions<Rpcs>,
): Effect.Effect<BunWsRpcProtocolHandle, never, RpcSerialization.RpcSerialization | Scope.Scope> =>
  Effect.gen(function* () {
    const serialization = yield* RpcSerialization.RpcSerialization;
    const clock = yield* Clock.Clock;
    const maxInboundFrameBytes =
      options.maxInboundFrameBytes ?? DEFAULT_SERVER_MAX_INBOUND_FRAME_BYTES;
    const maxInboundBacklog = Math.max(
      1,
      Math.floor(options.maxInboundBacklog ?? DEFAULT_MAX_INBOUND_BACKLOG),
    );
    const resumeInboundBacklog = Math.max(1, Math.floor(maxInboundBacklog / 4));

    interface LiveWsConn {
      readonly clientId: number;
      readonly ws: BunRpcSocketLike;
      readonly parser: RpcSerialization.Parser;
      closed: boolean;
      pendingInbound: number;
      inboundPaused: boolean;
      readonly inFlightSlots: Map<string, ActiveRpcRequestInstance | "pending_dispatch">;
      readonly rpcTagsBySlot: Map<string, string>;
    }

    const connections = new Map<number, LiveWsConn>();
    const pendingPhase2Permits = new Map<number, ConnPermit>();
    const notifiedDisconnectClients = new Set<number>();
    const inboundQueue = yield* Queue.unbounded<{
      readonly clientId: number;
      readonly message: RpcMessage.FromClientEncoded;
    }>();
    const disconnects = yield* Queue.unbounded<number>();

    const offerDisconnectOnce = (clientId: number) => {
      if (notifiedDisconnectClients.has(clientId)) {
        return;
      }
      if (notifiedDisconnectClients.size >= 16_384) {
        const oldest = notifiedDisconnectClients.values().next().value;
        if (oldest !== undefined) {
          notifiedDisconnectClients.delete(oldest);
        }
      }
      notifiedDisconnectClients.add(clientId);
      Queue.offerUnsafe(disconnects, clientId);
    };

    // Pre-build per-RPC Exit encoders for synthetic Unauthorized stream cutoffs (works identically on SchemaBinary & JSON!)
    const unauthorizedExitEncoders = new Map<
      string,
      (reason: "expired" | "revoked") => RpcMessage.ExitEncoded<unknown, unknown>
    >();
    for (const [tag, rpc] of options.group.requests.entries()) {
      const exitSchema = Rpc.exitSchema(rpc as unknown as Rpc.Any);
      const exitCodec = serialization.codecFor(exitSchema) as Schema.Codec<
        Exit.Exit<unknown, unknown>,
        unknown,
        never,
        never
      >;
      const encodeExit = Schema.encodeUnknownSync(exitCodec);
      unauthorizedExitEncoders.set(tag, (reason) => {
        try {
          return encodeExit(Exit.fail(new Unauthorized({ reason }))) as RpcMessage.ExitEncoded<
            unknown,
            unknown
          >;
        } catch {
          return {
            _tag: "Failure",
            cause: [{ _tag: "Fail", error: { _tag: "Unauthorized", reason } }],
          };
        }
      });
    }

    const closeProtocolViolation = (
      conn: LiveWsConn,
      closeCode: number,
      reason: string,
      sendDefectFirst: boolean,
    ) => {
      if (conn.closed) return;
      conn.closed = true;
      if (sendDefectFirst) {
        try {
          const encodedDefect = conn.parser.encode({
            _tag: "Defect",
            defect: { message: reason },
          });
          if (encodedDefect !== undefined) {
            conn.ws.send(encodedDefect);
          }
        } catch {
          // Ignore send failure while closing violating peer
        }
      }
      try {
        conn.ws.close(closeCode, reason.slice(0, 120));
      } catch {
        // Ignore close error
      }
      finalizeDisconnect(conn.clientId, conn.ws.data.permit);
    };

    const pauseInbound = (conn: LiveWsConn) => {
      if (conn.inboundPaused) return;
      if (typeof conn.ws.pause !== "function" || typeof conn.ws.resume !== "function") return;
      conn.inboundPaused = true;
      conn.ws.pause();
    };

    const finalizeDisconnect = (clientId: number, permit: ConnPermit) => {
      const conn = connections.get(clientId);
      if (conn !== undefined) {
        conn.closed = true;
        connections.delete(clientId);
      }
      pendingPhase2Permits.delete(clientId);
      options.streamLeaseRegistry.sealClientLeasesSync(clientId);
      offerDisconnectOnce(clientId);
      permit.release();
    };

    const closeInternalErrorSync = (clientId: number, reason: string) => {
      const conn = connections.get(clientId);
      if (conn !== undefined) {
        closeProtocolViolation(conn, 1011, reason, false);
      }
    };

    options.streamLeaseRegistry.bindTransportHooks({
      closeClientPhase1Sync(clientId, code, reason) {
        const conn = connections.get(clientId);
        if (!conn || conn.closed) return;
        conn.closed = true;
        connections.delete(clientId);
        pendingPhase2Permits.set(clientId, conn.ws.data.permit);
        try {
          conn.ws.close(code, reason.slice(0, 120));
        } catch {
          // Ignore close error
        }
      },
      notifyDisconnectPhase2Sync(clientId) {
        const permit = pendingPhase2Permits.get(clientId);
        pendingPhase2Permits.delete(clientId);
        options.streamLeaseRegistry.sealClientLeasesSync(clientId);
        offerDisconnectOnce(clientId);
        permit?.release();
      },
    });

    const sendRawEncoded = (conn: LiveWsConn, response: RpcMessage.FromServerEncoded) => {
      if (conn.closed) return;
      let encoded: string | Uint8Array | undefined;
      try {
        encoded = conn.parser.encode(response);
      } catch {
        return;
      }
      if (encoded === undefined || conn.closed) {
        return;
      }

      // Post-encode / pre-ws.send outbound lease & wall-clock expiry gate
      if (response._tag === "Chunk" || response._tag === "Exit") {
        const lease = options.streamLeaseRegistry.getByClientRequest(
          conn.clientId,
          response.requestId,
        );
        if (lease !== undefined) {
          if (lease.outboundSealed) {
            return;
          }
          if (lease.state._tag === "Active") {
            const postEncodeNowMs = clock.currentTimeMillisUnsafe();
            if (postEncodeNowMs >= lease.state.expiresAtMs) {
              options.streamLeaseRegistry.sealStreamLeaseOutboundSync(
                lease,
                "expired",
                postEncodeNowMs,
              );
              return;
            }
          }
        }
      }

      // Clean up "pending_dispatch" slot if RpcServer rejected before entering `onRequest`
      if (response._tag === "Exit") {
        const slotKey = makeReqIdSlotKey(response.requestId);
        if (conn.inFlightSlots.get(slotKey) === "pending_dispatch") {
          conn.inFlightSlots.delete(slotKey);
          conn.rpcTagsBySlot.delete(slotKey);
        }
      }

      try {
        conn.ws.send(encoded);
      } catch {
        closeProtocolViolation(conn, 1011, "Failed to send RPC response", false);
      }
    };

    const sendSyntheticUnauthorizedExit: BunWsRpcProtocolHandle["sendSyntheticUnauthorizedExit"] = (
      clientId,
      requestId,
      reason,
    ) => {
      const conn = connections.get(clientId);
      if (!conn || conn.closed) return;
      const slotKey = makeReqIdSlotKey(requestId);
      const rpcTag = conn.rpcTagsBySlot.get(slotKey);
      const encoderFn = rpcTag !== undefined ? unauthorizedExitEncoders.get(rpcTag) : undefined;
      const exitPayload: RpcMessage.ExitEncoded<unknown, unknown> = encoderFn
        ? encoderFn(reason)
        : {
            _tag: "Failure",
            cause: [{ _tag: "Fail", error: { _tag: "Unauthorized", reason } }],
          };
      try {
        const encoded = conn.parser.encode({
          _tag: "Exit",
          requestId,
          exit: exitPayload,
        } satisfies RpcMessage.ResponseExitEncoded);
        if (encoded !== undefined && !conn.closed) {
          conn.ws.send(encoded);
        }
      } catch {
        // Ignore synthetic write failure on closing socket
      }
    };

    const requestTracker: ClientRequestTracker = {
      bindActiveInstance(instance) {
        const conn = connections.get(instance.clientId);
        if (!conn) return;
        const slotKey = makeReqIdSlotKey(instance.requestId);
        conn.inFlightSlots.set(slotKey, instance);
      },
      markInstanceSettled(instance) {
        instance.settled = true;
        const conn = connections.get(instance.clientId);
        if (conn) {
          const slotKey = makeReqIdSlotKey(instance.requestId);
          if (conn.inFlightSlots.get(slotKey) === instance) {
            conn.inFlightSlots.delete(slotKey);
            conn.rpcTagsBySlot.delete(slotKey);
          }
        }
        for (const cb of instance.onSettledCallbacks) {
          cb();
        }
        instance.onSettledCallbacks.length = 0;
      },
      failClientInternalErrorSync: closeInternalErrorSync,
    };

    const cleanProtocol = yield* RpcServer.Protocol.make(
      Effect.fnUntraced(function* (writeRequest) {
        yield* Effect.gen(function* () {
          while (true) {
            const item = yield* Queue.take(inboundQueue);
            const conn = connections.get(item.clientId);
            if (conn !== undefined && conn.pendingInbound > 0) {
              conn.pendingInbound -= 1;
              if (conn.inboundPaused && conn.pendingInbound <= resumeInboundBacklog) {
                conn.inboundPaused = false;
                conn.ws.resume?.();
              }
            }
            yield* Effect.provideService(
              writeRequest(item.clientId, item.message),
              CurrentDispatchClientId,
              item.clientId,
            );
          }
        }).pipe(Effect.forkScoped);

        return {
          disconnects,
          supportsAck: true,
          supportsTransferables: false,
          supportsSpanPropagation: true,
          supportsNotifications: true,
          codecFor: serialization.codecFor,
          initialMessage: Effect.succeedNone,
          clientIds: Effect.sync(() => new Set(connections.keys())),
          send: (clientId, response) =>
            Effect.sync(() => {
              const conn = connections.get(clientId);
              if (!conn) return;
              sendRawEncoded(conn, response);
            }),
          end: (clientId) =>
            Effect.sync(() => {
              const conn = connections.get(clientId);
              if (!conn || conn.closed) return;
              conn.closed = true;
              try {
                conn.ws.close(1000, "RPC session ended");
              } catch {
                // Ignore
              }
              finalizeDisconnect(clientId, conn.ws.data.permit);
            }),
        };
      }),
    );

    const textByteLen = new TextEncoder();

    return {
      protocol: cleanProtocol,
      requestTracker,
      sendSyntheticUnauthorizedExit,
      closeInternalErrorSync,

      onOpen(ws) {
        const { clientId } = ws.data;
        connections.set(clientId, {
          clientId,
          ws,
          parser: serialization.makeUnsafe(),
          closed: false,
          pendingInbound: 0,
          inboundPaused: false,
          inFlightSlots: new Map(),
          rpcTagsBySlot: new Map(),
        });
      },

      onMessage(ws, rawData) {
        const conn = connections.get(ws.data.clientId);
        if (!conn || conn.closed) return;

        // 1. Frame opcode check (1003 Unsupported Data)
        if (options.strictFrameMode === "binary" && typeof rawData === "string") {
          closeProtocolViolation(conn, 1003, "Expected binary WebSocket frame", false);
          return;
        }
        if (options.strictFrameMode === "json" && typeof rawData !== "string") {
          closeProtocolViolation(conn, 1003, "Expected text WebSocket frame", false);
          return;
        }

        // 2. Inbound frame byte budget check (1009 Message Too Big)
        const byteLength =
          typeof rawData === "string" ? textByteLen.encode(rawData).byteLength : rawData.byteLength;
        if (byteLength > maxInboundFrameBytes) {
          closeProtocolViolation(conn, 1009, "Inbound RPC frame exceeds maxFrameSize", false);
          return;
        }

        // 3. Decode via RpcSerialization.Parser
        let decodedBatch: ReadonlyArray<unknown>;
        try {
          decodedBatch = conn.parser.decode(rawData);
        } catch (err) {
          const isTooBig =
            typeof err === "object" &&
            err !== null &&
            ((err as { readonly _tag?: unknown })._tag === "MaxBufferSizeExceeded" ||
              (err instanceof Error && /exceeded.*max|frame.*size/i.test(err.message)));
          closeProtocolViolation(
            conn,
            isTooBig ? 1009 : 1002,
            isTooBig ? "RPC frame exceeded maxFrameSize" : "Malformed RPC wire payload",
            !isTooBig,
          );
          return;
        }

        if (!Array.isArray(decodedBatch) || decodedBatch.length === 0) {
          closeProtocolViolation(conn, 1002, "Empty or non-batch RPC decode output", true);
          return;
        }

        // A single frame can carry a JSON array or SchemaBinary batch. Bound the messages it may
        // enqueue so one decoded frame cannot bypass the connection backlog limit.
        if (decodedBatch.length > maxInboundBacklog) {
          closeProtocolViolation(
            conn,
            1009,
            `RPC frame exceeds maxInboundBacklog (${maxInboundBacklog} messages)`,
            false,
          );
          return;
        }

        for (const rawMsg of decodedBatch) {
          const checked = validateRawClientEnvelope(rawMsg);
          if (!checked.ok) {
            closeProtocolViolation(
              conn,
              checked.closeCode,
              checked.reason,
              checked.closeCode === 1002,
            );
            return;
          }

          const envelope = checked.envelope;
          if (envelope._tag === "Ping") {
            try {
              const pong = conn.parser.encode({ _tag: "Pong" });
              if (pong !== undefined && !conn.closed) {
                conn.ws.send(pong);
              }
            } catch {
              closeProtocolViolation(conn, 1011, "Failed to send RPC Pong", false);
              return;
            }
            continue;
          }

          if (envelope._tag === "Request" && envelope.isNotification !== true) {
            const slotKey = makeReqIdSlotKey(envelope.id);
            const existing = conn.inFlightSlots.get(slotKey);
            if (existing !== undefined) {
              // Duplicate in-flight requestId (including while async Scope finalizer is still running!)
              closeProtocolViolation(
                conn,
                1002,
                `Duplicate in-flight requestId: ${String(envelope.id)}`,
                true,
              );
              return;
            }
            conn.inFlightSlots.set(slotKey, "pending_dispatch");
            conn.rpcTagsBySlot.set(slotKey, envelope.tag);
          }

          conn.pendingInbound += 1;
          Queue.offerUnsafe(inboundQueue, {
            clientId: conn.clientId,
            message: envelope,
          });
          // Pause only after an item is queued so every paused socket has a queue wakeup that
          // drains it and resumes; Ping-only frames never pause.
          if (conn.pendingInbound >= maxInboundBacklog) pauseInbound(conn);
        }
      },

      onClose(ws) {
        finalizeDisconnect(ws.data.clientId, ws.data.permit);
      },
    };
  });
