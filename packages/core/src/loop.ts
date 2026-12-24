import type { App } from "./app";

export interface FrameClockEvent {
  readonly kind: "request" | "callback" | "cancel";
  readonly handle: number;
  /** Absent for host callbacks shared by every App on the clock. */
  readonly app?: App;
  readonly owner: string;
  readonly timestampMs: number;
  readonly cycleId?: number;
}

/** The display clock a platform provides. */
export interface FrameClock {
  /** Milliseconds, monotonic. */
  now(): number;
  requestFrame(
    cb: (timestampMs?: number, cycleId?: number) => void,
    owner?: string,
    app?: App,
  ): number;
  cancelFrame(handle: number): void;
  /** Optional host instrumentation hook observing clock requests, callbacks and cancellations. */
  onFrameEvent?(listener: (event: FrameClockEvent) => void): () => void;
}

/** Drives `app.frame` from the platform's display clock. Returns a function that stops the loop. */
export function startLoop(app: App, clock: FrameClock, owner = "loop"): () => void {
  let last = clock.now();
  let handle = 0;
  let running = true;
  const tick = (timestampMs?: number, cycleId?: number) => {
    if (!running) return;
    const now = timestampMs ?? clock.now();
    // Cap a single frame at 250 ms: a tab coming back from the background should not fast-forward.
    const dt = Math.min(0.25, Math.max(0, (now - last) / 1000));
    app.frame(dt, {
      owner,
      timestampMs: now,
      ...(cycleId !== undefined ? { cycleId } : {}),
    });
    last = now;
    if (running) handle = clock.requestFrame(tick, owner, app);
  };
  handle = clock.requestFrame(tick, owner, app);
  return () => {
    running = false;
    clock.cancelFrame(handle);
  };
}
