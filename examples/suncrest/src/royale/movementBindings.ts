import { button, defineActions, floatingJoystick, vector, virtualButton } from "@takten/input";
import type { PlatformInput, RawInputEvent } from "@takten/platform";
import { bindings } from "./control";
export function stick(x: number, follow: boolean) {
  return floatingJoystick({
    radius: follow ? 36 : 42,
    deadzone: 0.13,
    follow,
    region: { x, y: 0, width: 0.5, height: 1 },
  });
}

export const moveStick = stick(0, true);
function control(binding: keyof typeof bindings, pad: number, x: number, y: number) {
  return button({
    ...bindings[binding],
    gamepadButtons: [pad],
    touch: virtualButton({ anchor: { x: 1, y: 1 }, offset: { x, y }, radius: 30 }),
  });
}
export const movementActions = defineActions({
  move: vector({
    left: ["KeyA"],
    right: ["KeyD"],
    up: ["KeyW"],
    down: ["KeyS"],
    gamepadStick: "left",
    joystick: moveStick,
  }),
  sprint: control("sprint", 10, -250, -56),
  crouch: control("crouch", 1, -180, -56),
  jump: control("jump", 0, -110, -56),
  ads: control("ads", 6, -180, -128),
  fire: control("fire", 7, -110, -128),
  detach: control("detach", 11, -250, -128),
  lurch: button({ keys: ["wheel:up"] }),
});

// Focus scopes synthesize key-ups and mask pad axes. Route locomotion through the
// physical devices throughout the match, keeping UI shortcuts and pointer capture.
export function matchInput(
  ui: PlatformInput,
  devices: PlatformInput,
): PlatformInput & { devices: PlatformInput } {
  const codes = new Set([
    "KeyW",
    "KeyA",
    "KeyS",
    "KeyD",
    ...bindings.sprint.keys!,
    ...bindings.crouch.keys!,
    ...bindings.jump.keys!,
  ]);
  const movement = (e: RawInputEvent) =>
    (e.type === "keydown" || e.type === "keyup") && codes.has(e.code);
  return Object.assign(Object.create(ui) as PlatformInput, {
    devices,
    onEvent(listener: (e: RawInputEvent) => void) {
      const offUi = ui.onEvent((e) => {
        if (!movement(e)) listener(e);
      });
      const offDevices = devices.onEvent((e) => {
        if (movement(e)) listener(e);
      });
      return () => {
        offUi();
        offDevices();
      };
    },
    getGamepads() {
      const pads = devices.getGamepads();
      return ui.getGamepads().map((pad) => {
        const raw = pads.find((p) => p.index === pad.index);
        return raw
          ? {
              ...pad,
              axes: pad.axes.map((v, i) => (i < 2 ? raw.axes[i]! : v)),
              buttons: pad.buttons.map((v, i) => (i === 10 ? raw.buttons[i]! : v)),
            }
          : pad;
      });
    },
  });
}
