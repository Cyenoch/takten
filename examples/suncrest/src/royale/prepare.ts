import { audio } from "@project/tables";
import { Assets, type Preparation } from "@takten/assets";
import { AudioMixer } from "@takten/audio";
import type { Plugin } from "@takten/core";
import { gameLogger } from "@takten/log";
import type { PlatformApi } from "@takten/platform";
import { Render, type SpatialRender } from "@takten/render";
import { onSceneEnter } from "@takten/scene/runtime";
import { Tables, type TablesApi } from "@takten/tables";
import { Effect, Latch } from "effect";
import { layoutRevision } from "./match";
import { LEGENDS } from "./legends";
import { catalog } from "./scenery";
import { valleyScene } from "./valley";

export function valleyVariants(tables: TablesApi) {
  const paths = new Set([
    ...catalog(tables).values(),
    "spruce.voxel",
    ...LEGENDS.map((legend) => legend.model),
    "magazine.voxel",
    "drum.voxel",
  ]);
  const variants = [...paths].map((path) => ({
    kind: "model" as const,
    id: path,
    path,
    revision: import.meta.env.BUILD_ID ?? layoutRevision,
    passes: ["color", "shadow"] as const,
  }));
  return { variants, sounds: [...new Set(tables.all(audio).flatMap((row) => row.files))] };
}

// Each lease lives in a child scope. Release stale generations before acquiring
// replacements, including partial acquisitions interrupted by a scene switch.
export function retainGeneration<A>(
  acquire: Preparation<A>,
  wake: Latch.Latch,
  spatial?: SpatialRender["kind"],
) {
  return Effect.forever(
    Effect.scoped(
      Effect.gen(function* () {
        const lease = yield* acquire;
        while (lease.inspect().kind === "ready") {
          yield* wake.await;
          wake.closeUnsafe();
        }
      }),
    ).pipe(
      Effect.catchIf(
        (error) =>
          error._tag === "PreparationFailure" &&
          (error.reason === "blocked" ||
            error.reason === "invalidated" ||
            (error.reason === "capability" && spatial === "rendered")),
        () => wake.await.pipe(Effect.tap(() => wake.close)),
      ),
    ),
  );
}

export function prepareValley(platform: PlatformApi): Plugin {
  return {
    name: "valley.preparation",
    build(b) {
      let update: (() => void) | undefined;
      b.startup((app) => {
        const render = app.get(Render),
          mixer = app.get(AudioMixer),
          assets = app.get(Assets);
        const { variants, sounds } = valleyVariants(app.get(Tables));
        const log = gameLogger("suncrest", "preparation");
        onSceneEnter(app, ({ file, context }) => {
          if (file !== valleyScene) return;
          const video = Latch.makeUnsafe(),
            audio = Latch.makeUnsafe();
          let generation = -1,
            tier = render.quality;
          const resume = () => audio.openUnsafe();
          context.onCleanup(platform.lifecycle.onShow(resume));
          context.onCleanup(
            platform.input.onEvent((event) => {
              if (event.type === "pointerdown" || event.type === "keydown") resume();
            }),
          );
          context.onCleanup(() => {
            update = undefined;
          });
          const start = (task: ReturnType<typeof retainGeneration>) =>
            app.forkEngine(
              task.pipe(
                Effect.catch((error) =>
                  Effect.sync(() => log.error("Valley preparation failed", { error })),
                ),
                Effect.forkIn(context.scope),
              ),
            );
          update = () => {
            if (generation === -1) {
              start(retainGeneration(render.prepare({ variants }), video, render.spatial.kind));
              start(
                retainGeneration(
                  mixer.prepareSounds(sounds.map((path) => assets.declare("sound", path))),
                  audio,
                ),
              );
            } else if (generation !== render.deviceGeneration || tier !== render.quality)
              video.openUnsafe();
            generation = render.deviceGeneration;
            tier = render.quality;
          };
        });
      });
      b.presentationFrame("valley.preparation", () => () => update?.());
    },
  };
}
