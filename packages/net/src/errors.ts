import { Schema } from "effect";

/** Raised when starting or reconnecting a network session violates lifecycle or configuration preconditions. */
export class NetSessionError extends Schema.TaggedError<NetSessionError>()("NetSessionError", {
  operation: Schema.Literals(["host", "join", "reconnect"]),
  detail: Schema.String,
}) {
  override get message(): string {
    return `[net] ${this.operation}: ${this.detail}`;
  }
}

/** Raised when opening a relay transport fails (e.g. invalid WebSocket scheme or underlying connection setup error). */
export class RelayConnectionError extends Schema.TaggedError<RelayConnectionError>()(
  "RelayConnectionError",
  {
    url: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `[net] relay "${this.url}": ${this.detail}`;
  }
}
