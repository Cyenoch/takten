import type { PlatformInput } from "@takten/platform";

import type { Chord, Control } from "./controls";
import { POINTER_BUTTONS } from "./layout";
import { WheelNotches } from "./wheel";

export interface CaptureOptions {
  /** Let the player hold several controls: the chord is complete when the first of them is let go. */
  readonly chords?: boolean;
  /** Pressing it ends the capture with undefined. Default `key:Escape`. */
  readonly cancel?: Control;
}

export interface BindingCapture {
  /** Call it every frame. It looks at the gamepads, and the first call starts the capture. */
  poll(): void;
  /** Ends it without a call of `done`. */
  stop(): void;
}

/**
 * "Press a key": waits for the player to use a control and passes it on, for `Bindings.rebind`. Give it
 * `platform.input` itself: what `uiPlugin` hands on lacks the keys an open menu uses.
 */
export function captureBinding(
  input: PlatformInput,
  done: (binding: Chord | undefined) => void,
  options: CaptureOptions = {},
): BindingCapture {
  const { chords = false, cancel = "key:Escape" } = options;
  const held: Control[] = [];
  let over = false;
  /** Pushed or pressed when it began, such as the button that opened the dialog. Counts once it was let go. */
  let ignored: Set<string> | undefined;
  const padsDown = new Set<string>();
  let mouseButtons: number | undefined;
  const wheel = new WheelNotches();
  let unsubscribe: (() => void) | undefined;

  const stop = () => {
    over = true;
    unsubscribe?.();
  };
  const finish = (binding: Chord | undefined) => {
    stop();
    done(binding);
  };
  const press = (control: Control) => {
    if (over || held.includes(control)) return;
    if (control === cancel) return finish(undefined);
    held.push(control);
    if (!chords) finish(control);
  };
  const release = (control: Control) => {
    if (!over && held.includes(control)) finish(held.join("&") as Chord);
  };
  const listen = () =>
    input.onEvent((e) => {
      switch (e.type) {
        case "keydown":
        case "keyup":
          if (e.type === "keydown") press(`key:${e.code}`);
          else release(`key:${e.code}`);
          return;
        case "blur":
          held.length = 0;
          return;
        case "wheel": {
          const notches = wheel.add(e.dy);
          if (notches === 0) return;
          const control: Control = notches < 0 ? "wheel:up" : "wheel:down";
          press(control);
          release(control);
          return;
        }
        case "pointerdown":
        case "pointermove":
        case "pointerup":
        case "pointercancel": {
          if (e.pointerType !== "mouse") return;
          // A button that is already down in the first event but did not just go down was held before.
          const before = mouseButtons ?? (e.type === "pointerdown" ? 0 : e.buttons);
          mouseButtons = e.buttons;
          POINTER_BUTTONS.forEach((name, i) => {
            const bit = 1 << i;
            if (e.buttons & ~before & bit) press(`pointer:${name}`);
            else if (before & ~e.buttons & bit) release(`pointer:${name}`);
          });
        }
      }
    });
  const poll = () => {
    if (over) return;
    // Not before: a listener added while the key that opened the dialog is being delivered would get that key.
    unsubscribe ??= listen();
    const now = new Map<string, Control>();
    for (const pad of input.getGamepads()) {
      pad.buttons.forEach((b, i) => {
        if (b.pressed) now.set(`${pad.index}/pad:${i}`, `pad:${i}`);
      });
      pad.axes.forEach((v, i) => {
        const control: Control = `axis:${i}${v < 0 ? "-" : "+"}`;
        if (Math.abs(v) > 0.6) now.set(`${pad.index}/${control}`, control);
      });
    }
    ignored ??= new Set(now.keys());
    for (const key of ignored) if (!now.has(key)) ignored.delete(key);
    for (const key of padsDown) {
      if (now.has(key)) continue;
      padsDown.delete(key);
      release(key.slice(key.indexOf("/") + 1) as Control);
    }
    for (const [key, control] of now) {
      if (ignored.has(key) || padsDown.has(key)) continue;
      padsDown.add(key);
      press(control);
    }
  };
  return { poll, stop };
}
