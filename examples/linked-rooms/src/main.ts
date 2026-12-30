import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { With } from "@takten/ecs";
import { vector, defineActions, floatingJoystick, inputPlugin, readInput } from "@takten/input";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiShapes } from "@takten/render-pixi";
import { Primitive2D, shapesPlugin } from "@takten/shapes";
import { spritePlugin } from "@takten/sprite";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Runner, Plate, Gate, Chest } from "./components";

const actions = defineActions({
  move: vector({
    left: ["KeyA", "ArrowLeft"],
    right: ["KeyD", "ArrowRight"],
    up: [],
    down: [],
    gamepadStick: "left",
    joystick: floatingJoystick(),
  }),
});
export const inputs = [actions.resource];
const rooms: Plugin = {
  name: "linked-rooms",
  build(builder) {
    builder.component(Runner, Plate, Gate, Chest);
    builder.system("update", "rooms.cross", (app) => {
      const { world } = app;
      const input = readInput(app, actions);
      const players = world.query(Transform2D, With(Runner));
      const plates = world.query(Plate, Transform2D, Primitive2D);
      const gates = world.query(Gate, Transform2D);
      const chests = world.query(Chest, Transform2D, Primitive2D);
      return (_, dt) =>
        players.each((_, p) => {
          p.x = Math.max(24, Math.min(328, p.x + input.vector("move").x * 120 * dt));
          plates.each((_, plate, pos, graphic) => {
            if (Math.abs(p.x - pos.x) > 11) return;
            world.setField(plate.target, Gate, "open", true);
            world.setField(plate.target, Primitive2D, "visible", false);
            graphic.fill = 0x407f72ff;
          });
          gates.each((_, gate, pos) => {
            if (!gate.open) p.x = Math.min(p.x, pos.x - 13);
          });
          chests.each((_, chest, pos, graphic) => {
            if (Math.abs(p.x - pos.x) <= 12) {
              chest.collected = true;
              graphic.fill = 0x82ecbdff;
            }
          });
        });
    });
  },
};
export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    const headless = platform.name === "headless";
    const app = createApp({ maxEntities: 128, rollback: true, deterministic: true, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(shapesPlugin())
      .use(headless ? headlessRender({ platform }) : pixiRender())
      .use(inputPlugin(actions, platform.input))
      .use(rooms);
    if (!headless) app.use(pixiShapes());
    return app;
  });
