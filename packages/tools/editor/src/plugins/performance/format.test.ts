import { FrameHistory } from "@takten/debug";
import { expect, test } from "bun:test";

import {
  barIndexAtPoint,
  barIndexAtX,
  barRangeX,
  formatBytes,
  formatMs,
  slowestFrameIndex,
} from "./format";

test("formats milliseconds and bytes concisely with units", () => {
  expect(formatMs(0)).toBe("0.00");
  expect(formatMs(0.123)).toBe("0.12");
  expect(formatMs(16.67)).toBe("16.7");
  expect(formatMs(125.4)).toBe("125");
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(3584)).toBe("3.5 KB");
  expect(formatBytes(65536)).toBe("64 KB");
  expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
});

test("maps bar coordinates right-aligned and snaps near the top of thin spikes", () => {
  const history = new FrameHistory(600);
  const empty = new Float32Array(0);
  for (let i = 0; i < 120; i++) {
    history.push(i + 1, 1, 16.7, i === 80 ? 22 : 1, empty);
  }
  expect(slowestFrameIndex(history)).toBe(80);

  const span = barRangeX(80, 600, 120, 600);
  expect(span.x).toBeCloseTo(560, 4);
  expect(barIndexAtX(span.x + 0.5, 600, 120, 600)).toBe(80);
  // Clicking 2 px beside the upper half of the thin spike still selects bar 80.
  expect(barIndexAtPoint(span.x + 2, 10, 600, 68, 120, 600, (i) => history.cpuAt(i), 25)).toBe(80);
  // Clicking near the baseline selects the exact neighbor bar.
  expect(barIndexAtPoint(span.x + 2, 66, 600, 68, 120, 600, (i) => history.cpuAt(i), 25)).toBe(82);
});
