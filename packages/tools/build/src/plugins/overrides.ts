import { posix, relative, resolve, sep } from "node:path";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";

import { BuildServiceKey } from "../build";
import { OverridesConfigSchema, resolveAllTargetOverrides } from "../overrides";

export const name = "overrides";
export const Config = OverridesConfigSchema;

export const overridesPlugin = definePlugin({
  name,
  Config,
  requires: [BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        yield* build.owned(
          "overrides",
          (file, project) => {
            if (!project) return undefined;
            const abs = resolve(project.root, file);
            const all = resolveAllTargetOverrides(project);
            for (const [target, cfg] of Object.entries(all)) {
              if (!cfg) continue;
              if (
                cfg.absDir !== undefined &&
                (abs === cfg.absDir || abs.startsWith(`${cfg.absDir}${sep}`))
              ) {
                return { kind: "override", target, configFile: "takten.json" };
              }
              if (abs.startsWith(`${project.assetsDir}${sep}`)) {
                const relAsset = posix.normalize(
                  relative(project.assetsDir, abs).replaceAll("\\", "/"),
                );
                if (
                  Object.hasOwn(cfg.aliases, relAsset) ||
                  Object.values(cfg.aliases).includes(relAsset)
                ) {
                  return { kind: "compliance-alias", target, configFile: "takten.json" };
                }
              }
            }
            return undefined;
          },
          name,
        );
      }),
    ),
});

export default overridesPlugin;
