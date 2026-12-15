import { Context, Effect, type Fiber, Layer, Schema } from "effect";
import { type RpcMessage } from "effect/rpc";

import {
  AdmissionRpc,
  AuthRpc,
  ResourceExhausted,
  ResourceExhaustedDimensionSchema,
  type ResourceExhaustedDimension,
} from "@takten/api-client/rpc";
import { CurrentPlayer, SessionAuthority, Unauthorized } from "../auth";

export {
  AdmissionRpc,
  AuthRpc,
  ResourceExhausted,
  ResourceExhaustedDimensionSchema,
  type ResourceExhaustedDimension,
};

export class RpcTopologyConfigurationError extends Schema.TaggedError<RpcTopologyConfigurationError>()(
  "RpcTopologyConfigurationError",
  {
    rpcTag: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[server/rpc] invalid middleware topology on RPC "${this.rpcTag}": ${this.detail}`;
  }
}

export interface ActiveRpcRequestInstance {
  readonly clientId: number;
  readonly requestId: RpcMessage.RequestId;
  readonly tag: string;
  readonly isStream: boolean;
  readonly fiber: Fiber.Fiber<any, any>;
  /**
   * Remains `false` until BOTH wire `Exit` transmission AND asynchronous `Scope` finalizers
   * for this request have completely finished (`onRequest`'s outer `Effect.onExit`).
   */
  settled: boolean;
  readonly onSettledCallbacks: Array<() => void>;
}

export class CurrentRpcRequestInstance extends Context.Service<
  CurrentRpcRequestInstance,
  ActiveRpcRequestInstance
>()("@takten/server/rpc/CurrentRpcRequestInstance") {}

/**
 * Carries the active `clientId` from `Protocol.run` (`writeRequest(clientId, message)`)
 * into `RpcServer`'s `onRequest` hook even when an RPC has zero middlewares attached.
 */
export const CurrentDispatchClientId = Context.Reference<number>(
  "@takten/server/rpc/CurrentDispatchClientId",
  {
    defaultValue: () => 0,
  },
);

export interface ClientAuthHookRegistry {
  readonly markClientAuthenticated: (clientId: number, playerId: string) => void;
}

export class CurrentClientAuthHooks extends Context.Service<
  CurrentClientAuthHooks,
  ClientAuthHookRegistry
>()("@takten/server/rpc/CurrentClientAuthHooks") {}

export interface BindableStreamWorkPermit {
  readonly bindPlayer: (playerId: string) => Effect.Effect<void, ResourceExhausted>;
}

export class CurrentStreamWorkPermit extends Context.Service<
  CurrentStreamWorkPermit,
  BindableStreamWorkPermit
>()("@takten/server/rpc/CurrentStreamWorkPermit") {}

function extractBearerToken(rawHeader: string | undefined): string | undefined {
  if (rawHeader === undefined || rawHeader.length === 0) {
    return undefined;
  }
  // Reject comma-joined duplicate Authorization headers as malformed
  if (rawHeader.includes(",")) {
    return "__malformed_duplicate_auth_header__";
  }
  const match = /^Bearer\s+(\S+)$/i.exec(rawHeader.trim());
  return match ? match[1] : "__malformed_scheme__";
}

export const AuthRpcLive: Layer.Layer<AuthRpc, never, SessionAuthority> = Layer.effect(
  AuthRpc,
  Effect.gen(function* () {
    const authority = yield* SessionAuthority;

    return (effect, { client, headers }) =>
      Effect.gen(function* () {
        const rawAuth = headers["authorization"];
        const extracted = extractBearerToken(rawAuth);
        if (extracted === undefined) {
          return yield* new Unauthorized({ reason: "missing" });
        }
        if (
          extracted === "__malformed_duplicate_auth_header__" ||
          extracted === "__malformed_scheme__"
        ) {
          return yield* new Unauthorized({ reason: "malformed" });
        }

        const principal = yield* authority
          .validateBearerToken(extracted)
          .pipe(Effect.catchTag("SqlError", (err) => Effect.die(err)));

        const authHooksOpt = yield* Effect.serviceOption(CurrentClientAuthHooks);
        if (authHooksOpt._tag === "Some") {
          authHooksOpt.value.markClientAuthenticated(client.id, principal.playerId);
        }

        const streamPermitOpt = yield* Effect.serviceOption(CurrentStreamWorkPermit);
        if (streamPermitOpt._tag === "Some") {
          // Enforce per-player L4 stream quota; AdmissionRpc is outermost and declares ResourceExhausted on the RPC union
          yield* streamPermitOpt.value.bindPlayer(principal.playerId) as unknown as Effect.Effect<
            void,
            Unauthorized
          >;
        }

        return yield* Effect.provideService(effect, CurrentPlayer, principal);
      });
  }),
);
