import { DEFAULT_BUSES } from "@takten/audio";
import { button, defineActions, floatingJoystick, vector, virtualButton } from "@takten/input";
import { defineLayers } from "@takten/render";
import { uiKey } from "@takten/ui";

export const layers = defineLayers("sky", "stone", "runes", { name: "actors", sort: "y" }, "fire", {
  name: "ui",
  space: "screen",
});
export const names = {
  layer: layers.defs.map((layer) => layer.name),
  physics: ["wall", "keeper"],
  navigation: ["court"],
  light2d: ["rock"],
  bus: DEFAULT_BUSES,
};

export const moveStick = floatingJoystick({ radius: 36 });

export const actions = defineActions({
  move: vector({
    left: ["ArrowLeft", "KeyA"],
    right: ["ArrowRight", "KeyD"],
    up: ["ArrowUp", "KeyW"],
    down: ["ArrowDown", "KeyS"],
    joystick: moveStick,
    gamepadStick: "left",
  }),
  pulse: button({
    keys: ["Space", "KeyJ"],
    pointerButtons: ["primary"],
    gamepadButtons: [0, 2],
    touch: virtualButton({
      anchor: { x: 1, y: 1 },
      offset: { x: -62, y: -74 },
      radius: 44,
      slide: true,
    }),
  }),
  dash: button({
    keys: ["ShiftLeft", "ShiftRight", "KeyK"],
    pointerButtons: ["secondary"],
    gamepadButtons: [1, 5],
    touch: virtualButton({
      anchor: { x: 1, y: 1 },
      offset: { x: -46, y: -158 },
      radius: 32,
      slide: true,
    }),
  }),
  pause: button({ keys: ["Escape", "KeyP"], gamepadButtons: [9], fixed: true }),
  begin: button({ keys: [uiKey("begin"), "Enter"] }),
});
