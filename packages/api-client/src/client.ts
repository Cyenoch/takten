import {
  Platform,
  type PlatformHttpMethod,
  type PlatformHttpRequest,
  type PlatformHttpSend,
} from "@takten/platform";
import type { Brand } from "effect/Brand";
import { Duration, Effect, Option, Predicate, Schema, SchemaAST } from "effect";
import {
  HttpApi,
  type HttpApiEndpoint,
  type HttpApiGroup,
  type HttpApiMiddleware,
  HttpApiSchema,
} from "effect/http-api";
import type { Simplify } from "effect/Types";

import {
  type ApiClientError,
  ApiContractError,
  ApiDecodeError,
  ApiHttpError,
  ApiTimeoutError,
} from "./errors";
import { buildUrl } from "./url";

export const DEFAULT_API_TIMEOUT_MS = 15_000;

const ALLOWED_METHODS: ReadonlySet<string> = new Set<PlatformHttpMethod>([
  "GET",
  "POST",
  "PUT",
  "DELETE",
]);

const STREAM_SCHEMA_TYPE_ID = "~effect/http-api/HttpApiSchema/Stream";
const UPGRADE_SCHEMA_TYPE_ID = "~effect/http-api/HttpApiSchema/Upgrade";

/** Options for constructing a typed cross-platform `HttpApi` client. */
export interface ApiClientOptions<RAuth = never> {
  /** Base origin or path prefix, e.g. `"https://api.example.com"` or `""` for same-origin web. */
  readonly baseUrl: string;
  /** Default per-request timeout in milliseconds (default `15_000`). */
  readonly timeoutMs?: number;
  /** Static headers merged into every request (lower precedence than per-request headers). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional auth token hook; when returning a non-empty string, injects `Authorization: Bearer <token>`. */
  readonly getAuthToken?: () =>
    string | undefined | Effect.Effect<string | undefined, never, RAuth>;
  /**
   * Optional explicit HTTP sender override (e.g. direct in-memory test handler).
   * When omitted, every request resolves `Platform.httpSend` from the Effect `Platform` service.
   */
  readonly httpSend?: PlatformHttpSend;
}

