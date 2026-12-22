import { explainInput, impactInput } from "@takten/session";
import type { ToolHost } from "@takten/tools-host";
import { Schema } from "effect";
import { withSession } from "../editing";
import { snapshotFields } from "../snapshot";
import { defineTool, structured } from "./server";

const page = {
  source: Schema.Literals(["disk", "session"]),
  revision: Schema.NonEmptyString,
  complete: Schema.Boolean,
  nextCursor: Schema.optionalKey(Schema.String),
};
const location = { file: Schema.String, entity: Schema.String };
const field = { ...location, component: Schema.String, field: Schema.String };
const action = Schema.Literals([
  "component.set",
  "override.apply",
  "override.revert",
  "prefab.makeLocal",
]);

export function inspectionTools(host: ToolHost) {
  return [
    defineTool(
      "explain",
      "Trace a scene or prefab field by stable entity path. Returns inherited and effective values, ordered sources and permitted actions.",
      Schema.Struct({ ...explainInput.fields, ...snapshotFields }),
      ({ source, ...input }) =>
        withSession(
          host,
          async ({ client }) => structured(await client.request({ type: "explain", ...input })),
          source ? { source } : {},
        ),
      Schema.Struct({
        ...page,
        ...field,
        effective: Schema.Json,
        inherited: Schema.optionalKey(Schema.Json),
        declaration: Schema.Struct(field),
        shared: Schema.optionalKey(Schema.Struct(field)),
        makeLocal: Schema.optionalKey(Schema.Struct(location)),
        state: Schema.Literals(["local", "inherited", "overridden", "read-only"]),
        actions: Schema.Array(action),
        reasons: Schema.Record(Schema.String, Schema.String),
        sources: Schema.Array(
          Schema.Union([
            Schema.Struct({
              kind: Schema.Literal("default"),
              component: Schema.String,
              field: Schema.String,
              value: Schema.Json,
            }),
            Schema.Struct({
              ...field,
              kind: Schema.Literals(["local", "override", "variant"]),
              path: Schema.String,
              value: Schema.Json,
            }),
          ]),
        ),
      }),
    ),
    defineTool(
      "impact",
      "Preview a batch without writing. Repeat with nextCursor until exhausted. Totals are partial while complete is false.",
      Schema.Struct({ ...impactInput.fields, ...snapshotFields }),
      ({ source, ...input }) =>
        withSession(
          host,
          async ({ client }) => structured(await client.request({ type: "impact", ...input })),
          source ? { source } : {},
        ),
      Schema.Struct({
        ...page,
        affectedFiles: Schema.Array(Schema.String),
        totals: Schema.Struct({
          added: Schema.Int,
          removed: Schema.Int,
          changed: Schema.Int,
          protected: Schema.Int,
          ownership: Schema.Int,
        }),
        items: Schema.Array(
          Schema.Struct({
            ...location,
            kind: Schema.Literals(["added", "removed", "changed", "protected", "ownership"]),
            previousEntity: Schema.optionalKey(Schema.String),
            component: Schema.optionalKey(Schema.String),
            field: Schema.optionalKey(Schema.String),
            before: Schema.optionalKey(Schema.Json),
            after: Schema.optionalKey(Schema.Json),
          }),
        ),
      }),
    ),
  ];
}
