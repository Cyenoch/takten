import { expect, test } from "bun:test";
import { defineComponent, f32, i32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  button,
  defineActions,
  inputPlugin,
  LiveInput,
  readInput,
  longPress,
  scroll,
  swipe,
  trigger,
  vector,
} from "@takten/input";
import { headlessForTests } from "@takten/platform/testing";

import { actionsInput, hostGame, joinGame, MemoryNetwork, netPlugin, readSeats } from "./index";
import { runScopedSync } from "./testing";

const actions = defineActions(
  {
    move: vector({ left: ["KeyA"], right: ["KeyD"], up: ["KeyW"], down: ["KeyS"] }),
    jump: button({ keys: ["Space"] }),
  },
  { players: 2 },
);
const Walker = defineComponent("Walker", { seat: i32(0), x: f32(0), jumps: i32(0) });

function machine() {
  const platform = headlessForTests();
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true })
      .use(inputPlugin(actions, platform.input))
      .use(netPlugin({ mode: "rollback", seats: 2, input: actionsInput(actions), version: "1" }))
      .use({
        name: "game",
        build(b) {
          b.component(Walker);
          b.system("update", "walk", (app) => {
            const { world } = app;
            const seats = readSeats(app);
            const readers = [0, 1].map((player) => readInput(app, actions, player));
            const walkers = world.query(Walker);
            return () => {
              for (const seat of [0, 1]) {
                if (seats.joined(seat)) world.add(world.spawn(), Walker, { seat });
              }
              walkers.each((eid) => {
                const { seat, x, jumps } = world.get(eid, Walker);
                const input = readers[seat];
                if (!input) return;
                world.set(eid, Walker, {
                  x: x + input.vector("move").x,
                  jumps: jumps + (input.justPressed("jump") ? 1 : 0),
                });
              });
            };
          });
        },
      }),
  );
  app.get(LiveInput).assignDevices(0, "all");
  const key = (code: string, down: boolean) =>
    platform.input.emit({ type: down ? "keydown" : "keyup", code });
  const walkers = () => {
    const found: { seat: number; x: number; jumps: number }[] = [];
    app.world.query(Walker).each((eid) => found.push(app.world.get(eid, Walker)));
    return found.sort((a, b) => a.seat - b.seat);
  };
  return { app, key, walkers };
}

test("the keys of each machine move its own player on both", () => {
  const network = new MemoryNetwork({ latency: 60, jitter: 20, loss: 0.05 });
  const clock = { now: () => network.now };
  const [a, b] = [machine(), machine()];
  const host = runScopedSync(hostGame(a.app, { transport: network.host(), clock }));
  const client = runScopedSync(joinGame(b.app, { transport: network.join(), clock }));
  const run = (seconds: number) => {
    for (let i = 0; i < seconds * 60; i++) {
      network.advance(1000 / 60);
      a.app.frame(1 / 60);
      b.app.frame(1 / 60);
    }
  };
  run(1);
  a.key("KeyD", true);
  b.key("KeyA", true);
  run(0.5);
  for (let i = 0; i < 5; i++) {
    b.key("Space", true);
    run(0.1);
    b.key("Space", false);
    run(0.1);
  }
  a.key("KeyD", false);
  b.key("KeyA", false);
  run(1);
  expect(client.seat).toBe(1);
  expect(host.stats.rollbacks).toBeGreaterThan(3);
  const [first, second] = a.walkers();
  expect(first?.x).toBeGreaterThan(60);
  expect(second?.x).toBeLessThan(-60);
  // A guessed press would count twice or never.
  expect(second?.jumps).toBe(5);
  expect(b.walkers()).toEqual(a.walkers());
});

test("seat previews preserve taps, wheel counts, analog values, gestures, history and v4/v5 bytes", () => {
  for (const spatial of [false, true]) {
    const actions = defineActions(
      {
        tap: button({ keys: ["KeyJ"] }),
        next: button({ keys: ["wheel:down"] }),
        gas: trigger({ gamepadButtons: [0] }),
        move: vector({ gamepadStick: "left" }),
        flick: swipe(),
        zoom: scroll(),
        hold: longPress({ steps: 2 }),
      },
      spatial ? { worldPointer3D: true } : {},
    );
    const run = (preview: boolean) => {
      const platform = headlessForTests();
      const app = buildTestApp(createApp().use(inputPlugin(actions, platform.input)));
      const live = app.get(LiveInput);
      const device = platform.input;
      device.emit({ type: "keydown", code: "KeyJ" });
      device.emit({ type: "keyup", code: "KeyJ" });
      device.emit({ type: "wheel", x: 2, y: 2, dx: 0, dy: 300 });
      device.setGamepads([{ index: 0, axes: [1, 0], buttons: [{ pressed: true, value: 0.75 }] }]);
      const finger = { id: 1, pointerType: "touch", y: 20 } as const;
      device.emit({ ...finger, type: "pointerdown", buttons: 1, x: 0 });
      device.emit({ ...finger, type: "pointerup", buttons: 0, x: 64 });
      device.emit({ ...finger, type: "pointerdown", buttons: 1, x: 32 });
      app.frame(0);
      const result = [];
      const fixed = readInput(app, actions);
      for (let step = 0; step < 2; step++) {
        if (preview)
          for (let i = 0; i < 2; i++) {
            const pending = live.preview(actions, 0);
            expect(pending.justPressed("tap")).toBe(step === 0);
            expect(pending.justReleased("tap")).toBe(step === 0);
            expect(pending.presses("next")).toBe(step === 0 ? 3 : 0);
            expect(pending.delta("zoom").y).toBe(step === 0 ? 300 : 0);
            expect(pending.strength("gas")).toBeCloseTo(0.6875, 2);
            expect(pending.vector("move").x).toBe(1);
            expect(pending.gesture("flick").dx).toBe(step === 0 ? 64 : 0);
            expect(pending.justPressed("hold")).toBe(step === 1);
            expect(fixed.buffered("tap", 1)).toBe(step === 1);
          }
        app.step();
        result.push(
          app.world.readRawResource(actions.resource).slice(),
          app.world.readRawResource(actions.history).slice(),
        );
      }
      return result;
    };
    expect(run(true)).toEqual(run(false));
  }
});

test("captured and cancelled contacts stay out of both preview and recording", () => {
  const platform = headlessForTests();
  const routed = headlessForTests().input;
  const actions = defineActions({ release: swipe() }, { players: 2, worldPointer3D: true });
  const app = buildTestApp(
    createApp().use(inputPlugin(actions, Object.assign(routed, { devices: platform.input }))),
  );
  const live = app.get(LiveInput);
  live.assignDevices(0, ["touch"]);
  const finger = { id: 7, pointerType: "touch", y: 20 } as const;
  for (const input of [platform.input, routed]) {
    input.emit({ ...finger, type: "pointerdown", buttons: 1, x: 0 });
    input.emit({
      ...finger,
      type: input === routed ? "pointercancel" : "pointerup",
      buttons: 0,
      x: 80,
    });
  }
  for (const seat of [0, 1]) expect(live.preview(actions, seat).justPressed("release")).toBe(false);
  app.step();
  expect(readInput(app, actions).justPressed("release")).toBe(false);
});