/** Per-call options accepted alongside typed `params` / `query` / `headers` / `payload`. */
export interface ApiCallOptions {
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

type EndpointMethod<Endpoint> = Endpoint extends { readonly method: infer M } ? M : never;

type UnwrapWithHeaders<S> =
  S extends HttpApiSchema.WithHeaders<infer Inner, infer _H> ? UnwrapWithHeaders<Inner> : S;

/**
 * Checks whether any branch of a schema union is unsupported on the cross-platform mini-game wire
 * contract (streams, protocol upgrades, multipart, or raw `Uint8Array` wire encodings).
 * Note: JSON schemas whose `Encoded` type is `string` (such as base64-encoded binary inside JSON)
 * are allowed because their wire encoding is JSON text.
 */
type HasUnsupportedBranch<S> = [S] extends [never]
  ? false
  : S extends unknown
    ? UnwrapWithHeaders<S> extends
        | HttpApiSchema.StreamUint8Array
        | HttpApiSchema.StreamNdjson<any>
        | HttpApiSchema.StreamSse<any, any, any>
        | HttpApiSchema.Upgrade<any>
      ? true
      : UnwrapWithHeaders<S> extends Schema.Constraint
        ? UnwrapWithHeaders<S>["Type"] extends
            | Uint8Array
            | Brand<HttpApiSchema.MultipartTypeId>
            | Brand<HttpApiSchema.MultipartStreamTypeId>
          ? true
          : false
        : false
    : false;

type ContainsUnsupported<S> = true extends HasUnsupportedBranch<S> ? true : false;

type ValidateEndpoint<Endpoint extends HttpApiEndpoint.ConstraintRequest> =
  EndpointMethod<Endpoint> extends PlatformHttpMethod
    ? EndpointMethod<Endpoint> extends "GET" | "DELETE"
      ? [Endpoint["~Payload"]["Type"]] extends [never]
        ? ContainsUnsupported<Endpoint["~Success"]> extends true
          ? "Unsupported response schema (stream, upgrade, multipart, or raw binary)"
          : ContainsUnsupported<Endpoint["~Error"]> extends true
            ? "Unsupported error schema (stream, upgrade, multipart, or raw binary)"
            : never
        : "GET and DELETE endpoints cannot carry a request body on mini games"
      : ContainsUnsupported<Endpoint["~Payload"]> extends true
        ? "Unsupported payload schema (stream, multipart, or raw binary)"
        : ContainsUnsupported<Endpoint["~Success"]> extends true
          ? "Unsupported response schema (stream, upgrade, multipart, or raw binary)"
          : ContainsUnsupported<Endpoint["~Error"]> extends true
            ? "Unsupported error schema (stream, upgrade, multipart, or raw binary)"
            : never
    : "Only GET, POST, PUT, and DELETE are supported across all four platforms";

type GroupEndpoints<Group extends HttpApiGroup.Constraint> =
  Group["endpoints"] extends infer Es extends Readonly<
    Record<string, HttpApiEndpoint.ConstraintRequest>
  >
    ? Es[keyof Es]
    : never;

type ApiContractViolations<Api extends HttpApi.Constraint> =
  Api extends HttpApi.HttpApi<infer _Id, infer Groups>
    ? Groups extends HttpApiGroup.Constraint
      ? ValidateEndpoint<GroupEndpoints<Groups>>
      : never
    : never;

/** Compile-time contract guard rejecting APIs with unsupported methods, bodies, streams, multipart, or raw binary. */
export type SupportedApi<Api extends HttpApi.Constraint> = [ApiContractViolations<Api>] extends [
  never,
]
  ? Api
  : {
      readonly __unsupportedApiContract__: ApiContractViolations<Api>;
    };

type EndpointRequestArg<Endpoint extends HttpApiEndpoint.ConstraintRequest> = ([
  Endpoint["~Params"]["Type"],
] extends [never]
  ? {}
  : { readonly params: Endpoint["~Params"]["Type"] }) &
  ([Endpoint["~Query"]["Type"]] extends [never]
    ? {}
    : { readonly query: Endpoint["~Query"]["Type"] }) &
  ([Endpoint["~Headers"]["Type"]] extends [never]
    ? {}
    : { readonly headers: Endpoint["~Headers"]["Type"] }) &
  ([Endpoint["~Payload"]["Type"]] extends [never]
    ? {}
    : { readonly payload: Endpoint["~Payload"]["Type"] }) extends infer Req
  ? keyof Req extends never
    ? void | ApiCallOptions
    : Simplify<
        Req & {
          readonly timeoutMs?: number;
        }
      >
  : void | ApiCallOptions;

type EndpointSuccess<S> =
  S extends HttpApiSchema.WithHeaders<infer Inner, infer H>
    ? HttpApiSchema.withHeaders<EndpointSuccess<Inner>, H["Type"]>
    : S extends Schema.Constraint
      ? S["Type"]
      : never;

type EndpointCall<Endpoint extends HttpApiEndpoint.ConstraintRequest, R> = [
  ValidateEndpoint<Endpoint>,
] extends [never]
  ? (
      request: EndpointRequestArg<Endpoint>,
    ) => Effect.Effect<
      EndpointSuccess<Endpoint["~Success"]>,
      | Endpoint["~Error"]["Type"]
      | HttpApiMiddleware.Error<Endpoint["~Middleware"]>
      | ApiClientError,
      | R
      | Endpoint["~Params"]["EncodingServices"]
      | Endpoint["~Query"]["EncodingServices"]
      | Endpoint["~Payload"]["EncodingServices"]
      | Endpoint["~Headers"]["EncodingServices"]
      | (Endpoint["~Success"] extends Schema.Constraint
          ? Endpoint["~Success"]["DecodingServices"]
          : never)
      | Endpoint["~Error"]["DecodingServices"]
    >
  : (never: ValidateEndpoint<Endpoint>) => never;

type GroupClient<
  Group extends HttpApiGroup.Constraint,
  R,
> = Group["endpoints"] extends infer Es extends Readonly<
  Record<string, HttpApiEndpoint.ConstraintRequest>
>
  ? {
      readonly [Name in keyof Es]: EndpointCall<Es[Name], R>;
    }
  : {};

type TopLevelClient<Groups extends HttpApiGroup.Constraint, R> = {
  readonly [
    Endpoint in Extract<
      HttpApiGroup.Endpoints<Extract<Groups, { readonly topLevel: true }>>,
      HttpApiEndpoint.ConstraintRequest
    > as Endpoint["identifier"]
  ]: EndpointCall<Endpoint, R>;
};

export type ApiClient<Api extends HttpApi.Constraint, R = Platform> =
  Api extends HttpApi.HttpApi<infer _Id, infer Groups>
    ? Simplify<
        {
          readonly [
            Group in Extract<Groups, { readonly topLevel: false }> as HttpApiGroup.Identifier<Group>
          ]: GroupClient<Group, R>;
        } & TopLevelClient<Groups, R>
      >
    : never;

interface CompiledPayloadCodec {
  readonly encoding: "Json" | "Text";
  readonly contentType: string;
  readonly schema: Schema.Top;
}

interface CompiledResponseCodec {
  readonly kind: "empty" | "json" | "text";
  readonly mediaType: string | undefined;
  readonly bodySchema: Schema.Top;
  readonly headersSchema: Schema.Top | undefined;
}

interface CompiledEndpoint {
  readonly group: string;
  readonly name: string;
  readonly method: PlatformHttpMethod;
  readonly path: string;
  readonly paramsSchema: Schema.Top | undefined;
  readonly declaredParamNames: ReadonlySet<string> | undefined;
  readonly querySchema: Schema.Top | undefined;
  readonly headersSchema: Schema.Top | undefined;
  readonly payloads: readonly CompiledPayloadCodec[];
  readonly successes: ReadonlyMap<number, readonly CompiledResponseCodec[]>;
  readonly errors: ReadonlyMap<number, readonly CompiledResponseCodec[]>;
}

function normalizeHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const key of Object.keys(headers)) {
    const value = headers[key];
    if (value !== undefined) out[key.toLowerCase()] = value;
  }
  return out;
}

