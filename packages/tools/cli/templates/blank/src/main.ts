import { With } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { defineActions, floatingJoystick, inputPlugin, readInput, vector } from "@takten/input";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { defineScene } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { Player, Round } from "./components";

const SPEED = 240;

export const scenes = [
  defineScene({
    id: "main",
    layout: "scenes/main.scene",
    onEnter({ world }) {
      world.resource(Round).number++;
    },
  }),
] as const;

const actions = defineActions({
  move: vector({
    left: ["KeyA", "ArrowLeft"],
    right: ["KeyD", "ArrowRight"],
    up: ["KeyW", "ArrowUp"],
    down: ["KeyS", "ArrowDown"],
    gamepadStick: "left",
    joystick: floatingJoystick(),
  }),
});

const playerPlugin: Plugin = {
  name: "player",
  requires: ["transform", "input"],
  build(b) {
    b.component(Player).resource(Round);
    b.system("update", "player.move", (app) => {
      const input = readInput(app, actions);
      const players = app.world.query(Transform2D, With(Player));
      const [transform] = players.cursors;
      return (_world, dt) => {
        const move = input.vector("move");
        for (let i = 0, n = players.count(); i < n; i++) {
          players.seek(i);
          transform.x += move.x * SPEED * dt;
          transform.y += move.y * SPEED * dt;
        }
      };
    });
  },
};

export const inputs = [actions.resource];

/** The entities are in `scenes/main.scene`. */
export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ maxEntities: 1024, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(inputPlugin(actions, platform.input))
      .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
      .use(playerPlugin);
  });
