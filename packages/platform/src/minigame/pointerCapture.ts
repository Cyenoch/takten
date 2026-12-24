import type { FrameClock } from "@takten/core";
import { Effect } from "effect";

import type { Access, CaptureEvent } from "../types";
import type { MiniGameHost } from "./api";

const ANSWER_MS = 1000;

/** WeChat answers a capture with neither a result nor an event, so it is asked every frame. Unverified on a client. */
export function createPointerCapture(
  { api, hasMouse }: MiniGameHost,
  clock: FrameClock,
  emit: (event: CaptureEvent) => void,
) {
  let captured = false;
  let frame: number | undefined;
  let waiting: { readonly until: number; readonly answer: (access: Access) => void } | undefined;

  const update = () => {
    frame = undefined;
    const now = api.isPointerLocked!();
    if (now !== captured) {
      captured = now;
      emit({ type: "capture", captured });
    }
    if (captured) settle("granted");
    else if (waiting && clock.now() >= waiting.until) settle("denied");
    if (captured || waiting) watch();
  };
  const watch = () => {
    frame ??= clock.requestFrame(update, "platform.pointerCapture");
  };
  const settle = (access: Access) => {
    waiting?.answer(access);
    waiting = undefined;
  };
  const release = () => {
    settle("denied");
    if (frame !== undefined) api.exitPointerLock!();
  };

  return {
    get captured() {
      return captured;
    },
    capture: Effect.fn("Platform.input.capturePointer")(() => {
      if (!hasMouse || !api.requestPointerLock || !api.exitPointerLock || !api.isPointerLocked) {
        return Effect.succeed("unsupported" as const);
      }
      if (captured) return Effect.succeed("granted" as const);
      return Effect.callback<Access>((resume) => {
        settle("denied");
        api.requestPointerLock!();
        waiting = {
          until: clock.now() + ANSWER_MS,
          answer: (access) => resume(Effect.succeed(access)),
        };
        watch();
      });
    }),
    release,
    dispose() {
      release();
      if (frame !== undefined) clock.cancelFrame(frame);
    },
  };
}
