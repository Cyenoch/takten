import { expect, test } from "bun:test";
import { defineComponent, f32, i32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { button, defineActions, inputPlugin, LiveInput, readInput, vector } from "@takten/input";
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
