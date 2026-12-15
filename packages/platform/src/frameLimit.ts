import type { FrameClock } from "@takten/core";

/** How far before its time a frame may run: display times jitter. */
const TOLERANCE_MS = 2;

export function checkFrameRate(fps: number): void {
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) {
    throw new RangeError(`[platform] setFrameRate needs a whole number from 1 to 60, got ${fps}`);
  }
}

export interface Display {
  now(): number;
  /** Calls back with the time of the display frame, the same for every callback of that frame. */
  request(callback: (time: number) => void): number;
  cancel(handle: number): void;
}

export interface LimitedClock extends FrameClock {
  setFrameRate(fps: number): void;
}

/** For browsers, which have no setting for the frame rate: skips display frames, so that the average is right. */
export function createLimitedClock(display: Display): LimitedClock {
  let interval = 0;
  let next = 0;
  let allowed = -1;
  const allows = (time: number): boolean => {
    if (interval === 0 || time === allowed) return true;
    if (time < next - TOLERANCE_MS) return false;
    allowed = time;
    // After a pause the count starts anew; otherwise a frame that waited for the display does not delay the following.
    next = (time - next > interval ? time : next) + interval;
    return true;
  };

  /** The display's handle of every request, which changes while the limit holds it back. */
  const requests = new Map<number, number>();
  let nextHandle = 1;
  return {
    now: () => display.now(),
    requestFrame(cb) {
      const handle = nextHandle++;
      const wait = () => {
        const frame = display.request((time) => {
          if (!allows(time)) return wait();
          requests.delete(handle);
          cb();
        });
        requests.set(handle, frame);
      };
      wait();
      return handle;
    },
    cancelFrame(handle) {
      const frame = requests.get(handle);
      if (frame === undefined) return;
      requests.delete(handle);
      display.cancel(frame);
    },
    setFrameRate(fps) {
      checkFrameRate(fps);
      interval = 1000 / fps;
      next = 0;
    },
  };
}
