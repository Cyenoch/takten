import { DEFAULT_BUSES } from "@takten/audio";
import { button, defineActions, floatingJoystick, vector, virtualButton } from "@takten/input";
import { defineLayers } from "@takten/render";
import { uiKey } from "@takten/ui";

/** `fx` is not darkened by the light of the room. */
export const layers = defineLayers("ground", { name: "actors", sort: "y" }, "fx", {
  name: "ui",
  space: "screen",
});

/** What the lists of names in scenes, tile sets and code stand for. */
export const names = {
  layer: layers.defs.map((layer) => layer.name),
  physics: ["wall", "hero", "foe", "prop"],
  light2d: ["walls"],
  navigation: ["ground"],
  bus: DEFAULT_BUSES,
};
export const FOES = 1 << names.physics.indexOf("foe");
export const PROPS = 1 << names.physics.indexOf("prop");

/** The area of the navigation where a slam is coming. */
export const DANGER = 2;
export const DANGER_COST = 6;

export const ROOMS = ["scenes/cellar.scene", "scenes/glasshouse.scene"] as const;

export const actions = defineActions(
  {
    move: vector({
      left: ["KeyA", "ArrowLeft"],
      right: ["KeyD", "ArrowRight"],
      up: ["KeyW", "ArrowUp"],
      down: ["KeyS", "ArrowDown"],
      gamepadStick: "left",
      joystick: floatingJoystick(),
    }),
    strike: button({
      keys: ["Space", "KeyJ"],
      gamepadButtons: [2, 0],
      pointerButtons: ["primary"],
      touch: virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -84, y: -84 }, radius: 52 }),
    }),
    dash: button({
      keys: ["ShiftLeft", "KeyK"],
      gamepadButtons: [1, 5],
      pointerButtons: ["secondary"],
      touch: virtualButton({
        anchor: { x: 1, y: 1 },
        offset: { x: -190, y: -56 },
        radius: 36,
        slide: true,
      }),
    }),
    pause: button({ keys: ["Escape", "KeyP"], gamepadButtons: [9], fixed: true }),
    // The menus press these, so that starting a run is recorded like everything else that changes it.
    begin: button({ keys: [uiKey("begin")] }),
    resume: button({ keys: [uiKey("resume")] }),
    retry: button({ keys: [uiKey("retry")] }),
    quit: button({ keys: [uiKey("quit")] }),
  },
  { worldPointer: true },
);
