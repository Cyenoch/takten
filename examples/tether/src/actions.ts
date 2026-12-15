import type { App } from "@takten/core";
import { button, defineActions, LiveInput, playerBindings, readInput, vector } from "@takten/input";
import { uiKey } from "@takten/ui";

import { SEATS } from "./setup";

export const actions = defineActions(
  {
    move: vector({
      left: ["KeyA", "ArrowLeft"],
      right: ["KeyD", "ArrowRight"],
      up: ["KeyW", "ArrowUp"],
      down: ["KeyS", "ArrowDown"],
      gamepadStick: "left",
    }),
    reel: button({ keys: ["Space", "ShiftRight"], gamepadButtons: [0] }),
    rematch: button({ keys: [uiKey("rematch")] }),
  },
  { players: SEATS },
);

export const readPlayers = (app: App) =>
  Array.from({ length: SEATS }, (_, seat) => readInput(app, actions, seat));

/** Online there is one player at this machine, with all devices and all keys. */
export function controlsForOne(app: App): void {
  playerBindings(app, actions, 0).reset("bindings");
  app.get(LiveInput).assignDevices(0, "all");
  app.get(LiveInput).assignDevices(1, []);
}

/** WASD and space against arrows and right shift, and a gamepad each. */
export function controlsForTwo(app: App): void {
  const live = app.get(LiveInput);
  const [first, second] = [playerBindings(app, actions, 0), playerBindings(app, actions, 1)];
  const sides = [
    ["move.left", "key:KeyA", "key:ArrowLeft"],
    ["move.right", "key:KeyD", "key:ArrowRight"],
    ["move.up", "key:KeyW", "key:ArrowUp"],
    ["move.down", "key:KeyS", "key:ArrowDown"],
    ["reel", "key:Space", "key:ShiftRight"],
  ] as const;
  for (const [slot, left, right] of sides) {
    first.unbind(slot, right);
    second.unbind(slot, left);
  }
  live.assignDevices(0, ["keyboard", "mouse", "touch", "pad:0"]);
  live.assignDevices(1, ["keyboard", "pad:1"]);
}
