import { posix } from "node:path";
import { definePlugin } from "@takten/tools-host";
import { Effect, Layer } from "effect";

import { BuildServiceKey } from "../build";
import {
  generateSubpackagesModule,
  resolveCodeSubpackages,
  SubpackagesConfigSchema,
} from "../subpackages";

export const name = "subpackages";
export const Config = SubpackagesConfigSchema;

export const subpackagesPlugin = definePlugin({
  name,
  Config,
  requires: [BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        yield* build.module(
          "subpackages",
          {
            inputs: ["code"],
            async source(project) {
              const { entries } = resolveCodeSubpackages(project);
              return generateSubpackagesModule(project, entries);
            },
          },
          name,
        );
        yield* build.owned(
          "subpackages",
          (file, project) => {
            if (!project) return undefined;
            const normalized = posix.normalize(file);
            const { relativeEntries } = resolveCodeSubpackages(project);
            for (const [subpkg, entryRel] of Object.entries(relativeEntries)) {
              if (entryRel === normalized) {
                return { kind: "subpackage-entry", subpackage: subpkg, configFile: "takten.json" };
              }
            }
            return undefined;
          },
          name,
        );
      }),
    ),
});

export default subpackagesPlugin;
