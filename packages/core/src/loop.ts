import type { App } from "./app";

/** The display clock a platform provides. */
export interface FrameClock {
  /** Milliseconds, monotonic. */
  now(): number;
  requestFrame(cb: () => void): number;
  cancelFrame(handle: number): void;
}

/** Drives `app.frame` from the platform's display clock. Returns a function that stops the loop. */
export function startLoop(app: App, clock: FrameClock): () => void {
  let last = clock.now();
  let handle = 0;
  let running = true;
  const tick = () => {
    if (!running) return;
    const now = clock.now();
    // Cap a single frame at 250 ms: a tab coming back from the background should not fast-forward.
    app.frame(Math.min(0.25, (now - last) / 1000));
    last = now;
    handle = clock.requestFrame(tick);
  };
  handle = clock.requestFrame(tick);
  return () => {
    running = false;
    clock.cancelFrame(handle);
  };
}
