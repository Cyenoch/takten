import { Schema } from "effect";

export type StorageErrorReason = "quota" | "item-too-large" | "io";

/** A local package read, image decode or host storage call failed. */
export class PlatformError extends Schema.TaggedError<PlatformError>()("PlatformError", {
  detail: Schema.String,
  reason: Schema.optional(Schema.Literals(["quota", "item-too-large", "io"])),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A font file could not be loaded, parsed or registered with the host. */
export class FontError extends Schema.TaggedError<FontError>()("FontError", {
  path: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A WebAssembly module could not be loaded or instantiated on this host. */
export class WasmError extends Schema.TaggedError<WasmError>()("WasmError", {
  path: Schema.String,
  detail: Schema.String,
  location: Schema.optionalKey(Schema.Struct({ target: Schema.String, subpackage: Schema.String })),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    if (!this.location) return this.detail;
    return `[${this.location.target}] ${this.path} in subpackage "${this.location.subpackage}": ${this.detail}`;
  }
}
