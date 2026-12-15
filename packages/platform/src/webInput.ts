import { logger } from "@takten/log";
import { Effect } from "effect";

import { PlatformError } from "./errors";
import type { MotionReading, MotionSensors } from "./motion";
import type { Access, CaptureEvent } from "./types";

const log = logger("platform");

/** Why a browser did not do it: there was no click or touch, or the player or the page's policy forbids it. */
const refused = (what: string) => (error: unknown) => {
  log.warn("the browser refused {what}", { what, error });
  return "denied" as const;
};

/** Mouse capture. Older browsers answer with events only, so the events count everywhere. */
export function createPointerCapture(
  getCanvas: () => HTMLCanvasElement,
  emit: (event: CaptureEvent) => void,
  signal: AbortSignal,
) {
  let captured = false;
  document.addEventListener(
    "pointerlockchange",
    () => {
      const now = document.pointerLockElement === getCanvas();
      if (now === captured) return;
      captured = now;
      emit({ type: "capture", captured });
    },
    { signal },
  );
  const release = () => {
    if (document.pointerLockElement === getCanvas()) document.exitPointerLock();
  };
  signal.addEventListener("abort", release, { once: true });
  return {
    capture: Effect.fn("Platform.input.capturePointer")(function* () {
      const canvas = getCanvas();
      // Not on iOS.
      if (typeof canvas.requestPointerLock !== "function") return "unsupported" as const;
      if (captured) return "granted" as const;
      return yield* Effect.callback<Access>((resume) => {
        const answered = new AbortController();
        const finish = (access: Access) => {
          answered.abort();
          resume(Effect.succeed(access));
        };
        const on = { signal: answered.signal };
        document.addEventListener(
          "pointerlockchange",
          () => finish(document.pointerLockElement === canvas ? "granted" : "denied"),
          on,
        );
        document.addEventListener("pointerlockerror", () => finish("denied"), on);
        signal.addEventListener("abort", () => finish("denied"), on);
        // lib.dom promises a promise, Safari gives none.
        const request = canvas.requestPointerLock() as Promise<void> | undefined;
        request?.catch((error: unknown) => finish(refused("to capture the mouse")(error)));
        return Effect.sync(() => answered.abort());
      });
    }),
    release,
  };
}

interface AskingEvent {
  requestPermission?(): Promise<PermissionState>;
}

const DEGREE = Math.PI / 180;

export function webMotionSensors(read: (reading: MotionReading) => void): MotionSensors {
  let listening: AbortController | undefined;
  return {
    ask: () =>
      Effect.suspend(() => {
        // Both are missing on pages without https.
        if (
          typeof DeviceMotionEvent === "undefined" ||
          typeof DeviceOrientationEvent === "undefined"
        ) {
          return Effect.succeed("unsupported" as const);
        }
        const asking: AskingEvent[] = [DeviceMotionEvent, DeviceOrientationEvent] as AskingEvent[];
        // Call requestPermission synchronously within the touch gesture before suspending.
        let pending: Promise<(PermissionState | undefined)[]>;
        try {
          pending = Promise.all(asking.map((event) => event.requestPermission?.()));
        } catch (error) {
          return Effect.succeed(refused("the motion sensors")(error));
        }
        return Effect.tryPromise({
          try: async () => {
            const answers = await pending;
            return answers.includes("denied") ? ("denied" as const) : ("granted" as const);
          },
          catch: (error) => new PlatformError({ detail: String(error), cause: error }),
        }).pipe(Effect.catch(() => Effect.succeed("denied" as const)));
      }),
    start: () =>
      Effect.sync(() => {
        listening?.abort();
        listening = new AbortController();
        const { signal } = listening;
        // From the angles: `accelerationIncludingGravity` has the opposite sign on iOS.
        let gravity: MotionReading["gravity"] | undefined;
        window.addEventListener(
          "deviceorientation",
          ({ beta, gamma }) => {
            if (beta === null || gamma === null) return;
            const b = beta * DEGREE;
            const g = gamma * DEGREE;
            gravity = {
              x: Math.cos(b) * Math.sin(g),
              y: -Math.sin(b),
              z: -Math.cos(b) * Math.cos(g),
            };
          },
          { signal },
        );
        window.addEventListener(
          "devicemotion",
          ({ rotationRate, timeStamp }) => {
            if (!gravity) return;
            // Browsers count alpha about x, beta about y and gamma about z here.
            const { alpha = null, beta = null, gamma = null } = rotationRate ?? {};
            const known = alpha !== null && beta !== null && gamma !== null;
            read({
              time: timeStamp,
              gravity,
              ...(known && { rate: { x: alpha * DEGREE, y: beta * DEGREE, z: gamma * DEGREE } }),
            });
          },
          { signal },
        );
        return "granted" as const;
      }),
    stop() {
      listening?.abort();
      listening = undefined;
    },
    // Safari before 16.4 has only the old one, which counts -90 for 270.
    angle: () => screen.orientation?.angle ?? (window.orientation as number),
  };
}
