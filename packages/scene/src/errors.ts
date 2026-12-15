import { Schema } from "effect";

export const DocumentIssueSchema = Schema.Struct({
  file: Schema.String,
  /** JSON Pointer (RFC 6901) into the file, e.g. `/entities/door-1/overrides/body/Transform2D/x`. */
  path: Schema.String,
  message: Schema.String,
});

export type DocumentIssue = (typeof DocumentIssueSchema)["Type"];

export function jsonPointer(segments: readonly string[]): string {
  return segments.map((s) => `/${s.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

export function formatIssue(issue: DocumentIssue): string {
  return `${issue.file}${issue.path === "" ? "" : `#${issue.path}`}: ${issue.message}`;
}

/** One or more documents are invalid. `issues` lists every problem found, not only the first. */
export class DocumentError extends Schema.TaggedError<DocumentError>()("DocumentError", {
  issues: Schema.Array(DocumentIssueSchema),
}) {
  override get message(): string {
    return `[scene] ${this.issues.map(formatIssue).join("\n")}`;
  }
}
