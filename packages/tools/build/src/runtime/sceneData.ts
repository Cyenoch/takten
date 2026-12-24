import type { PlatformApi } from "@takten/platform";
import type { SceneData } from "@takten/scene/runtime";
import { Effect } from "effect";

/** File of a scene to the subpackage with its data. All other scenes are in the code. */
export type ScenesInSubpackages = Readonly<Record<string, string>>;

export const SCENE_DATA = "@scene/";
/** What `platform.fetchText` gets. */
export const sceneDataPath = (file: string): string => `${SCENE_DATA}${file}`;

/** Why such a scene cannot be entered yet. */
export const notLoaded = (scenes: ScenesInSubpackages): ReadonlyMap<string, string> =>
  new Map(
    Object.entries(scenes).map(([file, name]) => [
      file,
      `it is in the subpackage "${name}"; await platform.loadSubpackage("${name}") first`,
    ]),
  );

/**
 * Gives `add` the scenes of a subpackage when the game loads it, before its own code goes on.
 * Bundled into games: no Bun APIs here.
 */
export function withSceneData<P extends PlatformApi>(
  platform: P,
  scenes: ScenesInSubpackages,
  add: (scene: SceneData) => void,
): P {
  if (Object.keys(scenes).length === 0) return platform;
  return Object.assign(Object.create(platform) as P, {
    loadSubpackage(...args: Parameters<PlatformApi["loadSubpackage"]>) {
      return Effect.gen(function* () {
        yield* platform.loadSubpackage(...args);
        const files = Object.keys(scenes).filter((file) => scenes[file] === args[0]);
        const texts = yield* Effect.forEach(
          files,
          (file) =>
            platform
              .fetchText(sceneDataPath(file))
              .pipe(Effect.catchTag("PlatformError", (error) => Effect.die(error))),
          { concurrency: "unbounded" },
        );
        for (const text of texts) add(JSON.parse(text) as SceneData);
      });
    },
  });
}
