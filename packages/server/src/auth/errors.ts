import { Schema } from "effect";

import {
  AuthFailureReasonSchema,
  AuthProviderKindSchema,
  CurrentPlayer,
  Unauthorized,
  type AuthFailureReason,
  type AuthProviderKind,
  type AuthenticatedPrincipal,
} from "@takten/api-client/rpc";

export {
  AuthFailureReasonSchema,
  AuthProviderKindSchema,
  CurrentPlayer,
  Unauthorized,
  type AuthFailureReason,
  type AuthProviderKind,
  type AuthenticatedPrincipal,
};

export class AuthProviderError extends Schema.TaggedError<AuthProviderError>()(
  "AuthProviderError",
  {
    provider: AuthProviderKindSchema,
    reason: Schema.Literals(["MISCONFIGURED", "INVALID_CODE", "UPSTREAM_ERROR"]),
    detail: Schema.String,
  },
  { httpApiStatus: 502 },
) {
  override get message(): string {
    return `[server/auth/${this.provider}] ${this.reason}: ${this.detail}`;
  }
}

export class GuestLoginDisabledError extends Schema.TaggedError<GuestLoginDisabledError>()(
  "GuestLoginDisabledError",
  {
    detail: Schema.String,
  },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return `[server/auth/guest] ${this.detail}`;
  }
}

export class SecretConfigValidationError extends Schema.TaggedError<SecretConfigValidationError>()(
  "SecretConfigValidationError",
  {
    issues: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `[server/auth/config] invalid secret configuration: ${this.issues.join("; ")}`;
  }
}
