import type { TextInputBackend } from "../shared";
import type { HostKeyboardEvent, HostListener, MiniGameHost } from "./api";

/** Both hosts require a limit; neither documents a default or a maximum. */
const DEFAULT_MAX_LENGTH = 1000;

export interface KeyboardTextInput {
  readonly backend: TextInputBackend;
  /** Stops waiting for a keyboard that is still hiding. */
  dispose(): void;
}

/**
 * The host keyboard with its own text box above it. Douyin masks sensitive words in the values of
 * confirm and complete, so the closing value can differ from the last one typed.
 *
 * Host keyboard events carry no session, so a keyboard that is hiding could report its "complete" to
 * the next session. A new keyboard is therefore shown only once the previous one reported it is gone.
 */
export function keyboardTextInput({ api, name }: MiniGameHost): KeyboardTextInput {
  let hiding: Promise<void> | undefined;
  let stopWaiting: (() => void) | undefined;

  const hide = () => {
    hiding = new Promise<void>((resolve) => {
      let waiting = true;
      const done = () => {
        if (!waiting) return;
        waiting = false;
        api.offKeyboardComplete(done);
        stopWaiting = undefined;
        hiding = undefined;
        resolve();
      };
      stopWaiting = done;
      api.onKeyboardComplete(done);
      // Fails when no keyboard is shown, and then no "complete" follows.
      api.hideKeyboard({ fail: done });
    });
  };

  const backend: TextInputBackend = (options, emit, end) => {
    const offs: (() => void)[] = [];
    const listen = (
      on: HostListener<HostKeyboardEvent>,
      off: HostListener<HostKeyboardEvent>,
      listener: (event: HostKeyboardEvent) => void,
    ) => {
      on.call(api, listener);
      offs.push(() => off.call(api, listener));
    };
    let value = options.value ?? "";
    let stopped = false;
    let shown = false;
    const update = (next: string) => {
      if (next === value) return;
      value = next;
      emit({ type: "value", value });
    };
    const show = () => {
      if (stopped) return;
      shown = true;
      listen(api.onKeyboardInput, api.offKeyboardInput, (e) => update(e.value));
      listen(api.onKeyboardConfirm, api.offKeyboardConfirm, (e) => {
        value = e.value;
        emit({ type: "confirm", value });
      });
      listen(api.onKeyboardComplete, api.offKeyboardComplete, (e) => {
        shown = false;
        update(e.value);
        end();
      });
      api.showKeyboard({
        defaultValue: value,
        maxLength: options.maxLength ?? DEFAULT_MAX_LENGTH,
        multiple: options.multiline ?? false,
        confirmHold: false,
        confirmType: options.confirmType ?? "done",
        success() {},
        fail({ errMsg }) {
          shown = false;
          end(new Error(`[platform/${name}] showKeyboard: ${errMsg}`));
        },
      });
    };
    if (hiding) void hiding.then(show);
    else show();
    return () => {
      stopped = true;
      for (const off of offs) off();
      if (shown) hide();
    };
  };

  return { backend, dispose: () => stopWaiting?.() };
}