function normalizeMediaType(contentType: string | undefined): string | undefined {
  if (!contentType) return undefined;
  const semi = contentType.indexOf(";");
  const base = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  return base.length > 0 ? base : undefined;
}

const SUPPORTED_JSON_MEDIA_RE = /^application\/(?:json|[a-z0-9.+-]+\+json)$/;

function isSupportedMediaType(encoding: "Json" | "Text", contentType: string): boolean {
  const media = normalizeMediaType(contentType);
  if (!media || media.startsWith("multipart/")) return false;
  if (encoding === "Json") {
    return SUPPORTED_JSON_MEDIA_RE.test(media);
  }
  return media === "text/plain";
}

function isStreamSchema(u: unknown): boolean {
  return Predicate.hasProperty(u, STREAM_SCHEMA_TYPE_ID);
}

function isUpgradeSchema(u: unknown): boolean {
  return Predicate.hasProperty(u, UPGRADE_SCHEMA_TYPE_ID);
}

function extractParamNames(schema: Schema.Top | undefined): ReadonlySet<string> | undefined {
  if (!schema) return undefined;
  const ast = SchemaAST.toEncoded(schema.ast);
  if (ast._tag === "Objects" && ast.indexSignatures.length === 0) {
    return new Set(ast.propertySignatures.map((ps) => String(ps.name)));
  }
  return undefined;
}

