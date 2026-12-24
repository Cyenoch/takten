import { expect, test } from "bun:test";
import { Link } from "./link";
import { PredictionClock } from "./predictionClock";

test("a connection matches accepted timing echoes across wrap and rejects stale, ambiguous and saturated samples", () => {
  const start = 2 ** 32 - 10;
  const link = new Link(0, 60, start);
  const echo = link.timing(0, start).sentAt;
  const echoHeader = { step: 1, sentAt: 40, echo, echoAge: 10 };
  expect(link.matchTiming(echoHeader, start + 50)).toBeUndefined();
  link.sentTiming(start);
  expect(link.matchTiming(echoHeader, start + 50)).toEqual({ rtt: 40, offset: 20 });
  expect(link.matchTiming(echoHeader, start + 51)).toBeUndefined();
  link.sentTiming(start + 1);
  link.sentTiming(start + 1);
  expect(link.matchTiming({ ...echoHeader, echo: echo + 1 }, start + 50)).toBeUndefined();
  link.sentTiming(start + 2);
  expect(
    link.matchTiming({ ...echoHeader, echo: echo + 2, echoAge: 65535 }, start + 50),
  ).toBeUndefined();
  expect(link.matchTiming({ ...echoHeader, echo: echo + 2 }, start + 60002)).toBeUndefined();
});

test("queue feedback, offset and playout slew independently at 20 and 30 Hz", () => {
  for (const rate of [20, 30])
    for (const skew of [-0.001, 0.001]) {
      const clock = new PredictionClock(60, rate);
      const interval = 1000 / rate;
      let last = 0;
      let offset = 0;
      for (let i = 0; i < rate * 4; i++) {
        const tick = 120 + (i * 60) / rate;
        const now = 1000 + interval * i;
        const server = now + 40 + skew * (now - 1000) + (i >= rate ? 25 : 0);
        clock.observe({ rtt: 40, offset: server - now });
        clock.snapshot(tick, server - 20, now, i < rate * 2 ? 0 : 6);
        clock.sample(now);
        if (i === 0) {
          expect(clock.bufferMs).toBeCloseTo(1.5 * interval);
          expect(clock.displayTick).toBeCloseTo(120 - (1.5 * 60) / rate);
        } else {
          expect(Math.abs(clock.offsetMs! - offset)).toBeLessThanOrEqual(0.5);
          expect(clock.displayTick - last).toBeGreaterThanOrEqual((0.949 * 60) / rate);
          expect(clock.displayTick - last).toBeLessThanOrEqual((1.051 * 60) / rate);
        }
        last = clock.displayTick;
        offset = clock.offsetMs!;
        if (i < rate * 0.25) expect(clock.inputSpeed).toBeLessThanOrEqual(1.01);
        if (i === rate) expect(clock.inputSpeed).toBeGreaterThan(1.01);
        expect(clock.inputSpeed).toBeGreaterThanOrEqual(0.97);
        expect(clock.inputSpeed).toBeLessThanOrEqual(1.03);
      }
      expect(clock.inputSpeed).toBeLessThan(0.99);
      const speed = clock.inputSpeed;
      clock.sample(5500);
      expect(clock.inputSpeed).toBe(speed);
      clock.reset();
      expect(clock.offsetMs).toBeUndefined();
      expect(clock.inputSpeed).toBe(1);
    }
});

test("a burst raises the jitter budget until its two-second window expires", () => {
  const clock = new PredictionClock(60, 20);
  clock.snapshot(100, 0, 0, 1);
  clock.sample(0);
  clock.snapshot(103, 50, 125, 2);
  clock.snapshot(106, 100, 125, 1);
  clock.sample(125);
  expect(clock.bufferMs).toBe(110);
  clock.sample(2126);
  expect(clock.bufferMs).toBe(75);
  clock.reset();
  clock.observe({ rtt: 100, offset: -40 });
  clock.snapshot(300, 910, 1000, 1);
  clock.sample(1000);
  expect(clock.displayTick).toBeCloseTo(295.5);
});
