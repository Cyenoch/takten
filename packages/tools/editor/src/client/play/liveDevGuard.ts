import {
  type PlatformApi,
  PlatformError,
  type PlatformHttpRequest,
  type PlatformHttpSend,
} from "@takten/platform";
import { Effect, Exit, Option, Schema } from "effect";

export type EditorRunEnvState =
  | { readonly mode: "sandbox"; readonly rpcBackend: "schema-mock" | "inproc-fullstack" }
  | { readonly mode: "live-dev"; readonly sync: "live-attached" }
  | {
      readonly mode: "live-dev";
      readonly sync: "diverged-dry-run";
      readonly divergedAtStep: number;
    };

export type RunEnvEvent =
  | { readonly type: "ENTER_SANDBOX"; readonly rpcBackend: "schema-mock" | "inproc-fullstack" }
  | { readonly type: "ATTACH_LIVE_DEV" }
  | { readonly type: "DIVERGE_AT_STEP"; readonly step: number }
  | { readonly type: "RECONNECT_LIVE" }
  | { readonly type: "RESTART_LIVE" };

export function defaultRunEnvState(hasProjectServer: boolean): EditorRunEnvState {
  return {
    mode: "sandbox",
    rpcBackend: hasProjectServer ? "inproc-fullstack" : "schema-mock",
  };
}

/** Single pure transition entry point for `EditorRunEnvState` (eliminates split-brain boolean flags). */
export function transitionRunEnvState(
  state: EditorRunEnvState,
  event: RunEnvEvent,
): EditorRunEnvState {
  switch (event.type) {
    case "ENTER_SANDBOX":
      return { mode: "sandbox", rpcBackend: event.rpcBackend };
    case "ATTACH_LIVE_DEV":
      return { mode: "live-dev", sync: "live-attached" };
    case "DIVERGE_AT_STEP":
      if (state.mode !== "live-dev") return state;
      if (state.sync === "diverged-dry-run") return state;
      return { mode: "live-dev", sync: "diverged-dry-run", divergedAtStep: event.step };
    case "RECONNECT_LIVE":
    case "RESTART_LIVE":
      return state.mode === "live-dev" ? { mode: "live-dev", sync: "live-attached" } : state;
  }
}

export class LiveDevDryRunError extends Schema.TaggedError<LiveDevDryRunError>()(
  "LiveDevDryRunError",
  {
    tag: Schema.String,
    channel: Schema.Literals(["Unary", "Stream", "HttpApi", "RoomPacket"]),
    stepIndex: Schema.Int,
    divergedAtStep: Schema.Int,
  },
) {
  override get message(): string {
    return `[live-dev] Diverged from live timeline (@ step ${this.divergedAtStep}); external write ${this.channel}:${this.tag} suspended (dry-run)`;
  }
}

export type NetworkChannel = "Unary" | "Stream" | "HttpApi" | "RoomPacket";
export type HttpWriteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface NetworkCallRecord {
  readonly seq: number;
  readonly stepIndex: number;
  readonly timelineEpoch: number;
  readonly channel: NetworkChannel;
  readonly tag: string;
  readonly method?: HttpWriteMethod;
  readonly payload: unknown;
  readonly response?: unknown;
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly durationMs: number;
  readonly sqlDurationMs?: number;
  readonly errorTag?: string;
  readonly errorMessage?: string;
  readonly idempotencyKey?: string;
}

export interface LiveDevGuardOptions {
  readonly initialState?: EditorRunEnvState;
  readonly currentStep: () => number;
  readonly currentEpoch: () => number;
  readonly isWriteRpc?: (tag: string, payload: unknown) => boolean;
  readonly maxRecords?: number;
  readonly onRecord?: (record: NetworkCallRecord) => void;
  readonly onStateChange?: (state: EditorRunEnvState) => void;
  readonly externalWriteBlocker?: () => string | null;
}

interface LiveDevSession {
  readonly isDisposed: boolean;
  externalWriteRestriction(): string | null;
}

export interface LiveDevGuard {
  readonly getState: () => EditorRunEnvState;
  readonly transition: (event: RunEnvEvent) => EditorRunEnvState;
  readonly writeRestriction: () => string | null;
  readonly isWriteBlocked: () => boolean;
  readonly attachSession: (session: LiveDevSession) => void;
  readonly guardHttpSend: (baseHttpSend: PlatformHttpSend) => PlatformHttpSend;
  readonly guardConnectSocket: (
    baseConnectSocket: PlatformApi["connectSocket"],
  ) => PlatformApi["connectSocket"];
  readonly interceptRpcCall: (ctx: {
    readonly tag: string;
    readonly payload?: unknown;
    readonly channel?: "Unary" | "Stream";
    readonly headers?: Readonly<Record<string, string>>;
    readonly idempotencyKey?: string;
    readonly isWrite?: boolean;
  }) => Effect.Effect<void, LiveDevDryRunError>;
  readonly guardOutboundPacket: (packet: {
    readonly tag: string;
    readonly payload?: unknown;
    readonly isWrite?: boolean;
  }) => boolean;
  readonly recordCall: (
    entry: Omit<NetworkCallRecord, "seq" | "stepIndex" | "timelineEpoch"> & {
      readonly stepIndex?: number;
      readonly timelineEpoch?: number;
    },
  ) => NetworkCallRecord;
  readonly records: () => readonly NetworkCallRecord[];
  readonly clearRecords: () => void;
}