function compileResponseSchema(
  group: string,
  endpoint: string,
  role: "success" | "error",
  rawSchema: Schema.Top,
): CompiledResponseCodec | ApiContractError {
  const withHeaders = HttpApiSchema.isWithHeaders(rawSchema);
  const bodySchema = withHeaders ? rawSchema.schema : rawSchema;
  const headersSchema = withHeaders ? rawSchema.headers : undefined;

  if (isStreamSchema(bodySchema)) {
    return new ApiContractError({
      group,
      endpoint,
      reason: `streaming ${role} schemas are not supported by @takten/api-client`,
    });
  }
  if (isUpgradeSchema(bodySchema)) {
    return new ApiContractError({
      group,
      endpoint,
      reason: `protocol upgrade ${role} schemas are not supported by @takten/api-client`,
    });
  }
  if (HttpApiSchema.isNoContent(bodySchema.ast)) {
    return { kind: "empty", mediaType: undefined, bodySchema, headersSchema };
  }
  const encoding = HttpApiSchema.getResponseEncodingSchema(bodySchema);
  if (encoding._tag === "Json") {
    if (!isSupportedMediaType("Json", encoding.contentType)) {
      return new ApiContractError({
        group,
        endpoint,
        reason: `unsupported ${role} media type "${encoding.contentType}" for Json encoding`,
      });
    }
    return {
      kind: "json",
      mediaType: normalizeMediaType(encoding.contentType),
      bodySchema,
      headersSchema,
    };
  }
  if (encoding._tag === "Text") {
    if (!isSupportedMediaType("Text", encoding.contentType)) {
      return new ApiContractError({
        group,
        endpoint,
        reason: `unsupported ${role} media type "${encoding.contentType}" (only application/json and text/plain are supported)`,
      });
    }
    return {
      kind: "text",
      mediaType: normalizeMediaType(encoding.contentType),
      bodySchema,
      headersSchema,
    };
  }
  return new ApiContractError({
    group,
    endpoint,
    reason: `unsupported ${role} encoding "${encoding._tag}" (only Json, Text, and 204 No Content are supported)`,
  });
}

function compileEndpoint(
  groupName: string,
  endpoint: HttpApiEndpoint.Top,
  reflectedSuccesses: ReadonlyMap<number, readonly [Schema.Top, ...Schema.Top[]]>,
  reflectedErrors: ReadonlyMap<number, readonly [Schema.Top, ...Schema.Top[]]>,
): CompiledEndpoint | ApiContractError {
  const name = endpoint.identifier;
  if (!ALLOWED_METHODS.has(endpoint.method)) {
    return new ApiContractError({
      group: groupName,
      endpoint: name,
      reason: `HTTP method "${endpoint.method}" is not supported (only GET, POST, PUT, DELETE are allowed)`,
    });
  }
  const method = endpoint.method as PlatformHttpMethod;

  const payloads: CompiledPayloadCodec[] = [];
  if (endpoint.payload.size > 0) {
    if (method === "GET" || method === "DELETE") {
      return new ApiContractError({
        group: groupName,
        endpoint: name,
        reason: `${method} endpoints cannot declare a request body (mini-game constraint)`,
      });
    }
    for (const [contentType, entry] of endpoint.payload.entries()) {
      for (const schema of entry.schemas) {
        if (isStreamSchema(schema) || isUpgradeSchema(schema)) {
          return new ApiContractError({
            group: groupName,
            endpoint: name,
            reason: `streaming or upgrade payload schemas are not supported`,
          });
        }
      }
      if (entry.encoding._tag !== "Json" && entry.encoding._tag !== "Text") {
        return new ApiContractError({
          group: groupName,
          endpoint: name,
          reason: `unsupported payload encoding "${entry.encoding._tag}" (only Json and Text are supported)`,
        });
      }
      if (!isSupportedMediaType(entry.encoding._tag, contentType)) {
        return new ApiContractError({
          group: groupName,
          endpoint: name,
          reason: `unsupported payload media type "${contentType}" (only application/json and text/plain are supported)`,
        });
      }
      for (const schema of entry.schemas) {
        payloads.push({
          encoding: entry.encoding._tag,
          contentType,
          schema,
        });
      }
    }
  }

  for (const rawSchema of endpoint.success) {
    const body = HttpApiSchema.isWithHeaders(rawSchema) ? rawSchema.schema : rawSchema;
    if (isStreamSchema(body)) {
      return new ApiContractError({
        group: groupName,
        endpoint: name,
        reason: `streaming success schemas are not supported by @takten/api-client`,
      });
    }
    if (isUpgradeSchema(body)) {
      return new ApiContractError({
        group: groupName,
        endpoint: name,
        reason: `protocol upgrade success schemas are not supported by @takten/api-client`,
      });
    }
  }

  for (const rawSchema of endpoint.error) {
    const body = HttpApiSchema.isWithHeaders(rawSchema) ? rawSchema.schema : rawSchema;
    if (isStreamSchema(body) || isUpgradeSchema(body)) {
      return new ApiContractError({
        group: groupName,
        endpoint: name,
        reason: `streaming or upgrade error schemas are not supported by @takten/api-client`,
      });
    }
  }

  const successes = new Map<number, CompiledResponseCodec[]>();
  for (const [status, schemas] of reflectedSuccesses.entries()) {
    for (const rawSchema of schemas) {
      const compiled = compileResponseSchema(groupName, name, "success", rawSchema);
      if (compiled instanceof ApiContractError) return compiled;
      const list = successes.get(status);
      if (list) list.push(compiled);
      else successes.set(status, [compiled]);
    }
  }

  const errors = new Map<number, CompiledResponseCodec[]>();
  for (const [status, schemas] of reflectedErrors.entries()) {
    for (const rawSchema of schemas) {
      const compiled = compileResponseSchema(groupName, name, "error", rawSchema);
      if (compiled instanceof ApiContractError) return compiled;
      const list = errors.get(status);
      if (list) list.push(compiled);
      else errors.set(status, [compiled]);
    }
  }

  return {
    group: groupName,
    name,
    method,
    path: endpoint.path,
    paramsSchema: endpoint.params,
    declaredParamNames: extractParamNames(endpoint.params),
    querySchema: endpoint.query,
    headersSchema: endpoint.headers,
    payloads,
    successes,
    errors,
  };
}

