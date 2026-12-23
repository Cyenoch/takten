import { button, defineActions, fixedJoystick, vector } from "@takten/input";
import { uiKey } from "@takten/ui";

export const stick = fixedJoystick({
  anchor: { x: 0, y: 1 },
  offset: { x: 76, y: -76 },
  radius: 54,
  deadzone: 0.13,
});

export const actions = defineActions({
  move: vector({
    left: ["KeyA", "ArrowLeft"],
    right: ["KeyD", "ArrowRight"],
    up: ["KeyW", "ArrowUp"],
    down: ["KeyS", "ArrowDown"],
    gamepadStick: "left",
    joystick: stick,
  }),
  jump: button({ keys: ["Space", uiKey("jump")], gamepadButtons: [0] }),
  fire: button({ keys: ["KeyF", uiKey("fire")], gamepadButtons: [2] }),
  patrol: button({ keys: ["KeyP"] }),
  restart: button({ keys: ["KeyR", uiKey("restart")], gamepadButtons: [9] }),
});
