import { join } from "node:path";
import { CommandError, commandsFingerprint } from "@takten/commands";
import {
  acquireLeaseScoped,
  ensureSafeEngineDirEffect,
  readContainedFileUtf8,
  resolveContainedFileResult,
  sha256Hex,
  writeEngineFileAtomicEffect,
} from "@takten/tools-host";
import { Effect, Result, Schema, type Scope } from "effect";
import type { EditPreview, EditReceipt, SessionRequest } from "../protocol";

const file = "idempotency.json";
const capacity = 256;
const entrySchema = Schema.Struct({
  key: Schema.String,
  fingerprint: Schema.String,
  changed: Schema.Array(Schema.String),
  unsaved: Schema.Array(Schema.String),
  moved: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
  receipt: Schema.optionalKey(
    Schema.Struct({
      source: Schema.Literals(["session", "disk"]),
      revision: Schema.String,
      baseRevision: Schema.String,
      operation: Schema.String,
    }),
  ),
});
type Entry = typeof entrySchema.Type;
const decodeLedger = Schema.decodeUnknownSync(
  Schema.Struct({ entries: Schema.Array(entrySchema) }),
);
type EditRequest = Extract<SessionRequest, { type: "edit" | "preview" }>;

function readLedger(root: string): readonly Entry[] {
  const result = resolveContainedFileResult(root, `.takten/${file}`, {
    field: "idempotency ledger",
  });
  if (Result.isFailure(result)) {
    if (result.failure.reason === "not-found") return [];
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `INVALID_IDEMPOTENCY_LEDGER: ${result.failure.details}`,
    });
  }
  try {
    return decodeLedger(JSON.parse(readContainedFileUtf8(result.success.realPath))).entries;
  } catch (cause) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `INVALID_IDEMPOTENCY_LEDGER: ${file}: ${String(cause)}`,
    });
  }
}

function persist(root: string, entries: readonly Entry[]) {
  return writeEngineFileAtomicEffect(
    root,
    file,
    JSON.stringify({ entries: entries.slice(-capacity) }),
    { mode: 0o600 },
  );
}

/** Keep the lookup, conditional mutation and publication under the same session turn. */
export const withEditLedger = Effect.fn("Session.editLedger")(function* (
  root: string,
  owner: string,
  request: EditRequest,
  execute: Effect.Effect<EditPreview | EditReceipt, unknown>,
): Effect.fn.Return<EditPreview | EditReceipt, unknown, Scope.Scope> {
  const key = request.idempotencyKey;
  if (key === undefined) return yield* execute;
  if (request.type === "edit") {
    const dir = yield* ensureSafeEngineDirEffect(root);
    yield* acquireLeaseScoped(join(dir, "idempotency.lock"));
  }
  const entries = yield* Effect.try({ try: () => readLedger(root), catch: (cause) => cause });
  const fingerprint = sha256Hex(
    JSON.stringify([root, owner, "edit", request.label, commandsFingerprint(request.commands)]),
  );
  const existing = entries.find((entry) => entry.key === key);
  if (existing) {
    const { receipt, changed, unsaved, moved } = existing;
    if (
      !receipt ||
      existing.fingerprint !== fingerprint ||
      (request.expectedRevision !== undefined && request.expectedRevision !== receipt.baseRevision)
    ) {
      return yield* new CommandError({
        code: "CONFLICT",
        message: `idempotencyKey "${key}" has a different project, operation, payload or base revision`,
      });
    }
    if (request.type === "preview") {
      return {
        source: receipt.source,
        revision: receipt.baseRevision,
        operation: receipt.operation,
        dryRun: true,
        changed: false,
        ops: [],
        moves: [],
        diskMoves: [],
        affectedFiles: [],
        entities: [],
        replay: true,
      };
    }
    if (entries.at(-1) !== existing)
      yield* persist(root, [...entries.filter((e) => e !== existing), existing]);
    return { ...receipt, changed, unsaved, moved, replay: true };
  }
  const result = yield* execute;
  if (!("dryRun" in result)) {
    const { changed, unsaved, moved, ...receipt } = result;
    yield* persist(root, [...entries, { key, fingerprint, changed, unsaved, moved, receipt }]);
  }
  return result;
});