function collectCompiledEndpoints(api: HttpApi.Constraint):
  | {
      readonly ok: true;
      readonly entries: readonly {
        readonly group: HttpApiGroup.Top;
        readonly compiled: CompiledEndpoint;
      }[];
    }
  | { readonly ok: false; readonly error: ApiContractError } {
  const entries: { readonly group: HttpApiGroup.Top; readonly compiled: CompiledEndpoint }[] = [];
  let contractError: ApiContractError | undefined;

  HttpApi.reflect(api as HttpApi.Top, {
    onGroup() {},
    onEndpoint({ group, endpoint, successes, errors }) {
      if (contractError) return;
      const compiled = compileEndpoint(group.identifier, endpoint, successes, errors);
      if (compiled instanceof ApiContractError) {
        contractError = compiled;
        return;
      }
      entries.push({ group, compiled });
    },
  });

  if (contractError) return { ok: false, error: contractError };
  return { ok: true, entries };
}

function filterCodecsByContentType(
  codecs: readonly CompiledResponseCodec[],
  responseHeaders: Readonly<Record<string, string>>,
): readonly CompiledResponseCodec[] {
  const responseMedia = normalizeMediaType(responseHeaders["content-type"]);
  if (!responseMedia) return codecs;

  const exactMatches = codecs.filter((c) => c.mediaType === responseMedia);
  if (exactMatches.length > 0) return exactMatches;

  if (SUPPORTED_JSON_MEDIA_RE.test(responseMedia)) {
    const jsonCodecs = codecs.filter((c) => c.kind === "json");
    if (jsonCodecs.length > 0) return jsonCodecs;
  } else if (responseMedia === "text/plain") {
    const textCodecs = codecs.filter((c) => c.kind === "text");
    if (textCodecs.length > 0) return textCodecs;
  }

  // If the endpoint only declares non-empty codecs and none match the response media type,
  // still allow empty codecs if present; otherwise reject mismatched media type cleanly.
  const emptyCodecs = codecs.filter((c) => c.kind === "empty");
  return emptyCodecs.length > 0 ? emptyCodecs : [];
}

