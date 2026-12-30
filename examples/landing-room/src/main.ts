import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { With } from "@takten/ecs";
import { button, defineActions, inputPlugin, readInput, vector } from "@takten/input";
import {
  CharacterController2D,
  moveAndSlide,
  physics2dPlugin,
  Velocity2D,
} from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiShapes } from "@takten/render-pixi";
import { shapesPlugin } from "@takten/shapes";
import { spritePlugin } from "@takten/sprite";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { Enemy, Jumper, Lift } from "./components";

const actions = defineActions({
  move: vector({
    left: ["KeyA", "ArrowLeft"],
    right: ["KeyD", "ArrowRight"],
    up: [],
    down: [],
    gamepadStick: "left",
  }),
  jump: button({ keys: ["Space"], gamepadButtons: [0] }),
});
export const inputs = [actions.resource];

const room: Plugin = {
  name: "landing-room",
  build(builder) {
    builder.component(Jumper, Enemy, Lift);
    builder.system("update", "room.move", (app) => {
      const { world } = app;
      const input = readInput(app, actions);
      const players = world.query(Jumper, CharacterController2D);
      const lifts = world.query(Velocity2D, With(Lift));
      const enemies = world.query(Transform2D, With(Enemy));
      return (_, dt) => {
        lifts.each((_, velocity) => {
          velocity.vy = world.tick % 96 < 48 ? -60 : 60;
        });
        enemies.each((_, position) => {
          position.x += world.tick % 60 < 30 ? 0.5 : -0.5;
        });
        players.each((entity, player, body) => {
          if (body.grounded) player.jumps = 0;
          body.vx = input.vector("move").x * 180;
          body.vy += 1440 * dt;
          if (input.justPressed("jump") && (body.grounded || player.jumps === 1)) {
            player.jumps++;
            body.vy = -408;
          }
          moveAndSlide(app, entity);
        });
      };
    });
  },
};

export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const headless = platform.name === "headless";
    const app = createApp({ maxEntities: 128, deterministic: true, rollback: true, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(shapesPlugin())
      .use(headless ? headlessRender({ platform }) : pixiRender())
      .use(inputPlugin(actions, platform.input))
      .use(physics2dPlugin({ backend: box2dPhysics2d(), settings: { gravityY: 0 } }))
      .use(room);
    if (!headless) app.use(pixiShapes());
    return app;
  });