const DEFAULT_MAX_NETWORK_RECORDS = 500;
const READ_ONLY_RPC_PREFIX_RE =
  /^(?:get|list|fetch|query|read|inspect|ping|check|health)(?:$|[A-Z_])/i;

function defaultIsWriteRpc(tag: string): boolean {
  return !READ_ONLY_RPC_PREFIX_RE.test(tag);
}

function isHttpWriteMethod(method: PlatformHttpRequest["method"]): boolean {
  return method === "POST" || method === "PUT" || method === "DELETE";
}

function extractIdempotencyKey(
  payload: unknown,
  headers?: Readonly<Record<string, string>>,
): string | undefined {
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "idempotency-key" || k.toLowerCase() === "x-idempotency-key") {
        if (v.length > 0) return v;
      }
    }
  }
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    const raw = (payload as Record<string, unknown>).idempotencyKey;
    if (typeof raw === "string" && raw.length > 0) return raw;
  }
  if (typeof payload === "string" && payload.startsWith("{")) {
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      if (typeof parsed.idempotencyKey === "string" && parsed.idempotencyKey.length > 0) {
        return parsed.idempotencyKey;
      }
    } catch {
      // ignore non-JSON payloads
    }
  }
  return undefined;
}

const nowMs = (): number =>
  (globalThis as { readonly performance?: { now(): number } }).performance?.now() ?? Date.now();

/**
 * Runtime circuit breaker for `Live Dev` (`diverged-dry-run`) and step-anchored network recorder
 * across `Unary` / `Stream` / `HttpApi` / `RoomPacket` outbound channels (`R-13`).
 */
