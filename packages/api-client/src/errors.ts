import type { DownloadError, PlatformError } from "@takten/platform/http";
import { Schema } from "effect";

/** Raised when an `HttpApi` declares a method or content type outside the cross-platform mini-game subset. */
export class ApiContractError extends Schema.TaggedError<ApiContractError>()("ApiContractError", {
  group: Schema.String,
  endpoint: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `[api-client] unsupported endpoint ${this.group}.${this.endpoint}: ${this.reason}`;
  }
}

/** Raised for non-2xx HTTP responses that do not match any declared endpoint error schema. */
export class ApiHttpError extends Schema.TaggedError<ApiHttpError>()("ApiHttpError", {
  status: Schema.Number,
  body: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  method: Schema.String,
  url: Schema.String,
}) {
  override get message(): string {
    return `[api-client] ${this.method} ${this.url} failed with HTTP ${this.status}`;
  }
}

/** Raised when request encoding or response decoding fails against the endpoint's Effect Schema. */
export class ApiDecodeError extends Schema.TaggedError<ApiDecodeError>()("ApiDecodeError", {
  phase: Schema.Literals(["params", "query", "headers", "payload", "response", "error"]),
  detail: Schema.String,
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.optionalKey(Schema.Unknown),
}) {
  override get message(): string {
    const suffix = this.status !== undefined ? ` (HTTP ${this.status})` : "";
    return `[api-client] ${this.phase} schema error${suffix}: ${this.detail}`;
  }
}

/** Raised when an HTTP request exceeds its configured timeout. */
export class ApiTimeoutError extends Schema.TaggedError<ApiTimeoutError>()("ApiTimeoutError", {
  method: Schema.String,
  url: Schema.String,
  timeoutMs: Schema.Number,
}) {
  override get message(): string {
    return `[api-client] ${this.method} ${this.url} timed out after ${this.timeoutMs} ms`;
  }
}

export type ApiClientError =
  ApiHttpError | ApiDecodeError | ApiTimeoutError | DownloadError | PlatformError;
