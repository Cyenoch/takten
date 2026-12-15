import { expect, test } from "bun:test";
import { hostGame, joinGame, MemoryNetwork, readSeats, writeSeats } from "@takten/net";
import { ContactBegin2D, ContactEnd2D } from "@takten/physics2d";
import { Effect, Scope } from "effect";

import { makeCave } from "../../bench/scenes";
import {
  caveGame,
  play,
  wander,
  type CaveBackend,
  type CaveGame,
  type CaveGameOptions,
  type CaveWorld,
} from "./caveGame";

export interface Computed {
  readonly hash: number;
  readonly events: string;
}

/** The state after each step and the contact events in it, as last computed. */
export function record({ app }: CaveGame): Map<number, Computed> {
  const records = new Map<number, Computed>();
  let events: string[] = [];
  app.onStepEvent(ContactBegin2D, (ev) => events.push(`begin ${JSON.stringify(ev)}`));
  app.onStepEvent(ContactEnd2D, (ev) => events.push(`end ${JSON.stringify(ev)}`));
  app.onAfterStep(() => {
    records.set(app.stepIndex, { hash: app.world.stateHash(), events: events.join("\n") });
    events = [];
  });
  return records;
}

/**
 * What a backend must do with its state in the Arena, on the real World and the real netcode. `covered` can check that the
 * first scene used what is special about the backend.
 */
export function runSnapshotTests<W extends CaveWorld>(
  makeBackend: () => CaveBackend<W>,
  covered: (physics: W) => void = () => {},
): void {
  const cave = makeCave(256);
  const game = (options: Partial<CaveGameOptions<W>> = {}) =>
    caveGame({
      backend: makeBackend(),
      chunks: cave.boxes,
      // All in one corner, so that the players load and unload chunks when they leave it.
      bodies: cave.bodies.filter(([x, y]) => x! < 1500 && y! < 1500),
      gravity: 400,
      ...options,
    });

  test("a snapshot continues in another App and WASM instance as if nothing had happened", () => {
    const original = game();
    const expected = record(original);
    let begun = 0;
    original.app.onStepEvent(ContactBegin2D, () => begun++);
    let loaded = 0;
    let streamed = 0;
    original.app.onAfterStep(() => {
      if (original.loadedChunks() !== loaded) streamed++;
      loaded = original.loadedChunks();
    });
    for (const at of [1, 210, 440, 900]) {
      play(original, at - original.app.stepIndex);
      const snapshot = original.app.world.snapshot();

      // Another history, and the chunks in another order.
      const other = game({ bodies: cave.bodies.slice(60, 120), backwards: true });
      play(other, 70);
      const records = record(other);
      other.app.world.restore(snapshot);
      other.physics.reload();
      expect(other.app.world.stateHash()).toBe(expected.get(at)!.hash);

      play(other, 200);
      play(original, 200);
      for (let step = at + 1; step <= at + 200; step++) {
        expect({ step, ...records.get(step)! }).toEqual({ step, ...expected.get(step)! });
      }
    }

    // Otherwise this would show less than it claims.
    const { awake, bodies, joints } = original.physics.counts();
    expect(awake).toBeGreaterThan(5);
    expect(bodies - awake).toBeGreaterThan(20);
    expect(joints).toBeGreaterThan(10);
    expect(begun).toBeGreaterThan(500);
    expect(streamed).toBeGreaterThan(3);
    covered(original.physics);
  });

  test("players on a bad network compute what one machine without rollback computes", () => {
    const network = new MemoryNetwork({
      latency: 55,
      jitter: 35,
      loss: 0.1,
      reorder: 0.1,
      seed: 3,
    });
    const clock = { now: () => network.now };
    const scope = Scope.makeUnsafe();
    const host = game({ controls: wander(0) });
    const hosting = Effect.runSync(
      hostGame(host.app, { transport: network.host(), clock }).pipe(Scope.provide(scope)),
    );
    const hostRecords = record(host);
    const inputs = new Map<number, { taken: number; blocks: Uint8Array[] }>();
    const seats = readSeats(host.app);
    host.app.onAfterStep(() => {
      const taken = (seats.taken(0) ? 1 : 0) | (seats.taken(1) ? 2 : 0);
      const blocks = [0, 1].map((seat) => host.input.read(host.app, seat).slice());
      inputs.set(host.app.stepIndex - 1, { taken, blocks });
    });
    const client = game({ controls: wander(1), backwards: true });
    const clientRecords = record(client);
    const run = (frames: number) => {
      for (let frame = 0; frame < frames; frame++) {
        for (const { app } of [host, client]) {
          network.advance(1000 / 120);
          app.frame((frame % 2 ? 1.2 : 0.8) / 60);
        }
      }
    };
    run(90);
    const joined = Effect.runSync(
      joinGame(client.app, { transport: network.join(), clock }).pipe(Scope.provide(scope)),
    );
    const desyncs: unknown[] = [];
    for (const session of [hosting, joined]) {
      session.onEvent((event) => event.type === "desync" && desyncs.push(event.desync));
    }
    run(1200);
    expect(joined.status).toBe("playing");
    expect(desyncs).toEqual([]);
    expect(hosting.stats.rollbacks).toBeGreaterThan(50);
    expect(joined.stats.rollbacks).toBeGreaterThan(50);

    const alone = game();
    const expected = record(alone);
    const settled = Math.min(host.app.stepIndex, client.app.stepIndex) - 60;
    while (alone.app.stepIndex < settled) {
      const { taken, blocks } = inputs.get(alone.app.stepIndex)!;
      writeSeats(alone.app, taken);
      blocks.forEach((block, seat) => alone.input.write(alone.app, seat, block));
      alone.app.step();
    }
    for (const [step, wanted] of expected) {
      expect({ step, ...hostRecords.get(step)! }).toEqual({ step, ...wanted });
      if (step > 400) expect({ step, ...clientRecords.get(step)! }).toEqual({ step, ...wanted });
    }
  }, 30_000);
}