function decodeSchemaResponse(
  codecs: readonly CompiledResponseCodec[],
  rawText: string,
  responseHeaders: Readonly<Record<string, string>>,
  phase: "response" | "error",
  status: number,
): Effect.Effect<unknown, ApiDecodeError, any> {
  return Effect.gen(function* () {
    const candidateCodecs = filterCodecsByContentType(codecs, responseHeaders);
    if (candidateCodecs.length === 0) {
      return yield* new ApiDecodeError({
        phase,
        status,
        detail: `unexpected response content-type "${responseHeaders["content-type"] ?? ""}"`,
      });
    }

    let parsedJson: unknown;
    let jsonParsed = false;
    let jsonError: unknown;

    const getParsedJson = () => {
      if (!jsonParsed) {
        jsonParsed = true;
        if (rawText === "") {
          parsedJson = undefined;
        } else {
          try {
            parsedJson = JSON.parse(rawText);
          } catch (error) {
            jsonError = error;
          }
        }
      }
      return { value: parsedJson, error: jsonError };
    };

    const orderedCodecs = orderCodecsByTag(candidateCodecs, rawText, getParsedJson);
    let lastError: unknown;

    for (const codec of orderedCodecs) {
      if (codec.kind === "empty") {
        // `HttpApiEndpoint` wraps `Schema.Void` with `toCodecJson` (encoded as `null`), whereas
        // `disableCodecs` keeps `undefined`. Decode the matching empty token so both `NoContent`
        // (`-> undefined`) and `HttpApiSchema.asNoContent({ decode })` (`-> literal`) work faithfully.
        const emptyInput = SchemaAST.isNull(SchemaAST.toEncoded(codec.bodySchema.ast))
          ? null
          : undefined;
        const decodedEmpty = yield* Effect.result(
          Schema.decodeUnknownEffect(codec.bodySchema)(emptyInput),
        );
        if (decodedEmpty._tag === "Failure") {
          lastError = decodedEmpty.failure;
          continue;
        }
        if (codec.headersSchema) {
          const decodedHeaders = yield* Effect.result(
            Schema.decodeUnknownEffect(codec.headersSchema)(responseHeaders),
          );
          if (decodedHeaders._tag === "Failure") {
            lastError = decodedHeaders.failure;
            continue;
          }
          return HttpApiSchema.withHeaders({
            body: decodedEmpty.success,
            headers: decodedHeaders.success,
          });
        }
        return decodedEmpty.success;
      }

      let rawInput: unknown;
      if (codec.kind === "text") {
        rawInput = rawText;
      } else {
        const json = getParsedJson();
        if (json.error !== undefined) {
          lastError = json.error;
          continue;
        }
        rawInput = json.value;
      }

      const decoded = yield* Effect.result(Schema.decodeUnknownEffect(codec.bodySchema)(rawInput));
      if (decoded._tag === "Failure") {
        lastError = decoded.failure;
        continue;
      }
      if (codec.headersSchema) {
        const decodedHeaders = yield* Effect.result(
          Schema.decodeUnknownEffect(codec.headersSchema)(responseHeaders),
        );
        if (decodedHeaders._tag === "Failure") {
          lastError = decodedHeaders.failure;
          continue;
        }
        return HttpApiSchema.withHeaders({
          body: decoded.success,
          headers: decodedHeaders.success,
        });
      }
      return decoded.success;
    }

    return yield* new ApiDecodeError({
      phase,
      status,
      detail: lastError instanceof Error ? lastError.message : String(lastError),
      cause: lastError,
    });
  });
}

function orderCodecsByTag(
  codecs: readonly CompiledResponseCodec[],
  rawText: string,
  getParsedJson: () => { readonly value: unknown; readonly error: unknown },
): readonly CompiledResponseCodec[] {
  if (codecs.length <= 1) return codecs;
  const hasJson = codecs.some((c) => c.kind === "json");
  if (!hasJson || rawText.trim() === "") return codecs;
  const { value, error } = getParsedJson();
  if (error !== undefined || typeof value !== "object" || value === null || !("_tag" in value)) {
    return codecs;
  }
  const tag = (value as { readonly _tag?: unknown })._tag;
  if (typeof tag !== "string") return codecs;

  const preferred: CompiledResponseCodec[] = [];
  const rest: CompiledResponseCodec[] = [];
  for (const codec of codecs) {
    if (codec.kind === "json" && schemaHasLiteralTag(codec.bodySchema, tag)) {
      preferred.push(codec);
    } else {
      rest.push(codec);
    }
  }
  return preferred.length > 0 ? [...preferred, ...rest] : codecs;
}

function schemaHasLiteralTag(schema: Schema.Top, tag: string): boolean {
  const ast = schema.ast as {
    readonly _tag?: string;
    readonly from?: unknown;
    readonly propertySignatures?: readonly {
      readonly name: PropertyKey;
      readonly type?: { readonly _tag?: string; readonly literal?: unknown };
    }[];
  };
  const target = (ast.from ?? ast) as typeof ast;
  if (!target.propertySignatures) return false;
  for (const prop of target.propertySignatures) {
    if (prop.name === "_tag" && prop.type?._tag === "Literal" && prop.type.literal === tag) {
      return true;
    }
  }
  return false;
}

