import { replayEventKinds, type ReplayResult } from "@takten/report";
import { Schema } from "effect";

export const inspectionLimits = {
  steps: 3600,
  rows: 100,
  fields: 16,
  responseBytes: 128 * 1024,
  timeoutMs: 60_000,
} as const;

const step = Schema.Natural.check(Schema.isLessThanOrEqualTo(0xffffffff));
const positive = step.check(Schema.isGreaterThan(0));
const name = Schema.NonEmptyString.check(Schema.isMaxLength(256));
const field = name
  .check(Schema.isPattern(/^[^.]+(?:\.[^.]+)+$/))
  .annotate({ description: "Component.field" });
const entity = Schema.Union([
  name.annotate({
    description: "Scene id, including the prefab occurrence, or a stable spawned reference",
  }),
  Schema.Struct({ lifetime: positive }),
  Schema.Struct({ slot: positive, at: Schema.optionalKey(step) }),
]);
const fields = Schema.Array(field).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(inspectionLimits.fields),
);
const scalar = Schema.Union([
  Schema.Finite,
  Schema.Boolean,
  Schema.String.check(Schema.isMaxLength(1024)),
]);
const interval = { from: step, to: step };
const page = {
  limit: Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(inspectionLimits.rows))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9]{1,8}\.[a-f0-9]{64}$/))),
};
const reference = Schema.Struct({
  step,
  hash: step,
  lifetime: Schema.optionalKey(positive),
  values: Schema.optionalKey(
    Schema.Record(field, scalar).check(Schema.isMaxProperties(inspectionLimits.fields)),
  ),
});

export const inspectionQuery = Schema.Union([
  Schema.Struct({ op: Schema.Literal("open") }),
  Schema.Struct({
    op: Schema.Literal("seek"),
    step,
    entity: Schema.optionalKey(entity),
    fields: Schema.optionalKey(fields),
  }),
  Schema.Struct({
    op: Schema.Literal("compare"),
    ...interval,
    entity,
    fields,
    ...page,
    reference: Schema.optionalKey(
      Schema.Array(reference)
        .check(Schema.isMinLength(1), Schema.isMaxLength(inspectionLimits.rows))
        .annotate({
          description: "Ordered reference states or sparse hashes from another inspection",
        }),
    ),
  }),
  Schema.Struct({ op: Schema.Literal("history"), ...interval, entity, fields, ...page }),
  Schema.Struct({
    op: Schema.Literal("events"),
    ...interval,
    ...page,
    kinds: Schema.optionalKey(
      Schema.Array(Schema.Literals(replayEventKinds)).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(replayEventKinds.length),
      ),
    ),
  }),
  Schema.Struct({ op: Schema.Literal("verify"), mode: Schema.Literal("exact") }),
  Schema.Struct({
    op: Schema.Literal("verify"),
    mode: Schema.Literal("candidate"),
    assertion: Schema.Struct({ step, entity, field, equals: scalar }),
  }),
]);

export type InspectionQuery = typeof inspectionQuery.Type;
export type InspectionEntity = typeof entity.Type;
export interface InspectionRequest {
  readonly query: InspectionQuery;
  readonly offset: number;
}
export interface PlaybackResult extends ReplayResult {
  readonly inspection?: {
    readonly cursor: number | null;
    readonly hash?: number;
    readonly firstDifference: object | null;
    readonly rows?: readonly object[];
    readonly nextOffset?: number;
    readonly state?: object | null;
    readonly before?: object | null;
    readonly after?: object | null;
    readonly assertion?: Extract<InspectionQuery, { mode: "candidate" }>["assertion"] & {
      readonly actual: typeof scalar.Type | null;
      readonly passed: boolean;
    };
    readonly build: { readonly codeHash: string; readonly contentHash: string };
    readonly target: string;
  };
}
