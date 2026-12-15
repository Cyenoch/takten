import type { Platform } from "@takten/platform";
import { Context, Effect, Layer } from "effect";
import { type Rpc, RpcClient, type RpcClientError, type RpcGroup } from "effect/rpc";

import {
  type ManagedRpcClientOptions,
  type PlatformRpcSocketProtocolOptions,
  createManagedRpcClient,
  layerPlatformRpcSocketProtocol,
} from "./client";
import { type PlatformRpcHttpOptions, layerPlatformRpcHttpProtocol } from "./httpProtocol";

export type GameRpcClientTag<
  Identifier extends string,
  Rpcs extends Rpc.Any,
> = Context.ServiceClass.Shape<
  Identifier,
  RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>
>;

export interface GameRpcClientService<
  Identifier extends string,
  Rpcs extends Rpc.Any,
> extends Context.ServiceClass<
  GameRpcClientTag<Identifier, Rpcs>,
  Identifier,
  RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>
> {
  readonly group: RpcGroup.RpcGroup<Rpcs>;
  readonly layer: Layer.Layer<
    GameRpcClientTag<Identifier, Rpcs>,
    never,
    RpcClient.Protocol | Rpc.MiddlewareClient<Rpcs>
  >;
  readonly layerSocket: (
    options: PlatformRpcSocketProtocolOptions,
  ) => Layer.Layer<
    GameRpcClientTag<Identifier, Rpcs>,
    never,
    Platform | Rpc.MiddlewareClient<Rpcs>
  >;
  readonly layerHttp: (
    options: PlatformRpcHttpOptions,
  ) => Layer.Layer<
    GameRpcClientTag<Identifier, Rpcs>,
    never,
    Platform | Rpc.MiddlewareClient<Rpcs>
  >;
  readonly layerManaged: <ERefresh = never>(
    options: ManagedRpcClientOptions<ERefresh>,
  ) => Layer.Layer<
    GameRpcClientTag<Identifier, Rpcs>,
    never,
    Platform | Rpc.MiddlewareClient<Rpcs>
  >;
}

/**
 * Defines a typed Effect `Context.Service` + `Layer` builders for a game `RpcGroup`,
 * decoupling game business logic from production WS/HTTP transports.
 * Editor virtual modes live in `@takten/api-client/rpc/virtual` (`EditorVirtualRpcLayer`).
 */
export function defineGameRpcClient<const Identifier extends string, Rpcs extends Rpc.Any>(
  id: Identifier,
  group: RpcGroup.RpcGroup<Rpcs>,
): GameRpcClientService<Identifier, Rpcs>;
export function defineGameRpcClient<Rpcs extends Rpc.Any>(
  group: RpcGroup.RpcGroup<Rpcs>,
): GameRpcClientService<"@takten/api-client/GameRpcClient", Rpcs>;
export function defineGameRpcClient(
  idOrGroup: string | RpcGroup.RpcGroup<any>,
  maybeGroup?: RpcGroup.RpcGroup<any>,
): GameRpcClientService<any, any> {
  const id = typeof idOrGroup === "string" ? idOrGroup : "@takten/api-client/GameRpcClient";
  const group = typeof idOrGroup === "string" ? maybeGroup! : idOrGroup;

  const baseService = Context.Service<
    GameRpcClientTag<typeof id, any>,
    RpcClient.RpcClient<any, RpcClientError.RpcClientError>
  >()(id);

  const service = baseService as unknown as GameRpcClientService<typeof id, any>;
  const layer: Layer.Layer<
    GameRpcClientTag<typeof id, any>,
    never,
    RpcClient.Protocol | Rpc.MiddlewareClient<any>
  > = Layer.effect(service, RpcClient.make(group));

  return Object.assign(service, {
    group,
    layer,
    layerSocket: (options: PlatformRpcSocketProtocolOptions) =>
      layer.pipe(Layer.provide(layerPlatformRpcSocketProtocol(options))),
    layerHttp: (options: PlatformRpcHttpOptions) =>
      layer.pipe(Layer.provide(layerPlatformRpcHttpProtocol(options))),
    layerManaged: <ERefresh = never>(options: ManagedRpcClientOptions<ERefresh>) =>
      Layer.effect(
        service,
        Effect.map(createManagedRpcClient(group, options), (handle) => handle.client),
      ),
  });
}
