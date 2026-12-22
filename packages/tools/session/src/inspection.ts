import {
  CommandError,
  commandsFingerprint,
  explainField,
  type EditSession,
  type Source,
} from "@takten/commands";
import { sha256Hex } from "@takten/tools-host";
import { Result, Schema } from "effect";
import type { ExplanationPage, ImpactPage, ProjectIdentity, SessionRequest } from "./protocol";

type Inspection = Extract<SessionRequest, { type: "explain" | "impact" }>;
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const position = Schema.Struct({
  offset: count,
  resume: Schema.optionalKey(
    Schema.Struct({
      fileIndex: count,
      entityIndex: count,
      totals: Schema.Struct({
        changed: count,
        added: count,
        removed: count,
        protected: count,
        ownership: count,
      }),
    }),
  ),
});
const decode = Schema.decodeUnknownResult(Schema.fromJsonString(position));

/** Stateless pages bind both the row position and scan progress to the same authoring inputs. */
export function inspectContent(
  { source, revision }: ProjectIdentity,
  session: EditSession,
  request: Inspection,
  author: Source,
  signal: AbortSignal,
): ExplanationPage | ImpactPage {
  signal.throwIfAborted();
  const { limit = 50, cursor } = request;
  const key = sha256Hex(
    JSON.stringify([
      source,
      revision,
      request.type,
      limit,
      request.type === "impact"
        ? [commandsFingerprint(request.commands), request.maxEntities ?? 100000]
        : [request.file, request.entity, request.component, request.field],
    ]),
  );
  const token = (next: typeof position.Type) => {
    const payload = JSON.stringify(next);
    return sha256Hex(key + payload) + payload;
  };
  let start: typeof position.Type = { offset: 0 };
  if (cursor) {
    const payload = cursor.slice(64);
    const result = decode(payload, { onExcessProperty: "error" });
    if (Result.isFailure(result) || cursor.slice(0, 64) !== sha256Hex(key + payload)) {
      throw new CommandError({
        code: "CONFLICT",
        message: "Stale inspection cursor. Restart the query on the current revision.",
      });
    }
    start = result.success;
  }

  if (request.type === "explain") {
    const trace = explainField(session, request);
    const end = start.offset + limit;
    const complete = end >= trace.sources.length;
    return bounded({
      source,
      revision,
      ...trace,
      sources: trace.sources.slice(start.offset, end),
      complete,
      ...(!complete && { nextCursor: token({ offset: end }) }),
    });
  }

  const report = session.dryRunBatch(request.commands, author, {
    impact: { ...start, limit, signal, maxEntities: request.maxEntities ?? 100000 },
  });
  const { items, totals, complete, nextOffset, resume } = report.impact!;
  const next =
    nextOffset !== undefined
      ? { ...start, offset: nextOffset }
      : resume
        ? { offset: 0, resume }
        : undefined;
  return bounded({
    source,
    revision,
    affectedFiles: report.affectedFiles,
    items,
    totals,
    complete,
    ...(next && { nextCursor: token(next) }),
  });
}

function bounded<T extends ExplanationPage | ImpactPage>(result: T): T {
  if (Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) {
    throw new CommandError({
      code: "INVALID_INPUT",
      message: "Inspection exceeds 512 KiB. Reduce the page size or narrow the edit.",
    });
  }
  return result;
}
