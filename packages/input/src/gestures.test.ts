import { expect, test } from "bun:test";

import type { PointerInputEvent } from "@takten/platform";

import {
  doubleTap,
  GestureRecognizer,
  longPress,
  pinch,
  rotate,
  swipe,
  tap,
  type GestureDef,
  type GestureSample,
} from "./gestures";

function run(def: GestureDef) {
  const recognizer = new GestureRecognizer(def);
  let step = 0;
  return {
    touch: (type: "down" | "move" | "up" | "cancel", id: number, x: number, y: number) => {
      const e: PointerInputEvent = {
        type: `pointer${type}`,
        id,
        x,
        y,
        pointerType: "touch",
        buttons: type === "down" || type === "move" ? 1 : 0,
      };
      recognizer.handle(e, step);
    },
    step: (n = 1): GestureSample => {
      const out = {
        held: false,
        began: false,
        ended: false,
        x: 0,
        y: 0,
        dx: 0,
        dy: 0,
        progress: 0,
      };
      for (let i = 0; i < n; i++) {
        recognizer.sample(out);
        step++;
      }
      return out;
    },
  };
}

test("a tap counts even when it starts and ends between two steps, a drag does not", () => {
  const g = run(tap());
  g.touch("down", 1, 10, 20);
  g.touch("up", 1, 12, 20);
  expect(g.step()).toMatchObject({ began: true, ended: true, held: false, x: 12, y: 20 });
  expect(g.step().began).toBe(false);
  g.touch("down", 1, 10, 20);
  g.touch("move", 1, 60, 20);
  g.touch("move", 1, 10, 20);
  g.touch("up", 1, 10, 20);
  expect(g.step().began).toBe(false);
});

test("a double tap needs both taps within the interval", () => {
  const g = run(doubleTap({ interval: 10 }));
  const once = () => {
    g.touch("down", 1, 10, 20);
    g.touch("up", 1, 10, 20);
    return g.step().began;
  };
  expect([once(), once(), once()]).toEqual([false, true, false]);
  g.step(20);
  expect([once(), once()]).toEqual([false, true]);
});

test("a long press begins after its steps, lasts until the finger lifts, and not if it moved first", () => {
  const g = run(longPress({ steps: 5 }));
  g.touch("down", 1, 10, 20);
  expect(g.step(4)).toMatchObject({ began: false, progress: 4 });
  expect(g.step()).toMatchObject({ began: true, held: true });
  g.touch("move", 1, 90, 20);
  expect(g.step()).toMatchObject({ began: false, held: true, x: 90 });
  g.touch("up", 1, 90, 20);
  expect(g.step()).toMatchObject({ held: false, ended: true, progress: 0 });
  g.touch("down", 1, 10, 20);
  g.touch("move", 1, 60, 20);
  expect(g.step(10)).toMatchObject({ held: false, progress: 0 });
});

test("a swipe reports its way; a slow one is none", () => {
  const g = run(swipe({ maxSteps: 10 }));
  g.touch("down", 1, 100, 100);
  g.step(3);
  g.touch("move", 1, 40, 110);
  g.touch("up", 1, 20, 110);
  expect(g.step()).toMatchObject({ began: true, x: 100, dx: -80, dy: 10 });
  g.touch("down", 1, 100, 100);
  g.step(11);
  g.touch("up", 1, 20, 100);
  expect(g.step().began).toBe(false);
});

test("pinch and rotate report the change of each step and rest in between", () => {
  const zoom = run(pinch({ threshold: 10 }));
  zoom.touch("down", 1, 0, 0);
  zoom.touch("down", 2, 100, 0);
  expect(zoom.step().held).toBe(false);
  zoom.touch("move", 2, 120, 0);
  expect(zoom.step()).toMatchObject({ began: true, held: true, dx: 1 });
  zoom.touch("move", 2, 180, 0);
  zoom.touch("move", 2, 240, 0);
  expect(zoom.step().dx).toBeCloseTo(2, 10);
  expect(zoom.step()).toMatchObject({ held: true, dx: 1, x: 120 });
  zoom.touch("up", 1, 0, 0);
  expect(zoom.step()).toMatchObject({ held: false, ended: true });

  const turn = run(rotate());
  turn.touch("down", 1, 0, 0);
  turn.touch("down", 2, 100, 0);
  turn.touch("move", 2, 100, 20);
  turn.step();
  turn.touch("move", 2, 0, 100);
  expect(turn.step().dx).toBeCloseTo(Math.PI / 2 - Math.atan2(20, 100), 6);
  expect(turn.step().dx).toBe(0);
});
