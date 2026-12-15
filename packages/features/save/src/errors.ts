import { Schema, SchemaIssue } from "effect";

import { formatPath } from "./json";

export const SaveErrorCodeSchema = Schema.Literals([
  /** The stored text is damaged or is not a save of this kind. */
  "CORRUPT",
  /** Written by a newer version of the game. It is never overwritten. */
  "NEWER",
  /** Older than the first version the kind still describes. */
  "TOO_OLD",
  /** The data does not fit the schema of its version. */
  "INVALID",
  /** A migration threw; see `cause`. */
  "MIGRATION",
  /** `openDoc` found a save that needs a repair the game has not agreed to. */
  "DAMAGED",
  /** Nothing is stored there. */
  "EMPTY",
  /** Someone else (another tab) wrote the slot since this store last read it. Nothing was written. */
  "CONFLICT",
  /** The host has no room left, even without any history. */
  "FULL",
  /** A single storage entry exceeded the host's per-key size limit (e.g. WeChat 1 MB per key). */
  "TOO_LARGE",
  /** The save is compressed, and the store was opened without that compression. */
  "CODEC",
  /** The store was closed. */
  "CLOSED",
  /** A world snapshot of a build with other components, resources or limits. */
  "WORLD_LAYOUT",
]);

export type SaveErrorCode = (typeof SaveErrorCodeSchema)["Type"];

export class SaveError extends Schema.TaggedError<SaveError>()("SaveError", {
  code: SaveErrorCodeSchema,
  /** `<profile>/<kind>/<slot>`, or what else the error is about. */
  where: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `[save:${this.code}] ${this.where}: ${this.detail}`;
  }
}

export function saveError(
  code: SaveErrorCode,
  where: string,
  detail: string,
  cause?: unknown,
): SaveError {
  return new SaveError({
    code,
    where,
    detail,
    ...(cause !== undefined && { cause }),
  });
}

const formatStandard = /* @__PURE__ */ SchemaIssue.makeFormatterStandardSchemaV1();

/** `player.hp: expected number; inventory[2].id: ...` */
export function describeIssues(issue: SchemaIssue.Issue): string {
  return formatStandard(issue)
    .issues.map(({ path, message }) => {
      const segments = (path ?? []).map((step) =>
        typeof step === "object" && step !== null && "key" in step ? step.key : step,
      ) as (string | number)[];
      return segments.length === 0 ? message : `${formatPath(segments)}: ${message}`;
    })
    .join("; ");
}
