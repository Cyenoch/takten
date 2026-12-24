import { button, defineActions, vector } from "@takten/input";
import { movementActions, stick } from "./royale/movementBindings";
import { uiKey } from "@takten/ui/key";

export const controls = defineActions(
  {
    ...movementActions.defs,
    toggleSight: button({ keys: ["KeyT"] }),
    dive: button({ keys: ["KeyX"], gamepadButtons: [4] }),
    quickHeal: button({ keys: ["KeyH"], gamepadButtons: [3] }),
    aim: vector({
      left: ["ArrowLeft"],
      right: ["ArrowRight"],
      up: ["ArrowUp"],
      down: ["ArrowDown"],
      gamepadStick: "right",
    }),
    touchAim: vector({ joystick: stick(0.5, false) }),
    reload: button({ keys: ["KeyR", uiKey("reload")], gamepadButtons: [2] }),
    wheel: button({ keys: ["KeyV"], gamepadButtons: [15] }),
    turnLeft: button({ keys: ["KeyQ", uiKey("turnLeft")], gamepadButtons: [4] }),
    turnRight: button({ keys: ["KeyE", uiKey("turnRight")], gamepadButtons: [5] }),
    map: button({ keys: ["KeyM", uiKey("map")], gamepadButtons: [12], fixed: true }),
    bag: button({ keys: ["Tab", "KeyB", uiKey("bag")], gamepadButtons: [13], fixed: true }),
    primary: button({ keys: ["Digit1", uiKey("primary")] }),
    secondary: button({ keys: ["Digit2", uiKey("secondary")] }),
    holster: button({ keys: ["Digit3", uiKey("holster")] }),
    grenade: button({ keys: ["Digit4", uiKey("grenade")] }),
    take: button({ keys: ["KeyF", uiKey("take")], gamepadButtons: [14] }),
    begin: button({ keys: ["Enter", uiKey("begin")], gamepadButtons: [9] }),
    pause: button({ keys: ["Escape", "KeyP"], gamepadButtons: [8], fixed: true }),
  },
  { worldPointer3D: true },
);
