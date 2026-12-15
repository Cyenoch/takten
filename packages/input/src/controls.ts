/** `back` and `forward` are the side buttons of a mouse. Mini games do not report them. */
export type PointerButton = "primary" | "secondary" | "middle" | "back" | "forward";

/**
 * One physical control. Keys are `KeyboardEvent.code` values; gamepad buttons and axes are indices of the standard
 * mapping (button 0 = A / Cross, axes 0/1 = left stick, 2/3 = right stick, y down). A notch of the wheel is a press that
 * ends at once.
 */
export type Control =
  | `key:${string}`
  | `pad:${number}`
  | `axis:${number}${"+" | "-"}`
  | `pointer:${PointerButton}`
  | `wheel:${"up" | "down"}`;

/** Pressing the last control while the others are held, `key:ControlLeft&key:KeyS`, or a single one. */
export type Chord = Control | `${Control}&${string}`;

/** A whole axis or stick, for an axis or vector action. */
export type AnalogControl = `axis:${number}` | "stick:left" | "stick:right";

/** What can be bound to a slot. */
export type Binding = Chord | AnalogControl;

/** Where input comes from. A gamepad is `pad:` and its index. */
export type DeviceId =
  "keyboard" | "keyboard:wasd" | "keyboard:arrows" | "mouse" | "touch" | `pad:${number}`;

export type KeyboardZone = "keyboard:wasd" | "keyboard:arrows";

const WASD_ZONE_KEYS = new Set([
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "KeyQ",
  "KeyE",
  "KeyR",
  "KeyF",
  "KeyG",
  "KeyT",
  "KeyZ",
  "KeyX",
  "KeyC",
  "KeyV",
  "KeyB",
  "Space",
  "ShiftLeft",
  "ControlLeft",
  "AltLeft",
  "MetaLeft",
  "Tab",
  "CapsLock",
  "Backquote",
  "Digit1",
  "Digit2",
  "Digit3",
  "Digit4",
  "Digit5",
]);

const ARROWS_ZONE_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Enter",
  "NumpadEnter",
  "Numpad0",
  "Numpad1",
  "Numpad2",
  "Numpad3",
  "Numpad4",
  "Numpad5",
  "Numpad6",
  "Numpad7",
  "Numpad8",
  "Numpad9",
  "NumpadAdd",
  "NumpadSubtract",
  "NumpadMultiply",
  "NumpadDivide",
  "NumpadDecimal",
  "ShiftRight",
  "ControlRight",
  "AltRight",
  "MetaRight",
  "KeyI",
  "KeyJ",
  "KeyK",
  "KeyL",
  "KeyY",
  "KeyU",
  "KeyO",
  "KeyP",
  "KeyH",
  "KeyN",
  "KeyM",
  "Slash",
  "Period",
  "Comma",
  "Semicolon",
  "Quote",
  "BracketLeft",
  "BracketRight",
  "Backslash",
  "Backspace",
  "Digit6",
  "Digit7",
  "Digit8",
  "Digit9",
  "Digit0",
  "Minus",
  "Equal",
]);

/** Whether `code` belongs to the given shared-keyboard zone. */
export function isKeyboardZoneKey(zone: KeyboardZone, code: string): boolean {
  return zone === "keyboard:wasd" ? WASD_ZONE_KEYS.has(code) : ARROWS_ZONE_KEYS.has(code);
}

const CONTROL =
  /^(?:key:[^&]+|pad:\d+|axis:\d+[+-]|pointer:(?:primary|secondary|middle|back|forward)|wheel:(?:up|down))$/;
const PREFIX = /^(?:key|pad|axis|pointer|wheel|stick):/;
const STICK_AXES = { "stick:left": [0, 1], "stick:right": [2, 3] } as const;

export const controlsOf = (binding: Binding): readonly Control[] =>
  binding.split("&") as unknown as Control[];

/** Reads what a definition lists: parts without a prefix are key codes, so `"KeyA"` means `key:KeyA`. */
export const toBinding = (text: string): Binding =>
  text
    .split("&")
    .map((part) => (PREFIX.test(part) ? part : `key:${part}`))
    .join("&") as Binding;

export function isChord(text: string): text is Chord {
  const parts = text.split("&");
  return (
    parts.every((part) => CONTROL.test(part)) &&
    new Set(parts).size === parts.length &&
    // The wheel cannot be held while something else is pressed.
    !parts.slice(0, -1).some((part) => part.startsWith("wheel:"))
  );
}

/** Index of a whole axis, or undefined. */
export function axisIndex(binding: string): number | undefined {
  const match = /^axis:(\d+)$/.exec(binding);
  return match ? Number(match[1]) : undefined;
}

export function stickAxes(binding: string): readonly [number, number] | undefined {
  return Object.hasOwn(STICK_AXES, binding)
    ? STICK_AXES[binding as keyof typeof STICK_AXES]
    : undefined;
}

function halves(binding: Binding): readonly string[] {
  const axis = axisIndex(binding);
  const axes = axis === undefined ? stickAxes(binding) : [axis];
  return axes ? axes.flatMap((i) => [`axis:${i}-`, `axis:${i}+`]) : controlsOf(binding);
}

/**
 * Whether one press would mean both. A chord and its last control alone do not clash: pressing that control while
 * the others are held counts for the chord only.
 */
export function clashes(a: Binding, b: Binding): boolean {
  const left = halves(a);
  const right = halves(b);
  if (a.includes("&") || b.includes("&")) {
    return left.length === right.length && left.every((part) => right.includes(part));
  }
  return left.some((part) => right.includes(part));
}

/** The kind of device a binding needs, e.g. to show it in the right column of a settings page. */
export function bindingDevice(binding: Binding): "keyboard" | "mouse" | "gamepad" {
  const devices = controlsOf(binding).map((control) =>
    control.startsWith("key:")
      ? "keyboard"
      : /^(?:pointer|wheel):/.test(control)
        ? "mouse"
        : "gamepad",
  );
  // `Ctrl` with a mouse button is listed with the mouse.
  return devices.find((device) => device !== "keyboard") ?? "keyboard";
}
