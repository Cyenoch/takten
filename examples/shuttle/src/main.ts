import { Animations, animationPlugin } from "@takten/animation";
import { clipDrive2D } from "@takten/animation/physics";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type App, type AppOptions } from "@takten/core";
import { button, defineActions, inputPlugin, readInput } from "@takten/input";
import { pathDrive2D, pathPlugin } from "@takten/path";
import {
  CharacterController2D,
  Physics2DSettings,
  moveAndSlide,
  physics2dPlugin,
  type Physics2DBackend,
} from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { shapesPlugin } from "@takten/shapes";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { renderer, drawShapes } from "./renderer";

const actions = defineActions({
  jump: button({ keys: ["Space"], pointerButtons: ["primary"], gamepadButtons: [0] }),
});
export const inputs = [actions.resource];
export const resolveAsset = (app: App) => app.get(Animations).resolveAsset;

export const shuttle = Effect.fn("Shuttle.configure")(function* (
  options: AppOptions,
  backend: Physics2DBackend<unknown, Platform>,
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const builder = createApp({ maxEntities: 64, deterministic: true, rollback: true, ...options })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(headless ? headlessRender({ platform }) : renderer())
    .use(cameraPlugin)
    .use(shapesPlugin())
    .use(inputPlugin(actions, platform.input))
    .use(pathPlugin({ files: platform }))
    .use(animationPlugin({ readText: platform.fetchText }))
    .use(physics2dPlugin({ backend, drives: { path: pathDrive2D, clip: clipDrive2D } }))
    .system("characterMotion", "shuttle.jump", (app) => {
      const input = readInput(app, actions);
      const riders = app.world.query(CharacterController2D);
      const settings = app.world.resource(Physics2DSettings);
      return (_world, dt) => {
        if (settings.paused) return;
        const jump = input.justPressed("jump");
        riders.each((entity, c) => {
          c.vy = jump && c.grounded ? -310 : c.vy + settings.gravityY * dt;
          moveAndSlide(app, entity);
        });
      };
    });
  if (!headless) builder.use(drawShapes());
  return builder;
});

export const configure = (options: AppOptions) => shuttle(options, box2dPhysics2d());
