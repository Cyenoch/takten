import { button, defineActions, look, vector } from "@takten/input";
import { movementActions, stick } from "./royale/movementBindings";
import { uiKey } from "@takten/ui/key";

export const controls = defineActions(
  {
    ...movementActions.defs,
    look: look({ max: 1000 }),
    toggleSight: button({ keys: ["KeyT"] }),
    dive: button({ keys: ["KeyX"], gamepadButtons: [4] }),
    quickHeal: button({ keys: ["Digit4", "KeyH"], gamepadButtons: [3] }),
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
    shoulderSwap: button({ keys: ["KeyQ"] }),
    ping: button({ keys: ["KeyF"], pointerButtons: ["middle"] }),
    fireMode: button({ keys: ["KeyB"] }),
    map: button({ keys: ["KeyM", uiKey("map")], gamepadButtons: [12], fixed: true }),
    bag: button({ keys: ["Tab", uiKey("bag")], gamepadButtons: [13], fixed: true }),
    primary: button({ keys: ["Digit1", uiKey("primary")] }),
    secondary: button({ keys: ["Digit2", uiKey("secondary")] }),
    holster: button({ keys: ["Digit3", uiKey("holster")] }),
    grenade: button({ keys: ["KeyG"] }),
    take: button({ keys: ["KeyE", uiKey("take")], gamepadButtons: [14] }),
    begin: button({ keys: ["Enter", uiKey("begin")], gamepadButtons: [9] }),
    pause: button({ keys: ["Escape", "KeyP"], gamepadButtons: [8], fixed: true }),
  },
  { worldPointer3D: true },
);