export function createLiveDevGuard(options: LiveDevGuardOptions): LiveDevGuard {
  let state: EditorRunEnvState = options.initialState ?? defaultRunEnvState(false);
  let seq = 1;
  const maxRecords = options.maxRecords ?? DEFAULT_MAX_NETWORK_RECORDS;
  const callLog: NetworkCallRecord[] = [];
  const isWriteRpc = options.isWriteRpc ?? ((tag: string) => defaultIsWriteRpc(tag));
  let session: LiveDevSession | undefined;

  const writeRestriction = (): string | null =>
    (session ? session.externalWriteRestriction() : options.externalWriteBlocker?.()) ??
    (state.mode === "live-dev" && state.sync === "diverged-dry-run"
      ? "Live Dev writes are suspended"
      : null);
  const isWriteBlocked = () => writeRestriction() !== null;

  const recordCall: LiveDevGuard["recordCall"] = (entry) => {
    const rec: NetworkCallRecord = {
      ...entry,
      seq: seq++,
      stepIndex: entry.stepIndex ?? options.currentStep(),
      timelineEpoch: entry.timelineEpoch ?? options.currentEpoch(),
    };
    callLog.push(rec);
    if (callLog.length > maxRecords) {
      callLog.splice(0, callLog.length - maxRecords);
    }
    options.onRecord?.(rec);
    return rec;
  };

  const transition = (event: RunEnvEvent): EditorRunEnvState => {
    // A stale menu must not redirect a closing game's final save to a different backend.
    if (session?.isDisposed) return state;
    const next = transitionRunEnvState(state, event);
    if (next !== state) {
      state = next;
      options.onStateChange?.(state);
    }
    return state;
  };

  const blockDryRun = (params: {
    readonly channel: NetworkCallRecord["channel"];
    readonly tag: string;
    readonly recordTag?: string;
    readonly method?: NetworkCallRecord["method"];
    readonly payload: unknown;
    readonly idempotencyKey?: string;
  }): LiveDevDryRunError => {
    const stepIndex = options.currentStep();
    const divergedAtStep =
      state.mode === "live-dev" && state.sync === "diverged-dry-run"
        ? state.divergedAtStep
        : stepIndex;
    const err = new LiveDevDryRunError({
      tag: params.tag,
      channel: params.channel,
      stepIndex,
      divergedAtStep,
    });
    recordCall({
      stepIndex,
      channel: params.channel,
      tag: params.recordTag ?? params.tag,
      ...(params.method !== undefined && { method: params.method }),
      payload: params.payload,
      ok: false,
      dryRun: true,
      durationMs: 0,
      errorTag: "LiveDevDryRunBlocked",
      errorMessage: err.message,
      ...(params.idempotencyKey !== undefined && { idempotencyKey: params.idempotencyKey }),
    });
    return err;
  };

  const guardHttpSend =
    (baseHttpSend: PlatformHttpSend): PlatformHttpSend =>
    (request) => {
      const method: HttpWriteMethod = request.method ?? "GET";
      const idempotencyKey = extractIdempotencyKey(request.data, request.header);
      // A game can prepare an Effect while live and run it later from a replay or cleanup.
      const blockedAtCreation = isWriteBlocked();
      return Effect.gen(function* () {
        if (isHttpWriteMethod(method) && (blockedAtCreation || isWriteBlocked())) {
          const err = blockDryRun({
            channel: "HttpApi",
            tag: request.url,
            recordTag: `${method} ${request.url}`,
            method,
            payload: request.data ?? null,
            ...(idempotencyKey !== undefined && { idempotencyKey }),
          });
          return yield* new PlatformError({ detail: err.message });
        }
        const start = nowMs();
        const exit = yield* Effect.exit(baseHttpSend(request));
        const durationMs = Math.max(0, nowMs() - start);
        if (Exit.isSuccess(exit)) {
          recordCall({
            channel: "HttpApi",
            tag: `${method} ${request.url}`,
            method,
            payload: request.data ?? null,
            response: { statusCode: exit.value.statusCode, data: exit.value.data },
            ok: exit.value.statusCode < 400,
            dryRun: false,
            durationMs,
            ...(idempotencyKey !== undefined && { idempotencyKey }),
          });
          return exit.value;
        }
        const errOpt = Exit.findErrorOption(exit);
        const errTag = Option.isSome(errOpt)
          ? String((errOpt.value as { _tag?: unknown })?._tag ?? "HttpError")
          : "Defect";
        const errMsg = Option.isSome(errOpt)
          ? String((errOpt.value as { message?: unknown })?.message ?? errOpt.value)
          : String(exit.cause);
        recordCall({
          channel: "HttpApi",
          tag: `${method} ${request.url}`,
          method,
          payload: request.data ?? null,
          ok: false,
          dryRun: false,
          durationMs,
          errorTag: errTag,
          errorMessage: errMsg,
          ...(idempotencyKey !== undefined && { idempotencyKey }),
        });
        return yield* Effect.failCause(exit.cause);
      });
    };

  const interceptRpcCall: LiveDevGuard["interceptRpcCall"] = (ctx) =>
    Effect.suspend(() => {
      const write = ctx.isWrite ?? isWriteRpc(ctx.tag, ctx.payload);
      if (!isWriteBlocked() || !write) {
        return Effect.void;
      }
      const idempotencyKey = ctx.idempotencyKey ?? extractIdempotencyKey(ctx.payload, ctx.headers);
      return Effect.fail(
        blockDryRun({
          channel: ctx.channel ?? "Unary",
          tag: ctx.tag,
          payload: ctx.payload ?? null,
          ...(idempotencyKey !== undefined && { idempotencyKey }),
        }),
      );
    });

  const guardOutboundPacket: LiveDevGuard["guardOutboundPacket"] = (packet) => {
    if (!isWriteBlocked() || packet.isWrite === false) return true;
    blockDryRun({
      channel: "RoomPacket",
      tag: packet.tag,
      payload: packet.payload ?? null,
    });
    return false;
  };

  const guardConnectSocket: LiveDevGuard["guardConnectSocket"] =
    (baseConnectSocket) => (url, connectOptions) =>
      baseConnectSocket(url, connectOptions).pipe(
        Effect.map((socket) => ({
          get protocol() {
            return socket.protocol;
          },
          get state() {
            return socket.state;
          },
          get bufferedAmount() {
            return socket.bufferedAmount;
          },
          send(data) {
            if (isWriteBlocked()) {
              throw blockDryRun({
                channel: "RoomPacket",
                tag: url,
                recordTag: `WS ${url}`,
                payload: typeof data === "string" ? data : `[binary:${data.byteLength}]`,
              });
            }
            socket.send(data);
          },
          close(code, reason) {
            socket.close(code, reason);
          },
          onEvent(listener) {
            return socket.onEvent(listener);
          },
        })),
      );

  return {
    getState: () => state,
    transition,
    writeRestriction,
    isWriteBlocked,
    attachSession: (owner) => {
      session = owner;
    },
    guardHttpSend,
    guardConnectSocket,
    interceptRpcCall,
    guardOutboundPacket,
    recordCall,
    records: () => callLog,
    clearRecords: () => {
      callLog.length = 0;
    },
  };
}
