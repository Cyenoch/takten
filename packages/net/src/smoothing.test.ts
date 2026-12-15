import { expect, test } from "bun:test";
import { defineComponent, i32, Read, Write } from "@takten/ecs";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { v2 } from "@takten/math";
import {
  addTransform,
  ChildOf,
  DrawnTransforms,
  Transform2D,
  transformPlugin,
} from "@takten/transform";

import { blockInput, hostGame, joinGame, MemoryNetwork, Net, netPlugin } from "./index";
import { SmoothCorrection2D, smoothCorrectionsPlugin } from "./smoothing";
import { runScopedSync } from "./testing";

const Walker = defineComponent("Walker", { seat: i32(0) });
const SPEED = 4;

/** Two players walk to and fro, and each carries something 10 units beside them. */
function machine(seat: number, isSmooth: boolean) {
  const input = blockInput({
    name: "walk",
    seats: 2,
    byteLength: 1,
    sample: (_app, step, out) => void out.fill(Math.floor(step / (23 + seat * 6)) % 2),
  });
  /** Where a renderer saw the players and what they carry, in every frame. */
  const drawn: { readonly players: number[]; readonly carried: number[] }[] = [];
  const game: Plugin = {
    name: "game",
    build(b) {
      b.component(Walker);
      b.startup(({ world }) => {
        for (const player of [0, 1]) {
          const walker = world.spawn();
          addTransform(world, walker, { y: player * 50 });
          world.add(walker, Walker, { seat: player });
          world.add(walker, SmoothCorrection2D);
          const child = world.spawn();
          addTransform(world, child, { x: 10 });
          world.relate(child, ChildOf, walker);
        }
      });
      b.system("update", "walk", (app) => {
        const q = app.world.query(Read(Walker), Write(Transform2D));
        return () =>
          q.each((_eid, walker, at) => {
            at.x += input.read(app, walker.seat)[0] ? SPEED : -SPEED;
          });
      });
      b.frame("draw", ({ world }) => {
        const walkers = world.query(Read(Walker));
        const places = new DrawnTransforms(world);
        return ({ alpha }) => {
          const x = (e: Parameters<typeof world.isAlive>[0]) => {
            const at = v2.vec2();
            places.positionAt(at, e, alpha);
            return at.x;
          };
          const frame = { players: [] as number[], carried: [] as number[] };
          walkers.each((walker, { seat: player }) => {
            frame.players[player] = x(walker);
            world.eachSource(walker, ChildOf, (child) => void (frame.carried[player] = x(child)));
          });
          drawn.push(frame);
        };
      });
    },
  };
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true })
      .use(transformPlugin)
      .use(netPlugin({ mode: "rollback", seats: 2, input, version: "test" }))
      .use(smoothCorrectionsPlugin)
      .use(game),
  );
  // The same components either way, so that the states can be compared.
  if (!isSmooth) app.get(Net).correct = (run) => run();
  const hashes = new Map<number, number>();
  app.onAfterStep(() => hashes.set(app.stepIndex, app.world.stateHash()));
  return { app, hashes, drawn };
}

function play(isSmooth: boolean) {
  const network = new MemoryNetwork({ latency: 70, jitter: 20, seed: 2 });
  const clock = { now: () => network.now };
  const host = machine(0, isSmooth);
  const client = machine(1, isSmooth);
  runScopedSync(hostGame(host.app, { transport: network.host(), clock }));
  const session = runScopedSync(joinGame(client.app, { transport: network.join(), clock }));
  let left = 0;
  for (let i = 0; i < 900; i++) {
    network.advance(1000 / 60);
    for (const { app, hashes } of [host, client]) {
      app.frame(1 / 60);
      if (app.world.stateHash() !== (hashes.get(app.stepIndex) ?? app.world.stateHash())) left++;
    }
  }
  expect(session.stats.rollbacks).toBeGreaterThan(20);
  const steady = client.drawn.slice(200);
  // The host's player, as the client saw them.
  const moves = steady.map(({ players }, i) =>
    Math.abs((players[0] as number) - (steady[i - 1]?.players[0] ?? (players[0] as number))),
  );
  const gaps = steady.map(
    ({ players, carried }) => (carried[0] as number) - (players[0] as number),
  );
  const snapshot = client.app.world.snapshot();
  return { host, client, session, snapshot, left, largest: Math.max(...moves), gaps };
}

test("a correction slides into place with everything that hangs on the entity, and the simulation never knows", () => {
  const jumpy = play(false);
  const smooth = play(true);
  // Several steps at once where the other player turned round.
  expect(jumpy.largest).toBeGreaterThan(SPEED * 4);
  expect(smooth.largest).toBeLessThan(jumpy.largest / 2);
  for (const gap of smooth.gaps) expect(gap).toBeCloseTo(10, 6);

  // Not one step, wrong guesses included, and not one frame had another state because of it.
  expect(smooth.client.hashes).toEqual(jumpy.client.hashes);
  expect(smooth.left).toBe(0);
  expect(smooth.snapshot).toEqual(jumpy.snapshot);

  const { host, client, session } = smooth;
  let compared = 0;
  for (const [step, hash] of client.hashes) {
    if (step > session.finalStep || step < 200) continue;
    expect(hash).toBe(host.hashes.get(step) as number);
    compared++;
  }
  expect(compared).toBeGreaterThan(500);
});
