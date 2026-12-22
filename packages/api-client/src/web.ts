import { createFetchHttpSend, DownloadError, PlatformError } from "@takten/platform/http";
import { Cause, type Effect, Exit, Predicate, Schema, SchemaIssue } from "effect";
import {
  type HttpApi,
  type HttpApiEndpoint,
  type HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api";

import type { AdminSession, SessionGroup } from "./admin";
import { type ApiClient, compileClient, type SupportedApi } from "./client";
import { ApiContractError, ApiDecodeError, ApiHttpError, ApiTimeoutError } from "./errors";

export interface WebCallOptions {
  readonly signal?: AbortSignal;
}

type PromiseCalls<T> = T extends (
  request: infer Input,
) => Effect.Effect<infer Output, unknown, never>
  ? (request: Input, options?: WebCallOptions) => Promise<Output>
  : { readonly [K in keyof T]: PromiseCalls<T[K]> };

export type AdminClient<Api extends HttpApi.Constraint> = {
  readonly session: AdminSession;
} & PromiseCalls<Omit<ApiClient<Api, never>, "session">>;

type PublicFields<E> =
  E extends HttpApiSchema.withHeaders<infer Body, unknown>
    ? PublicFields<Body>
    : E extends { readonly _tag: string }
      ? Pick<E, Extract<keyof E, "_tag" | "code" | "path" | "field">>
      : never;

type DeclaredError<Api> =
  Api extends HttpApi.HttpApi<infer _Id, infer Groups>
    ? PublicFields<HttpApiEndpoint.Errors<HttpApiGroup.Endpoints<Groups>>>
    : never;

export type WebError =
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Timeout" }
  | { readonly _tag: "NetworkError" }
  | { readonly _tag: "HttpError"; readonly status: number }
  | {
      readonly _tag: "DecodeError";
      readonly phase: ApiDecodeError["phase"];
      readonly path?: readonly (string | number)[];
    }
  | { readonly _tag: "InternalError" };

export type AdminError<Api extends HttpApi.Constraint> = DeclaredError<Api> | WebError;

export interface AdminSdk<Api extends HttpApi.Constraint> {
  readonly connectAdmin: (options?: WebCallOptions) => Promise<AdminClient<Api>>;
  readonly isAdminError: (value: unknown) => value is AdminError<Api>;
}

function publicFailure(cause: Cause.Cause<unknown>) {
  if (Cause.hasInterruptsOnly(cause)) return { _tag: "Cancelled" };
  const failure = Cause.findError(cause);
  if (failure._tag === "Failure") return { _tag: "InternalError" };
  const value = failure.success;
  const error =
    Predicate.isObject(value) &&
    value[HttpApiSchema.WithHeadersValueTypeId] === HttpApiSchema.WithHeadersValueTypeId
      ? value.body
      : value;
  if (error instanceof PlatformError) return { _tag: "InternalError" };
  if (error instanceof ApiTimeoutError) return { _tag: "Timeout" };
  if (error instanceof DownloadError) return { _tag: "NetworkError" };
  if (error instanceof ApiHttpError) return { _tag: "HttpError", status: error.status };
  if (error instanceof ApiDecodeError) {
    const path = Schema.isSchemaError(error.cause)
      ? SchemaIssue.makeFormatterStandardSchemaV1()(error.cause.issue).issues[0]?.path?.filter(
          (key) => typeof key === "string" || typeof key === "number",
        )
      : undefined;
    return { _tag: "DecodeError", phase: error.phase, ...(path && { path }) };
  }
  if (!Predicate.isObject(error) || typeof error._tag !== "string")
    return { _tag: "InternalError" };
  // Only declared public diagnostics cross the Promise boundary, never the Error instance.
  return {
    _tag: error._tag,
    ...(error.code !== undefined && { code: error.code }),
    ...(error.field !== undefined && { field: error.field }),
    ...(error.path !== undefined && { path: error.path }),
  };
}

type Caller = (request?: unknown) => Effect.Effect<unknown, unknown>;
type BoundCalls = Record<string, Caller | Record<string, Caller>> & {
  session: { get(): Effect.Effect<AdminSession, unknown> };
};

/** Bind the project contract once at its browser entry. Each connection owns its session binding. */
export function makeAdminClient<
  Api extends HttpApi.Constraint & { readonly groups: { readonly session: typeof SessionGroup } },
>(api: SupportedApi<Api>, run: typeof Effect.runPromiseExit): AdminSdk<Api> {
  const failures = new WeakSet<object>();
  function isAdminError(value: unknown): value is AdminError<Api> {
    return Predicate.isObject(value) && failures.has(value);
  }

  function reject(failure: object): never {
    Object.freeze(failure);
    failures.add(failure);
    throw failure;
  }

  async function execute<A>(effect: Effect.Effect<A, unknown>, options?: WebCallOptions) {
    // The runner starts the fiber before checking the signal. Never dispatch a pre-cancelled write.
    if (options?.signal?.aborted) return reject({ _tag: "Cancelled" });
    const exit = await run(effect, { signal: options?.signal });
    if (Exit.isSuccess(exit)) return exit.value;
    return reject(publicFailure(exit.cause));
  }

  async function connectAdmin(options?: WebCallOptions): Promise<AdminClient<Api>> {
    let context: string | undefined;
    const send = createFetchHttpSend("[admin]", undefined, {
      mode: "same-origin",
      redirect: "error",
      // WebKit can send Origin: null under no-referrer. Keep the origin without the player URL.
      referrerPolicy: "strict-origin",
    });
    const compiled = compileClient<Api, never, never>(api, {
      baseUrl: "",
      httpSend: (request) =>
        context === undefined
          ? send(request)
          : send({ ...request, header: { ...request.header, "x-admin-context": context } }),
    });
    if (compiled instanceof ApiContractError) return reject({ _tag: "InternalError" });
    const calls = compiled as ApiClient<Api, never> & BoundCalls;
    const session = await execute(calls.session.get(), options);
    context = session.context;
    Object.freeze(session.permissions);
    Object.freeze(session);
    const bind = (call: Caller) => (request?: unknown, callOptions?: WebCallOptions) =>
      execute(call(request), callOptions);
    const client: Record<string, unknown> = { session };
    for (const [name, group] of Object.entries(calls)) {
      if (name === "session") continue;
      client[name] =
        typeof group === "function"
          ? bind(group)
          : Object.fromEntries(Object.entries(group).map(([key, call]) => [key, bind(call)]));
    }
    return client as AdminClient<Api>;
  }

  return { connectAdmin, isAdminError };
}
