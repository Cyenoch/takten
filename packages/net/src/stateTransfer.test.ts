import { expect, test } from "bun:test";
import { createRng } from "@takten/math";

import { StatePause, StateTransfer } from "./stateTransfer";

interface Way {
  readonly kilobytes: number;
  /** Bytes per millisecond. */
  readonly speed: number;
  /** One way, in milliseconds. */
  readonly latency: number;
  readonly jitter?: number;
  readonly loss?: number;
  /** Milliseconds between two frames of the one who joins. */
  readonly frame?: number;
}

/** Over one ordered connection, where a lost message comes later and holds up those behind it. */
function transfer(
  { kilobytes, speed, latency, jitter = 0, loss = 0, frame = 16 }: Way,
  seed: number,
) {
  const random = createRng(seed);
  const bytes = kilobytes * 1024;
  const state = new StateTransfer(new Uint8Array(bytes));
  const parts: { at: number; bytes: number }[] = [];
  const confirmations: { at: number; bytes: number }[] = [];
  const wayTime = () => latency + random() * jitter + (random() < loss ? 2 * latency + jitter : 0);
  let lineFreeAt = 0;
  let partsUntil = 0;
  let confirmationsUntil = 0;
  let arrived = 0;
  let longestWait = 0;
  for (let now = 0; now < 60_000; now += 4) {
    while ((parts[0]?.at ?? Infinity) <= now) arrived += parts.shift()?.bytes ?? 0;
    if (now % frame < 4) {
      confirmationsUntil = Math.max(confirmationsUntil, now + wayTime());
      confirmations.push({ at: confirmationsUntil, bytes: arrived });
    }
    while ((confirmations[0]?.at ?? Infinity) <= now) {
      state.confirm(confirmations.shift()?.bytes ?? 0, now);
    }
    if (arrived === bytes) return { seconds: now / 1000, longestWait };
    if (now % 16 !== 0) continue;
    for (let part = state.next(now); part; part = state.next(now)) {
      lineFreeAt = Math.max(lineFreeAt, now) + part.length / speed;
      partsUntil = Math.max(partsUntil, lineFreeAt + wayTime());
      parts.push({ at: partsUntil, bytes: part.length });
      // What is sent now, like input, waits for that long.
      longestWait = Math.max(longestWait, lineFreeAt - now);
    }
  }
  throw new Error(`only ${arrived} of ${bytes} bytes arrived within a minute`);
}

const worst = (way: Way) => {
  const runs = Array.from({ length: 12 }, (_, seed) => transfer(way, seed + 1));
  return {
    seconds: Math.max(...runs.map((r) => r.seconds)),
    longestWait: Math.max(...runs.map((r) => r.longestWait)),
  };
};

test.each<[string, Way]>([
  ["0.5 Mbit/s", { kilobytes: 200, speed: 62.5, latency: 40 }],
  ["1 Mbit/s", { kilobytes: 300, speed: 125, latency: 40 }],
  ["1 Mbit/s and a long way", { kilobytes: 300, speed: 125, latency: 150 }],
  ["1 Mbit/s with jitter", { kilobytes: 300, speed: 125, latency: 80, jitter: 20 }],
])("a state leaves room for input on %s", (_name, way) => {
  const { seconds, longestWait } = worst(way);
  expect(longestWait).toBeLessThan(200);
  expect(seconds).toBeLessThan((1.5 * way.kilobytes * 1.024) / way.speed + 1);
});

test.each<[string, Way]>([
  ["5% loss", { kilobytes: 500, speed: 2500, latency: 80, jitter: 40, loss: 0.05 }],
  ["jitter as long as the way", { kilobytes: 500, speed: 2500, latency: 60, jitter: 60 }],
  ["10 frames per second", { kilobytes: 500, speed: 2500, latency: 60, jitter: 20, frame: 100 }],
  ["1 Mbit/s and 5% loss", { kilobytes: 300, speed: 125, latency: 40, jitter: 40, loss: 0.05 }],
])("a state arrives soon with %s", (_name, way) => {
  expect(worst(way).seconds).toBeLessThan(7);
});

test("states pause for longer than the game waits for input behind them, again and again", () => {
  const pause = new StatePause();
  const frame = 1 / 60;
  let onTheWay = 0;
  let paused = 0;
  for (let i = 0; i < 60 * 60; i++) {
    if (!pause.isOn && onTheWay <= 0) onTheWay = 0.5;
    onTheWay -= frame;
    // Input comes late while parts are on the way, and for a moment after that.
    pause.update(onTheWay > -0.3 && onTheWay < 0.3 ? frame : 0, frame, onTheWay > 0);
    if (pause.isOn) paused++;
  }
  expect(paused / (60 * 60)).toBeGreaterThan(0.7);
});

test("states do not pause for long when the game waits all the time anyway", () => {
  const pause = new StatePause();
  const frame = 1 / 60;
  let paused = 0;
  for (let i = 0; i < 60 * 60; i++) {
    pause.update(i % 4 === 0 ? frame : 0, frame, !pause.isOn);
    if (pause.isOn) paused++;
  }
  expect(paused / (60 * 60)).toBeLessThan(0.4);
});