function encodePayload(
  payloads: readonly CompiledPayloadCodec[],
  value: unknown,
): Effect.Effect<{ readonly data: string; readonly contentType: string }, ApiDecodeError, any> {
  return Effect.gen(function* () {
    const ordered =
      typeof value === "string"
        ? [
            ...payloads.filter((p) => p.encoding === "Text"),
            ...payloads.filter((p) => p.encoding === "Json"),
          ]
        : [
            ...payloads.filter((p) => p.encoding === "Json"),
            ...payloads.filter((p) => p.encoding === "Text"),
          ];

    let lastError: unknown;
    for (const codec of ordered) {
      const encoded = yield* Effect.result(Schema.encodeUnknownEffect(codec.schema)(value));
      if (encoded._tag === "Failure") {
        lastError = encoded.failure;
        continue;
      }
      if (codec.encoding === "Text") {
        return {
          data: typeof encoded.success === "string" ? encoded.success : String(encoded.success),
          contentType: codec.contentType,
        };
      }
      return {
        data: JSON.stringify(encoded.success),
        contentType: codec.contentType,
      };
    }

    return yield* new ApiDecodeError({
      phase: "payload",
      detail: lastError instanceof Error ? lastError.message : String(lastError),
      cause: lastError,
    });
  });
}

function makeEndpointCaller<RAuth>(compiled: CompiledEndpoint, options: ApiClientOptions<RAuth>) {
  const defaultTimeout = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  const baseHeaders = normalizeHeaders(options.headers);

  return (req?: {
    readonly params?: unknown;
    readonly query?: unknown;
    readonly headers?: unknown;
    readonly payload?: unknown;
    readonly timeoutMs?: number;
  }): Effect.Effect<unknown, unknown, any> =>
    Effect.gen(function* () {
      const encodedParams = compiled.paramsSchema
        ? ((yield* Schema.encodeUnknownEffect(compiled.paramsSchema)(req?.params).pipe(
            Effect.mapError(
              (cause) =>
                new ApiDecodeError({
                  phase: "params",
                  detail: cause.message,
                  cause,
                }),
            ),
          )) as Readonly<Record<string, unknown>>)
        : undefined;

      const encodedQuery = compiled.querySchema
        ? ((yield* Schema.encodeUnknownEffect(compiled.querySchema)(req?.query).pipe(
            Effect.mapError(
              (cause) =>
                new ApiDecodeError({
                  phase: "query",
                  detail: cause.message,
                  cause,
                }),
            ),
          )) as Readonly<Record<string, unknown>>)
        : undefined;

      const requestHeaders: Record<string, string> = {};
      for (const key of Object.keys(baseHeaders)) {
        if (key !== "content-type") requestHeaders[key] = baseHeaders[key]!;
      }

      if (options.getAuthToken) {
        const rawToken = options.getAuthToken();
        const token = Effect.isEffect(rawToken) ? yield* rawToken : rawToken;
        if (token) requestHeaders["authorization"] = `Bearer ${token}`;
      }

      if (compiled.headersSchema && req?.headers !== undefined) {
        const encodedHeaders = (yield* Schema.encodeUnknownEffect(compiled.headersSchema)(
          req.headers,
        ).pipe(
          Effect.mapError(
            (cause) =>
              new ApiDecodeError({
                phase: "headers",
                detail: cause.message,
                cause,
              }),
          ),
        )) as Readonly<Record<string, unknown>>;
        for (const key of Object.keys(encodedHeaders)) {
          const val = encodedHeaders[key];
          const lower = key.toLowerCase();
          if (val !== undefined && lower !== "content-type") requestHeaders[lower] = String(val);
        }
      } else if (!compiled.headersSchema && req?.headers && typeof req.headers === "object") {
        const extra = req.headers as Readonly<Record<string, string>>;
        for (const key of Object.keys(extra)) {
          const val = extra[key];
          const lower = key.toLowerCase();
          if (val !== undefined && lower !== "content-type") requestHeaders[lower] = val;
        }
      }

      let bodyData: string | undefined;
      if (compiled.payloads.length > 0 && req?.payload !== undefined) {
        const encodedPayload = yield* encodePayload(compiled.payloads, req.payload);
        bodyData = encodedPayload.data;
        // Always enforce the schema-controlled Content-Type; callers cannot override it via custom headers.
        requestHeaders["content-type"] = encodedPayload.contentType;
      }

      const url = yield* Effect.try({
        try: () =>
          buildUrl(
            options.baseUrl,
            compiled.path,
            encodedParams,
            encodedQuery,
            compiled.declaredParamNames,
          ),
        catch: (cause) =>
          new ApiDecodeError({
            phase: "params",
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      });

      const send: PlatformHttpSend = options.httpSend
        ? options.httpSend
        : (yield* Platform).httpSend;

      const timeoutMs = req?.timeoutMs ?? defaultTimeout;
      const httpRequest: PlatformHttpRequest =
        compiled.method === "POST" || compiled.method === "PUT"
          ? {
              url,
              method: compiled.method,
              header: requestHeaders,
              ...(bodyData !== undefined && { data: bodyData }),
              responseType: "text",
            }
          : {
              url,
              method: compiled.method,
              header: requestHeaders,
              responseType: "text",
            };

      const maybeResponse = yield* send(httpRequest).pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
      );
      if (Option.isNone(maybeResponse)) {
        return yield* new ApiTimeoutError({
          method: compiled.method,
          url,
          timeoutMs,
        });
      }

      const response = maybeResponse.value;
      const responseHeaders = normalizeHeaders(response.header);
      const rawText = typeof response.data === "string" ? response.data : "";

      if (response.statusCode >= 200 && response.statusCode < 300) {
        const codecs = compiled.successes.get(response.statusCode);
        if (!codecs || codecs.length === 0) {
          return yield* new ApiDecodeError({
            phase: "response",
            status: response.statusCode,
            detail: `unexpected HTTP ${response.statusCode} response (declared success statuses: ${Array.from(compiled.successes.keys()).join(", ")})`,
          });
        }
        return yield* decodeSchemaResponse(
          codecs,
          rawText,
          responseHeaders,
          "response",
          response.statusCode,
        );
      }

      const errorCodecs = compiled.errors.get(response.statusCode);
      if (errorCodecs && errorCodecs.length > 0) {
        const decodedError = yield* Effect.result(
          decodeSchemaResponse(errorCodecs, rawText, responseHeaders, "error", response.statusCode),
        );
        if (decodedError._tag === "Success") {
          return yield* Effect.fail(decodedError.success);
        }
      }

      return yield* new ApiHttpError({
        status: response.statusCode,
        body: rawText,
        headers: responseHeaders,
        method: compiled.method,
        url,
      });
    });
}

/** Validates that an `HttpApi` complies with the four-platform HTTP subset. */
export function validateApiContract(
  api: HttpApi.Constraint,
): Effect.Effect<void, ApiContractError> {
  return Effect.suspend(() => {
    const compiled = collectCompiledEndpoints(api);
    return compiled.ok ? Effect.void : Effect.fail(compiled.error);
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
    const collected = collectCompiledEndpoints(api as HttpApi.Constraint);
    if (!collected.ok) return Effect.fail(collected.error);

    const root: Record<string, unknown> = {};
    for (const { group, compiled } of collected.entries) {
      const caller = makeEndpointCaller(compiled, options);
      if (group.topLevel) {
        root[compiled.name] = caller;
      } else {
        let target = root[group.identifier] as Record<string, unknown> | undefined;
        if (!target) {
          target = {};
          root[group.identifier] = target;
        }
        target[compiled.name] = caller;
      }
    }
    return Effect.succeed(root as ApiClient<Api, HasSend extends true ? RAuth : Platform | RAuth>);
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
  const collected = collectCompiledEndpoints(api as HttpApi.Constraint);
  if (!collected.ok) throw collected.error;

  const root: Record<string, unknown> = {};
  for (const { group, compiled } of collected.entries) {
    const caller = makeEndpointCaller(compiled, options);
    if (group.topLevel) {
      root[compiled.name] = caller;
    } else {
      let target = root[group.identifier] as Record<string, unknown> | undefined;
      if (!target) {
        target = {};
        root[group.identifier] = target;
      }
      target[compiled.name] = caller;
    }
  }
  return root as ApiClient<Api, Platform | RAuth>;
}
