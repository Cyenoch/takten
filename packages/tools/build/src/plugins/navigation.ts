import { bakedSceneFile } from "@takten/navigation";
import { SCENE_SUFFIX } from "@takten/scene";
import { definePlugin, ProjectServiceKey } from "@takten/tools-host";
import { Deferred, Effect, Layer, Schema } from "effect";

import { AssetsServiceKey } from "../assets";
import { BuildServiceKey } from "../build";
import type { FinishedCode } from "../generatedFiles";
import { bakeNavigationHeadless } from "../headless";

export const name = "navigation";

export const Config = Schema.Struct({
  /** Scenes to bake. Each gets a file that the game loads with `loadBaked` before it enters the scene. */
  scenes: Schema.Array(Schema.String.check(Schema.isEndingWith(SCENE_SUFFIX))).check(
    Schema.isMinLength(1),
  ),
});

/** Nothing is baked ahead in `takten dev`, where every change would start it again: the game bakes what it needs. */
const NOTHING = JSON.stringify({ values: [], regions: [] });

/** Bakes the navigation meshes of scenes into files of the release. */
export const navigationPlugin = definePlugin({
  name,
  Config,
  requires: [AssetsServiceKey, BuildServiceKey, ProjectServiceKey],
  layer: ({ scenes }) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const build = yield* BuildServiceKey;
        const project = yield* ProjectServiceKey;
        // One build asks for every file with the same object.
        const baked = new WeakMap<FinishedCode, Deferred.Deferred<string[], unknown>>();
        for (const [i, scene] of scenes.entries()) {
          yield* build.file(
            bakedSceneFile(scene),
            {
              content(code) {
                if (code.target === "dev") return Effect.succeed(NOTHING);
                return Effect.gen(function* () {
                  const existing = baked.get(code);
                  if (existing) return (yield* Deferred.await(existing))[i] as string;
                  const deferred = yield* Deferred.make<string[], unknown>();
                  baked.set(code, deferred);
                  const exit = yield* Effect.exit(
                    bakeNavigationHeadless({ project, assets, build }, scenes),
                  );
                  yield* Deferred.done(deferred, exit);
                  return (yield* Deferred.await(deferred))[i] as string;
                });
              },
            },
            name,
          );
        }
      }),
    ),
});

export default navigationPlugin;
