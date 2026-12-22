import { Platform, type PlatformHttpSend } from "@takten/platform";
import { Effect } from "effect";
import type { HttpApi } from "effect/http-api";

import {
  type ApiClient as Client,
  type ApiClientOptions,
  compileClient,
  type SupportedApi,
} from "./client";
import { ApiContractError } from "./errors";

export {
  DEFAULT_API_TIMEOUT_MS,
  validateApiContract,
  type ApiCallOptions,
  type ApiClientOptions,
  type SupportedApi,
} from "./client";
export {
  ApiContractError,
  ApiDecodeError,
  ApiHttpError,
  ApiTimeoutError,
  type ApiClientError,
} from "./errors";
export {
  AdmissionRpc,
  type AuthFailureReason,
  AuthFailureReasonSchema,
  type AuthProviderKind,
  AuthProviderKindSchema,
  AuthRpc,
  type AuthenticatedPrincipal,
  CurrentPlayer,
  ResourceExhausted,
  type ResourceExhaustedDimension,
  ResourceExhaustedDimensionSchema,
  Unauthorized,
} from "./rpc/contract";
export { buildUrl, encodeQuery, encodeRfc3986, substitutePathParams } from "./url";

export type ApiClient<Api extends HttpApi.Constraint, R = Platform> = Client<Api, R>;

const platformSend: PlatformHttpSend<Platform> = (request) =>
  Effect.flatMap(Platform, (platform) => platform.httpSend(request));

function bindClient<Api extends HttpApi.Constraint, RAuth>(
  api: SupportedApi<Api>,
  options: ApiClientOptions<RAuth>,
) {
  return compileClient<Api, RAuth, Platform>(api, {
    ...options,
    httpSend: options.httpSend ?? platformSend,
  });
}

/**
 * Builds a typed `HttpApi` client backed by `@takten/platform`'s `Platform.httpSend`
 * (or an injected `options.httpSend`), returning an `Effect` that fails with `ApiContractError`
 * if any endpoint uses an unsupported method (`PATCH`), a `GET`/`DELETE` body, multipart, binary, or streaming.
 */
export function makeApiClient<
  Api extends HttpApi.Constraint,
  RAuth = never,
  HasSend extends boolean = false,
>(
  api: SupportedApi<Api>,
  options: ApiClientOptions<RAuth> &
    (HasSend extends true ? { readonly httpSend: PlatformHttpSend } : {}),
): Effect.Effect<
  ApiClient<Api, HasSend extends true ? RAuth : Platform | RAuth>,
  ApiContractError
> {
  return Effect.suspend(() => {
    const bound = bindClient<Api, RAuth>(api, options);
    return bound instanceof ApiContractError
      ? Effect.fail(bound)
      : Effect.succeed(bound as ApiClient<Api, HasSend extends true ? RAuth : Platform | RAuth>);
  });
}

/**
 * Synchronous convenience constructor for `createApiClient(api, options)`:
 * validates the contract eagerly at both compile time and runtime, throwing `ApiContractError`
 * if any endpoint violates the four-platform HTTP subset.
 */
export function createApiClient<Api extends HttpApi.Constraint, RAuth = never>(
  api: SupportedApi<Api>,
  options: ApiClientOptions<RAuth> & { readonly httpSend: PlatformHttpSend },
): ApiClient<Api, RAuth>;
export function createApiClient<Api extends HttpApi.Constraint, RAuth = never>(
  api: SupportedApi<Api>,
  options: ApiClientOptions<RAuth>,
): ApiClient<Api, Platform | RAuth>;
export function createApiClient<Api extends HttpApi.Constraint, RAuth = never>(
  api: SupportedApi<Api>,
  options: ApiClientOptions<RAuth>,
): ApiClient<Api, Platform | RAuth> {
  const bound = bindClient<Api, RAuth>(api, options);
  if (bound instanceof ApiContractError) throw bound;
  return bound;
}
