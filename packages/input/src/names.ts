import type { PlatformInput } from "@takten/platform";
import { Effect } from "effect";

import { controlsOf, type Binding } from "./controls";

export type PadFamily = "xbox" | "playstation" | "nintendo" | "generic";

/** Guesses the family from `GamepadSnapshot.id`. Let players choose as well: many pads claim to be another one. */
export function padFamily(id: string | undefined): PadFamily {
  if (id === undefined) return "generic";
  if (/054c|playstation|dualshock|dualsense/i.test(id)) return "playstation";
  if (/057e|nintendo|joy-con|switch/i.test(id)) return "nintendo";
  return /045e|xbox|xinput/i.test(id) ? "xbox" : "generic";
}

/** By index in the standard mapping, which goes by position: 0 is the lower face button. */
const PAD_BUTTONS: Readonly<Record<PadFamily, readonly string[]>> = {
  xbox: ["A", "B", "X", "Y", "LB", "RB", "LT", "RT", "View", "Menu", "LS", "RS"],
  playstation: [
    "Cross",
    "Circle",
    "Square",
    "Triangle",
    "L1",
    "R1",
    "L2",
    "R2",
    "Create",
    "Options",
    "L3",
    "R3",
  ],
  nintendo: ["B", "A", "Y", "X", "L", "R", "ZL", "ZR", "-", "+", "LS", "RS"],
  generic: ["A", "B", "X", "Y", "L1", "R1", "L2", "R2", "Select", "Start", "L3", "R3"],
};
const PAD_SHARED = ["D-Pad ↑", "D-Pad ↓", "D-Pad ←", "D-Pad →", "Home"];
const AXES = ["LS ←", "LS →", "LS ↑", "LS ↓", "RS ←", "RS →", "RS ↑", "RS ↓"];

const KEYS: Readonly<Record<string, string>> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Escape: "Esc",
  ControlLeft: "Left Ctrl",
  ControlRight: "Right Ctrl",
  ShiftLeft: "Left Shift",
  ShiftRight: "Right Shift",
  AltLeft: "Left Alt",
  AltRight: "Right Alt",
  MetaLeft: "Left Meta",
  MetaRight: "Right Meta",
  CapsLock: "Caps Lock",
  PageUp: "Page Up",
  PageDown: "Page Down",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Comma: ",",
  Period: ".",
  Slash: "/",
};
const POINTER: Readonly<Record<string, string>> = {
  primary: "Mouse Left",
  secondary: "Mouse Right",
  middle: "Mouse Middle",
  back: "Mouse Back",
  forward: "Mouse Forward",
};

export interface LabelOptions {
  /** Default "generic". */
  readonly family?: PadFamily;
  /**
   * Names by binding or control that come before the built-in English ones: translations, or what the player's
   * keyboard has printed on a key (codes are positions on a US keyboard).
   */
  readonly names?: Readonly<Record<string, string>>;
}

function labelOf(control: string, family: PadFamily): string {
  const at = control.indexOf(":");
  const kind = control.slice(0, at);
  const name = control.slice(at + 1);
  switch (kind) {
    case "key":
      return (
        KEYS[name] ?? name.replace(/^(?:Key|Digit)(?=.$)/, "").replace(/^Numpad(?=.)/, "Numpad ")
      );
    case "pointer":
      return POINTER[name] ?? name;
    case "wheel":
      return name === "up" ? "Wheel ↑" : "Wheel ↓";
    case "stick":
      return name === "left" ? "LS" : "RS";
    case "pad": {
      const index = Number(name);
      return PAD_BUTTONS[family][index] ?? PAD_SHARED[index - 12] ?? `Button ${index}`;
    }
    default: {
      const index = Number.parseInt(name, 10);
      const half = name.endsWith("+") ? 1 : 0;
      if (!/[+-]$/.test(name)) {
        return ["LS ↔", "LS ↕", "RS ↔", "RS ↕"][index] ?? `Axis ${index}`;
      }
      return AXES[index * 2 + half] ?? `Axis ${name}`;
    }
  }
}

/** The name of a binding for prompts and settings: `"Left Ctrl + S"`, `"Cross"`. */
export function bindingLabel(binding: Binding, options: LabelOptions = {}): string {
  const { family = "generic", names = {} } = options;
  return (
    names[binding] ??
    controlsOf(binding)
      .map((control) => names[control] ?? labelOf(control, family))
      .join(" + ")
  );
}

/**
 * What is printed on the keys of the player's keyboard, for `names` of `bindingLabel`: "Z" for "key:KeyY" on a German
 * one. Empty where the host does not tell.
 */
export const keyNames = Effect.fn("Input.keyNames")(function* (input: PlatformInput) {
  const printed = yield* input.getKeyNames();
  const upper = (name: string) => {
    const big = name.toUpperCase();
    return big.length === name.length ? big : name; // "ß" would be "SS"
  };
  return Object.fromEntries(
    [...printed].map(([code, name]) => [`key:${code}`, upper(name)]),
  ) as Readonly<Record<string, string>>;
});
