import { Assets, type NoLoaderError } from "@takten/assets";
import type { App } from "@takten/core";
import { Library } from "@takten/scene/runtime";
import { Effect } from "effect";

const ANIMATION = "animationPlugin of @takten/animation";
const SHAPES = "shapesPlugin of @takten/shapes";
const TILEMAP = "tilemapPlugin of @takten/tilemap";
const RENDER = "a render backend, e.g. pixiRender of @takten/render-pixi";

/** What loads the engine's own kinds. A game can have more. */
const PLUGINS: ReadonlyMap<string, string> = new Map([
  ["animation", ANIMATION],
  ["behaviorTree", "aiPlugin of @takten/ai"],
  ["curve", SHAPES],
  ["font", "textPlugin of @takten/text"],
  ["gradient", SHAPES],
  ["mesh", SHAPES],
  ["particle", "particlesPlugin of @takten/particles"],
  ["vfx", "visualEffectsPlugin of @takten/animation/vfx"],
  ["path", "pathPlugin of @takten/path"],
  ["shader", RENDER],
  ["shape", SHAPES],
  ["skin", ANIMATION],
  ["skinSet", ANIMATION],
  ["sound", "audioPlugin of @takten/audio"],
  ["stateMachine", ANIMATION],
  ["timeline", ANIMATION],
  ["texture", RENDER],
  ["tilemap", TILEMAP],
  ["tileset", TILEMAP],
  ["wfc", "wfcPlugin of @takten/procgen"],
]);

type Unloadable = NoLoaderError["files"][number];

/** The first field of the current scene that names the file. */
function placeOf({ world }: App, { kind, path }: Unloadable): string | undefined {
  const data = world.getResource(Library).active?.data;
  if (!data) return undefined;
  const { file } = data;
  for (const { id, components } of data.entities) {
    for (const [component, fields] of Object.entries(components)) {
      for (const [field, value] of Object.entries(fields)) {
        const names = [value].flat().some((item) => {
          if (typeof item !== "object" || item === null || !("asset" in item)) return false;
          return item.asset === kind && item.path === path;
        });
        if (names) return `${file}, entity "${id}", ${component}.${field}`;
      }
    }
  }
  return undefined;
}

function describe(app: App, file: Unloadable): string {
  const { kind, path } = file;
  const place = placeOf(app, file) ?? "asked for by code or by another file";
  const plugin = PLUGINS.get(kind) ?? `the plugin that calls setLoader("${kind}", ...)`;
  return `[game] nothing loads "${path}" of kind "${kind}" (${place}); add ${plugin}`;
}

/**
 * Waits for all files, or for these. Those that fail do not end the game: the assets log each of them and list it in
 * `failures()`. A kind that nothing loads is a mistake in the game, and fails with an `Error`.
 */
export const loadFiles = Effect.fn("Game.loadFiles")(function* (
  app: App,
  handles?: readonly number[],
): Effect.fn.Return<void, Error> {
  const assets = app.tryGet(Assets);
  if (!assets) return;
  yield* assets.whenLoaded(handles).pipe(
    Effect.catchTags({
      AssetLoadError: (error) => {
        if (!app.world.hasResource(Library)) return Effect.void;
        const data = app.world.getResource(Library).active?.data;
        if (!data || !app.hasPresentation) return Effect.void;
        for (const entity of data.presentation?.entities ?? []) {
          const base = entity.components.VisibilityRange3D?.base;
          if (
            base &&
            typeof base === "object" &&
            "asset" in base &&
            error.failures.some((item) => item.kind === base.asset && item.path === base.path)
          )
            return Effect.fail(
              new Error(
                data.file +
                  " entity " +
                  entity.id +
                  " required base " +
                  base.path +
                  ": " +
                  error.message,
                { cause: error },
              ),
            );
        }
        return Effect.void;
      },
      NoLoaderError: (error) =>
        Effect.fail(
          new Error(error.files.map((file) => describe(app, file)).join("\n"), { cause: error }),
        ),
    }),
  );
});
