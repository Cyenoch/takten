import { button, defineActions, look, swipe, vector } from "@takten/input";
import { movementActions } from "./royale/movementBindings";
import { uiKey } from "@takten/ui/key";

import { moveStick, stick } from "./royale/movementBindings";
export { moveStick };
// An aimed throw and its release use the same origin. Pulling back cancels it.
export const aimStick = stick(0.5, false);
export const aimPull = 0.1;
// The thumb crosses the outer edge to fire and the inner edge to stop.
export const fireBand = 10;
export const firePull = 0.99;
export const stopPull = 1 - fireBand / (aimStick.radius * (1 - aimStick.deadzone));
const throwDistance = aimStick.radius * (aimStick.deadzone + aimPull * (1 - aimStick.deadzone));
export const controls = defineActions(
  {
    ...movementActions.defs,
    shoot: movementActions.defs.fire,
    toggleSight: button({ keys: ["KeyT"] }),
    dive: button({ keys: ["KeyX"], gamepadButtons: [4] }),
    quickHeal: button({ keys: ["KeyH"], gamepadButtons: [3] }),
    move: vector({
      left: ["KeyA"],
      right: ["KeyD"],
      up: ["KeyW"],
      down: ["KeyS"],
      joystick: moveStick,
      gamepadStick: "left",
    }),
    aim: vector({
      left: ["ArrowLeft"],
      right: ["ArrowRight"],
      up: ["ArrowUp"],
      down: ["ArrowDown"],
      gamepadStick: "right",
    }),
    touchAim: vector({ joystick: aimStick }),
    mouse: look(),
    throw: swipe({ on: aimStick, minDistance: throwDistance, maxSteps: 3600 }),
    fire: button({ pointerButtons: ["primary"], keys: ["Space"], gamepadButtons: [7] }),
    dash: button({
      keys: ["ShiftLeft", "ShiftRight", uiKey("dash")],
      pointerButtons: ["secondary"],
      gamepadButtons: [0],
    }),
    reload: button({ keys: ["KeyR", uiKey("reload")], gamepadButtons: [2] }),
    wheel: button({ keys: ["KeyV"], gamepadButtons: [3] }),
    swap: button({ keys: [uiKey("swap")] }),
    inspect: button({ keys: [uiKey("inspect")] }),
    turnLeft: button({ keys: ["KeyQ", uiKey("turnLeft")], gamepadButtons: [4] }),
    turnRight: button({ keys: ["KeyE", uiKey("turnRight")], gamepadButtons: [5] }),
    map: button({ keys: ["KeyM", uiKey("map")], gamepadButtons: [12], fixed: true }),
    bag: button({ keys: ["Tab", "KeyB", uiKey("bag")], gamepadButtons: [13], fixed: true }),
    rifle: button({ keys: ["Digit1", uiKey("rifle")] }),
    scatter: button({ keys: ["Digit2", uiKey("scatter")] }),
    marksman: button({ keys: ["Digit3", uiKey("marksman")] }),
    grenade: button({ keys: ["Digit4", uiKey("grenade")] }),
    medic: button({ keys: ["Digit5", uiKey("medic")] }),
    plate: button({ keys: ["Digit6", uiKey("plate")] }),
    take: button({ keys: ["KeyF", uiKey("take")], gamepadButtons: [14] }),
    takeMedic: button({ keys: [uiKey("takeMedic")] }),
    takePlate: button({ keys: [uiKey("takePlate")] }),
    takeGrenade: button({ keys: [uiKey("takeGrenade")] }),
    use: button({ keys: [uiKey("use")] }),
    drop: button({ keys: ["KeyX", uiKey("drop")], gamepadButtons: [15] }),
    begin: button({ keys: ["Enter", uiKey("begin")], gamepadButtons: [9] }),
    pause: button({ keys: ["Escape", "KeyP"], gamepadButtons: [8], fixed: true }),
    restart: button({ keys: [uiKey("restart")], fixed: true }),
    title: button({ keys: [uiKey("title")], fixed: true }),
  },
  { worldPointer3D: true },
);
