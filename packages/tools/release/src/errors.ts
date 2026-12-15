import { Schema } from "effect";

export class ReleaseError extends Schema.TaggedError<ReleaseError>()("ReleaseError", {
  reason: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `[release] ${this.reason}`;
  }
}

export class LicensesError extends Schema.TaggedError<LicensesError>()("LicensesError", {
  reason: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `[licenses] ${this.reason}`;
  }
}

export class HostCallError extends Schema.TaggedError<HostCallError>()("HostCallError", {
  target: Schema.Literals(["wechat", "douyin"]),
  action: Schema.Literals(["upload", "preview"]),
  reason: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `[release] ${this.target} ${this.action} failed: ${this.reason}`;
  }
}

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);
