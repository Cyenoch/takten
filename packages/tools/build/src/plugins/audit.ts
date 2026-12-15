import { definePlugin } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";

import { AuditServiceKey } from "../audit";

export const name = "audit-config";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));

export const Config = Schema.Struct({
  /** Asset globs (relative to the assets folder or project, e.g. `["scratch/**"]`) ignored by `unreferenced-assets`. */
  ignoreUnusedAssets: Schema.Array(nonEmpty).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** Severity for unreferenced assets: `"info"` (default) keeps informational notices out of error/warning output. */
  unusedAssetSeverity: Schema.Literals(["info", "warning"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("info" as const)),
  ),
});

/** Configures audit rules such as `ignoreUnusedAssets` and `unusedAssetSeverity` in `takten.json`. */
export const auditConfigPlugin = definePlugin({
  name,
  Config,
  requires: [AuditServiceKey],
  layer: ({ ignoreUnusedAssets, unusedAssetSeverity }) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const audit = yield* AuditServiceKey;
        yield* audit.configureUnusedAssets(
          "takten.json",
          { ignoreUnusedAssets, unusedAssetSeverity },
          name,
        );
      }),
    ),
});

export default auditConfigPlugin;
