import type { App } from "@takten/core";
import type { StartOptions } from "./createGameApp";
import { utf8ByteLength } from "@takten/ecs";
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
export const inspectionPageFields = {
  limit: Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(inspectionLimits.rows))),
  cursor: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9]{1,8}\.[a-f0-9]{64}$/))),
};
export function inspectionPage(
  rows: readonly object[],
  offset: number,
  limit: number,
  byteLimit = inspectionLimits.responseBytes / 2,
) {
  if (offset > rows.length) throw new Error("cursor is outside the available results");
  const selected = [];
  let bytes = 0;
  for (const row of rows.slice(offset, offset + limit)) {
    bytes += utf8ByteLength(JSON.stringify(row)) + 1;
    if (bytes > byteLimit) break;
    selected.push(row);
  }
  const next = offset + selected.length;
  if (next === offset && next < rows.length)
    throw new Error("row exceeds the response limit; select fewer fields");
  return { rows: selected, ...(next < rows.length && { nextOffset: next }) };
}

const vector = Schema.Struct({ x: Schema.Finite, y: Schema.Finite, z: Schema.Finite });
const dimension = Schema.Finite.check(Schema.isGreaterThan(0));
const bits = Schema.Natural.check(Schema.isLessThanOrEqualTo(0xffff));
const filter = Schema.optionalKey(
  Schema.Struct({
    layers: Schema.optionalKey(bits),
    mask: Schema.optionalKey(bits),
    sensors: Schema.optionalKey(Schema.Boolean),
    exclude: Schema.optionalKey(
      Schema.Union([
        positive,
        Schema.Array(positive).check(Schema.isMaxLength(inspectionLimits.rows)),
      ]),
    ),
  }),
);
const cast = { direction: vector, distance: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)) };
const volume = {
  shape: Schema.Union([
    Schema.Struct({ shape: Schema.Literal("sphere"), radius: dimension }),
    Schema.Struct({ shape: Schema.Literal("box"), hx: dimension, hy: dimension, hz: dimension }),
    Schema.Struct({
      shape: Schema.Literals(["capsule", "cylinder"]),
      radius: dimension,
      halfHeight: dimension,
    }),
  ]),
  pose: Schema.Struct({
    ...vector.fields,
    qx: Schema.optionalKey(Schema.Finite),
    qy: Schema.optionalKey(Schema.Finite),
    qz: Schema.optionalKey(Schema.Finite),
    qw: Schema.optionalKey(Schema.Finite),
  }),
};
export const physicsInspectionQuery = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["shapes", "pairs", "stats"]) }),
  Schema.Struct({ kind: Schema.Literal("ray"), origin: vector, ...cast, filter }),
  Schema.Struct({ kind: Schema.Literal("sweep"), ...volume, ...cast, filter }),
  Schema.Struct({ kind: Schema.Literal("overlap"), ...volume, filter }),
]);
export type PhysicsInspectionQuery = typeof physicsInspectionQuery.Type;
const tolerance = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const endpoint = Schema.Struct({
  point: Schema.mutable(Schema.Tuple([Schema.Finite, Schema.Finite, Schema.Finite])),
  horizontal: tolerance,
  vertical: tolerance,
  floor: Schema.optionalKey(step),
});
const map = Schema.optionalKey(name);
export const navigationInspectionQuery = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("map"), map, floor: Schema.optionalKey(step) }),
  Schema.Struct({ kind: Schema.Literal("locate"), map, endpoint }),
  Schema.Struct({
    kind: Schema.Literal("route"),
    map,
    from: endpoint,
    to: endpoint,
    partial: Schema.optionalKey(Schema.Boolean),
    budget: Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(4096))),
  }),
  Schema.Struct({
    kind: Schema.Literals(["agents", "senses"]),
    map,
    lifetime: Schema.optionalKey(positive),
  }),
]);
export type NavigationInspectionQuery = typeof navigationInspectionQuery.Type;
export function navigationPage(
  app: App,
  start: StartOptions,
  query: NavigationInspectionQuery,
  offset: number,
  limit: number,
) {
  if (!start.inspectNavigation3d || !start.navigation3D)
    throw new Error("[navigation3d.inspect] No navigation maps in this build");
  return start.inspectNavigation3d(app, start.navigation3D, query, offset, limit);
}
const motionLayersQuery = Schema.Struct({
  model: name,
  clip: Schema.optionalKey(name),
  layer: Schema.optionalKey(name),
  ids: Schema.optionalKey(Schema.Array(name).check(Schema.isMaxLength(inspectionLimits.rows))),
  fields: Schema.optionalKey(Schema.Array(name).check(Schema.isMaxLength(inspectionLimits.fields))),
});
export type MotionLayersQuery = typeof motionLayersQuery.Type;
const reference = Schema.Struct({
  step,
  hash: step,
  lifetime: Schema.optionalKey(positive),
  values: Schema.optionalKey(
    Schema.Record(field, scalar).check(Schema.isMaxProperties(inspectionLimits.fields)),
  ),
});

export const motionLayersInspection = Schema.Struct({
  op: Schema.Literal("motion.layers"),
  step,
  query: motionLayersQuery,
  ...inspectionPageFields,
});

export const inspectionQuery = Schema.Union([
  motionLayersInspection,
  Schema.Struct({
    op: Schema.Literal("navigation3d.inspect"),
    step,
    query: navigationInspectionQuery,
    ...inspectionPageFields,
  }),
  Schema.Struct({
    op: Schema.Literal("physics3d.inspect"),
    step,
    query: physicsInspectionQuery,
    ...inspectionPageFields,
  }),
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
    ...inspectionPageFields,
    reference: Schema.optionalKey(
      Schema.Array(reference)
        .check(Schema.isMinLength(1), Schema.isMaxLength(inspectionLimits.rows))
        .annotate({
          description: "Ordered reference states or sparse hashes from another inspection",
        }),
    ),
  }),
  Schema.Struct({
    op: Schema.Literal("history"),
    ...interval,
    entity,
    fields,
    ...inspectionPageFields,
  }),
  Schema.Struct({
    op: Schema.Literal("events"),
    ...interval,
    ...inspectionPageFields,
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
    readonly physics?: { readonly stepIndex: number; readonly total: number };
    readonly navigation?: import("./inspectNavigation3d").NavigationEvidence;
    readonly motion?: { readonly total: number; readonly worlds: readonly string[] };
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
