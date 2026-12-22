import { scriptPlan } from "@takten/session";
import type { ToolHost } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import { applyScript, previewScript, scriptPreviewInput } from "../editing";
import { snapshotFields } from "../snapshot";
import { defineTool, structured } from "./server";

export function scriptTools(host: ToolHost) {
  return [
    defineTool(
      "script_preview",
      "Preview a trusted project script under scripts/ with a seed, optional JSON arguments and selected replacement keys. Review commands, affected paths, skipped matches and conflicts.",
      scriptPreviewInput,
      (input) => previewScript(host, input).pipe(Effect.map(structured)),
      scriptPlan,
    ),
    defineTool(
      "script_apply",
      "Commit the exact script_preview plan as one undo step. Source and expectedRevision must match the plan. Disk plans require a closed Editor. Preview again after a conflict.",
      Schema.Struct({ plan: scriptPlan, ...snapshotFields }),
      ({ plan, ...selection }) => applyScript(host, plan, selection).pipe(Effect.map(structured)),
      Schema.Struct({
        source: Schema.Literals(["session", "disk"]),
        baseRevision: Schema.NonEmptyString,
        revision: Schema.NonEmptyString,
        operation: Schema.NonEmptyString,
        changed: Schema.Array(Schema.String),
        unsaved: Schema.Array(Schema.String),
        moved: Schema.Array(Schema.Struct({ from: Schema.String, to: Schema.String })),
        replay: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ];
}
