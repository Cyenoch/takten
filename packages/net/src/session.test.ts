import { describe, expect, test } from "bun:test";
import { defineEvent, defineRawResource, defineRuntimeResource, Read } from "@takten/ecs";
import { assetsPlugin, Assets } from "@takten/assets";
import { audioPlugin, emitSound } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import type { App, Plugin } from "@takten/core";
import { configureLogging, gameLogger, logPlugin, ringSink } from "@takten/log";
import { createRng } from "@takten/math";
import { transformPlugin } from "@takten/transform";

import {
  CONNECTION_TOO_SLOW,
  hostGame,
  MemoryNetwork,
  Net,
  onFinalEvent,
  readSeats,
  type Desync,
  type PeerId,
  type SessionEvent,
  type Transport,
} from "./index";
import {
  Avatar,
  Body,
  buildGame,
  firstDifference,
  Party,
  Shot,
  type Machine,
  type MachineOptions,
} from "./testGame";
import { runScopedSync } from "./testing";

const BAD = { latency: 55, jitter: 35, loss: 0.1, reorder: 0.1, duplicate: 0.05, seed: 3 };
const USUAL = { latency: 35, jitter: 10, loss: 0.02, reorder: 0.01, seed: 5 };

/** Every machine computed the same state for all steps that are certainly final. */
function expectEqualGames(machines: readonly Machine<unknown>[], atLeast: number) {
  const settled = Math.min(...machines.map((m) => m.app.stepIndex)) - 60;
  expect(settled).toBeGreaterThan(atLeast);
  const [first, ...others] = machines as [Machine<unknown>, ...Machine<unknown>[]];
  for (const other of others) {
    expect(firstDifference(first, other, settled)).toBeUndefined();
    expect(other.hashes.get(settled)).toBe(first.hashes.get(settled) as number);
  }
}

function eventsOf(machine: Machine<{ onEvent(fn: (e: SessionEvent) => void): unknown }>) {
  const events: SessionEvent[] = [];
  machine.session.onEvent((event) => events.push(event));
  return events;
}

const seatsIn = ({ app }: Machine<unknown>) => {
  const seats: number[] = [];
  app.world.query(Avatar).each((eid) => seats.push(app.world.get(eid, Avatar)?.seat ?? -1));
  return seats.sort();
};

test("an invalid host configuration leaves the app playable and allows another host attempt", () => {
  const { app } = buildGame();
  const network = new MemoryNetwork();
  const options = { transport: network.host(), clock: { now: () => network.now } };
  expect(() => runScopedSync(hostGame(app, { ...options, minPlayers: 5 }))).toThrow(/minPlayers/);

  app.frame(app.stepDt);
  expect(app.stepIndex).toBe(1);
  const session = runScopedSync(hostGame(app, options));
  try {
    app.frame(app.stepDt);
    expect(session.finalStep).toBe(2);
  } finally {
    session.close();
  }
});

describe("rollback", () => {
  test("joining rejects an invalid candidate before replacement and closes on failed recovery", () => {
    const image = defineRawResource("Image", 16, { resizable: true });
    for (const failure of ["prepare", "observer", "recovery"]) {
      const party = new Party();
      const hooks = defineRuntimeResource("Cache", {
        create: () => ({}),
        onRestore: (_, world) => {
          if (failure === "recovery" || (failure === "observer" && world.tick > 0)) {
            throw new Error(`cache failed at ${world.tick}`);
          }
        },
      });
      const plugins: Plugin[] = [
        {
          name: "state",
          build(b) {
            b.resource(image, hooks);
          },
        },
      ];
      const host = party.host({ plugins });
      party.run(0.5);
      const { app, session } = party.join({ plugins });
      const { world } = app;
      world.prepareRawRestore(image, () => {
        if (failure === "prepare") throw new Error("invalid image");
        return { publish() {}, discard() {} };
      });
      const before = world.snapshot();
      const events: SessionEvent[] = [];
      session.onEvent((event) => events.push(event));
      for (let i = 0; i < 120 && session.status === "joining"; i++) {
        host.app.frame(1 / 60);
        party.network.advance(17);
      }
      if (failure === "recovery") {
        expect(session.status).toBe("closed");
        expect(events.at(-1)).toMatchObject({
          type: "close",
          reason: expect.stringContaining("recovery"),
        });
        expect(() => app.step()).toThrow(/terminated/);
      } else {
        expect(session.status).toBe("lost");
        expect(world.restoreCount).toBe(failure === "prepare" ? 0 : 2);
        expect(world.snapshot()).toEqual(before);
        expect(world.restoreStatus).toBe("ready");
      }
    }
  });

  test("four players on a bad network compute the same game", () => {
    const party = new Party(BAD);
    const host = party.host();
    const clients = [party.join(), party.join(), party.join()];
    party.run(60);
    expect(clients.map((c) => c.session.status)).toEqual(["playing", "playing", "playing"]);
    expect(host.session.players.map((p) => p.seat)).toEqual([0, 1, 2, 3]);
    expectEqualGames(party.machines, 3000);
    // Otherwise this would only show that they can wait for each other.
    for (const { session, sampled } of party.machines) {
      expect(session.stats.rollbacks).toBeGreaterThan(100);
      expect(sampled).toEqual(sampled.map((_, i) => (sampled[0] as number) + i));
    }
  });

  test("works over a transport that never loses messages but holds them up", () => {
    const party = new Party({ ...USUAL, lossy: false });
    party.host();
    party.join();
    party.join();
    party.run(30);
    expectEqualGames(party.machines, 1300);
  });

  test("a wrong guess runs the steps since then again, and never more than maxPrediction", () => {
    const party = new Party({ latency: 100 });
    const still = { x: 0, y: 0, fire: false };
    const host = party.host({ controls: () => still });
    const client = party.join({ controls: (step) => ({ ...still, x: step < 120 ? 0 : 1 }) });
    party.run(1.5);
    const before = host.session.stats;
    let mostSteps = 0;
    let stepsInFrame = 0;
    host.app.onAfterStep(() => stepsInFrame++);
    for (let frame = 0; frame < 90; frame++) {
      stepsInFrame = 0;
      party.run(1 / 60);
      mostSteps = Math.max(mostSteps, stepsInFrame);
    }
    const { rollbacks, resimulated } = host.session.stats;
    expect(rollbacks - before.rollbacks).toBe(1);
    expect(resimulated - before.resimulated).toBeGreaterThan(2);
    const { maxPrediction } = host.app.get(Net);
    expect(resimulated - before.resimulated).toBeLessThanOrEqual(maxPrediction);
    expect(mostSteps).toBeLessThanOrEqual(maxPrediction + 2);
    expectEqualGames([host, client], 100);
  });

  test("sounds and log records of corrected steps do not repeat", () => {
    const records = ringSink(5000);
    configureLogging({ level: "info", sinks: [records], repeatsPerSecond: null });
    const device = silentAudio();
    const shotLog = gameLogger("shots");
    const presentation = (logs: boolean): Plugin => ({
      name: "presentation",
      build(b) {
        b.system("last", "presentation.shots", (app) => {
          const sound = app.get(Assets).asset("sound", "shot.mp3");
          return (world) => {
            world.events.peek(Shot, ({ seat }) => {
              emitSound(world, sound);
              if (logs) shotLog.info("Seat {seat} shot", { seat });
            });
          };
        });
      },
    });
    const controls = (seat: number) => (step: number) => ({
      x: (Math.floor(step / 13) % 3) - 1,
      y: 0,
      fire: step > 60 && step < 900 && (step + seat * 5) % 20 === 0,
    });
    const plugins = (backend: ReturnType<typeof silentAudio>, logs: boolean) => [
      logPlugin,
      assetsPlugin,
      transformPlugin,
      audioPlugin({ backend }),
      presentation(logs),
    ];
    const party = new Party(USUAL);
    party.host({ controls: controls(0), plugins: plugins(silentAudio(), false) });
    const client = party.join({ controls: controls(1), plugins: plugins(device, true) });
    // Per step, as last computed.
    const shots = new Map<number, number>();
    let count = 0;
    client.app.onStepEvent(Shot, () => count++);
    client.app.onAfterStep(() => {
      shots.set(client.app.stepIndex, count);
      count = 0;
    });
    party.run(20);
    const expected = [...shots.values()].reduce((a, b) => a + b, 0);
    expect(client.session.stats.rollbacks).toBeGreaterThan(50);
    expect(expected).toBeGreaterThan(70);
    expect(device.played()).toHaveLength(expected);
    const logged = records.records().filter((r) => r.category.includes("shots"));
    const steps = logged.map((r) => `${r.properties["step"]}:${r.properties["seat"]}`);
    expect(steps.length).toBeGreaterThan(40);
    expect(new Set(steps).size).toBe(steps.length);
    configureLogging({ level: "warning" });
  });
});

const Edge = defineEvent("Edge", () => ({ seat: 0 }));
/** Where a player turns round decides about it, so a wrong guess makes it up or misses it. */
const edges: Plugin = {
  name: "edges",
  build(b) {
    b.event(Edge);
    b.system("last", "edges", ({ world }) => {
      const avatars = world.query(Read(Avatar), Read(Body));
      return () =>
        avatars.each((_eid, { seat }, { x }) => {
          if (Math.floor(x) % 5 === 0) world.events.emit(Edge, (ev) => void (ev.seat = seat));
        });
    });
  },
};

/** The final events of a machine, each as `step:seat`. */
function finalOf({ app }: Machine<unknown>, def: typeof Edge | typeof Shot) {
  const final: string[] = [];
  onFinalEvent(app, def, ({ seat }, step) => final.push(`${step}:${seat}`));
  return final;
}

const stepOf = (entry: string) => Number.parseInt(entry, 10);

/** What a client was told although it never happened on the host. */
function madeUp(client: readonly string[], host: readonly string[]) {
  const happened = new Set(host);
  const until = stepOf(host.at(-1) as string);
  return client.filter((entry) => stepOf(entry) < until && !happened.has(entry));
}

describe("a final event", () => {
  test("comes once, on every machine, and only if it really happened", () => {
    const party = new Party(BAD);
    const host = party.host({ plugins: [edges] });
    const client = party.join({ plugins: [edges] });
    const [onHost, onClient] = [finalOf(host, Edge), finalOf(client, Edge)];
    const guessed = new Set<string>();
    client.app.onStepEvent(Edge, ({ seat }) => guessed.add(`${client.app.stepIndex}:${seat}`));
    party.run(40);
    const until = Math.min(host.session.finalStep, client.session.finalStep);
    const from = stepOf(onClient[0] as string);
    const common = (list: readonly string[]) =>
      list.filter((entry) => stepOf(entry) > from && stepOf(entry) < until);
    expect(common(onClient).length).toBeGreaterThan(100);
    expect(common(onClient)).toEqual(common(onHost));
    expect(new Set(onClient).size).toBe(onClient.length);
    // Some were guessed and did not happen.
    expect(common([...guessed]).length).toBeGreaterThan(common(onClient).length);

    // Alone, nothing is uncertain any more.
    client.session.close();
    const told = onClient.length;
    for (let i = 0; i < 120; i++) client.app.frame(1 / 60);
    expect(onClient.length).toBeGreaterThan(told);
  });

  test("is never one of a client that computes a different game than the host", () => {
    const party = new Party(USUAL);
    const host = party.host({ plugins: [edges] });
    let desyncs = 0;
    const client = party.join({
      plugins: [edges],
      sabotage({ stepIndex, world }) {
        if (stepIndex !== 401 || desyncs > 0) return;
        world.query(Avatar).each((eid) => {
          world.setField(eid, Body, "x", (world.get(eid, Body)?.x ?? 0) + 2);
        });
      },
    });
    const [onHost, onClient] = [finalOf(host, Edge), finalOf(client, Edge)];
    client.session.onEvent((e) => e.type === "desync" && desyncs++);
    party.run(15);
    expect(desyncs).toBe(1);
    expect(stepOf(onClient.at(-1) as string)).toBeGreaterThan(700);
    expect(madeUp(onClient, onHost)).toEqual([]);
  });

  test("is never one that only the lost input of a client led to", () => {
    const party = new Party(USUAL);
    const host = party.host();
    const inner = party.network.join();
    let isCut = false;
    const wire: Transport = {
      lossy: inner.lossy,
      send: (peer, bytes, reliable) => (isCut ? "accepted" : inner.send(peer, bytes, reliable)),
      waitingBytes: (peer) => inner.waitingBytes(peer),
      disconnect: (peer, reason) => inner.disconnect(peer, reason),
      onEvent: (listener) => inner.onEvent(listener),
      close: (reason) => inner.close(reason),
    };
    const client = party.join(
      { controls: () => ({ x: 1, y: 1, fire: true }) },
      { transport: wire },
    );
    const [onHost, onClient] = [finalOf(host, Shot), finalOf(client, Shot)];
    party.run(5);
    isCut = true;
    party.run(0.3);
    inner.close();
    party.run(1);
    expect(client.session.status).toBe("lost");
    client.session.reconnect(party.network.join());
    party.run(10);
    expect(client.session.status).toBe("playing");
    expect(stepOf(onClient.at(-1) as string)).toBeGreaterThan(600);
    expect(madeUp(onClient, onHost)).toEqual([]);
  });
});

test("lockstep computes the same game without a single correction", () => {
  const party = new Party(BAD);
  const net = { mode: "lockstep" } as const;
  party.host({ net }, { inputDelay: 10 });
  party.join({ net }, { inputDelay: 10 });
  party.join({ net }, { inputDelay: 10 });
  party.run(30);
  expectEqualGames(party.machines, 1500);
  expect(party.machines.map((m) => m.session.stats.rollbacks)).toEqual([0, 0, 0]);
});

test("lockstep without snapshots: players gather, start together, and nobody joins later", () => {
  const party = new Party(USUAL);
  const machine = { net: { mode: "lockstep" }, rollback: false } as const;
  const host = party.host(machine, { minPlayers: 2 });
  party.run(1);
  expect(host.app.stepIndex).toBe(0);
  const client = party.join(machine);
  party.run(10);
  expectEqualGames([host, client], 400);
  const late = party.join(machine);
  party.run(1);
  expect(late.session.status).toBe("lost");
  expect(late.session.reason).toContain("the game has started");
});

describe("joining and leaving", () => {
  test("a player and a spectator join a running game", () => {
    const party = new Party(USUAL);
    const host = party.host({ crowd: 300 });
    party.run(15);
    const player = party.join({ crowd: 300 });
    const spectator = party.join({ crowd: 300 }, { spectator: true });
    party.run(10);
    expect(player.session.status).toBe("playing");
    expect(spectator.session.status).toBe("watching");
    expect(spectator.session.stats.rollbacks).toBe(0);
    expect(seatsIn(host)).toEqual([0, 1]);
    expectEqualGames(party.machines, 1300);
  });

  test.each<["rollback" | "lockstep", number]>([
    ["rollback", 130],
    ["lockstep", 90],
  ])("a newcomer gets to play with %s and %i ms to everyone", (mode, latency) => {
    const net: MachineOptions["net"] = { mode };
    const party = new Party({ latency, lossy: false });
    party.host({ net });
    party.join({ net });
    party.run(3);
    const newcomer = party.join({ net });
    party.run(3);
    expect(newcomer.session.status).toBe("playing");
  });

  test("a lost player leaves the game on every machine and comes back to the same seat", () => {
    const party = new Party(USUAL);
    const host = party.host();
    const leaver = party.join();
    const stays = party.join();
    party.run(5);
    expect(seatsIn(host)).toEqual([0, 1, 2]);
    const seat = leaver.session.seat as number;

    const events = eventsOf(host);
    // Its machine stops: no goodbye reaches anyone.
    party.machines.splice(party.machines.indexOf(leaver), 1);
    party.run(8);
    expect(events).toEqual([{ type: "leave", seat, reason: expect.any(String) }]);
    expect(seatsIn(host)).toEqual([0, 1, 2].filter((s) => s !== seat));

    party.machines.push(leaver);
    party.run(1);
    expect(leaver.session.status).toBe("lost");
    leaver.session.reconnect(party.network.join());
    party.run(5);
    expect(leaver.session.status).toBe("playing");
    expect(leaver.session.seat).toBe(seat);
    expect(seatsIn(host)).toEqual([0, 1, 2]);
    expect(stays.session.status).toBe("playing");
    expectEqualGames([host, stays], 700);
    const settled = host.app.stepIndex - 60;
    expect(leaver.hashes.get(settled)).toBe(host.hashes.get(settled) as number);
  });

  test("a player who leaves while the others guess is gone from the same step on everywhere", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const party = new Party({ latency: 120, jitter: 30, lossy: false, seed });
      const host = party.host();
      const stays = party.join();
      const leaver = party.join();
      const events = eventsOf(stays);
      // Slow frames run several steps each.
      const run = (seconds: number) => {
        for (let i = 0; i < seconds * 20; i++) {
          for (const { app } of party.machines) {
            party.network.advance(50 / party.machines.length);
            app.frame(0.05);
          }
        }
      };
      run(2 + seed * 0.1);
      leaver.session.close();
      party.machines.splice(party.machines.indexOf(leaver), 1);
      run(3);
      expect(events.map((e) => e.type)).toEqual(["start"]);
      expect(seatsIn(host)).toHaveLength(2);
      expectEqualGames([host, stays], 200);
    }
  });

  test("a full connection delays the input of the others only for as long as it is full", () => {
    const party = new Party({ latency: 30, lossy: false });
    const inner = party.network.host();
    let waiting = 0;
    const transport: Transport = {
      lossy: inner.lossy,
      send: (peer, bytes, reliable) => inner.send(peer, bytes, reliable),
      waitingBytes: () => waiting,
      disconnect: (peer, reason) => inner.disconnect(peer, reason),
      onEvent: (listener) => inner.onEvent(listener),
      close: (reason) => inner.close(reason),
    };
    party.host({}, { transport });
    const client = party.join();
    party.run(3);
    waiting = 1_000_000;
    party.run(0.5);
    expect(client.session.stats.waitingFor).toBe(0);
    waiting = 0;
    party.run(0.2);
    expect(client.session.stats.waitingFor).toBeUndefined();
  });

  test("another version of the game is refused", () => {
    const party = new Party();
    party.host();
    const client = party.join({ net: { version: "other" } });
    party.run(1);
    expect(client.session.status).toBe("lost");
    expect(client.session.reason).toContain("another version");
  });

  test("after closing, the App goes on by itself", () => {
    const party = new Party();
    party.host();
    const client = party.join();
    party.run(2);
    const seats = readSeats(client.app);
    const changes: string[] = [];
    client.app.onAfterStep(() => {
      for (const seat of [0, 1]) {
        if (seats.joined(seat)) changes.push(`${seat} joined`);
        if (seats.left(seat)) changes.push(`${seat} left`);
      }
    });
    client.session.close();
    const { stepIndex } = client.app;
    client.app.frame(0.05);
    expect(client.app.stepIndex).toBe(stepIndex + 3);
    expect(changes).toEqual(["0 left"]);
    expect(seatsIn(client)).toEqual([1]);
  });
});

test("a desync is found at the right step, names the component, and is repaired", () => {
  const party = new Party(USUAL);
  const net = { checkpointEvery: 1 };
  const host = party.host({ net });
  const client = party.join({
    net,
    sabotage(app) {
      if (app.stepIndex !== 400) return;
      app.world.query(Avatar).each((eid) => app.world.setField(eid, Avatar, "score", 99));
    },
  });
  const desyncs: Desync[] = [];
  client.session.onEvent((e) => e.type === "desync" && desyncs.push(e.desync));
  party.run(15);
  expect(desyncs).toHaveLength(1);
  const [desync] = desyncs as [Desync];
  // Step 400 computed it, so the state at the start of step 401 is the first that differs.
  expect([desync.lastEqualStep, desync.step]).toEqual([400, 401]);
  const fields = desync.differences?.flatMap((d) => d.fields);
  expect(fields).toContainEqual({ component: "Avatar", field: "score", expected: 0, actual: 99 });
  expect(new Set(fields?.map((f) => f.component))).toEqual(new Set(["Avatar"]));
  expect(client.session.status).toBe("playing");
  // This state was replaced by the host's, not computed again.
  client.hashes.delete(401);
  expectEqualGames([host, client], 700);
});

test("with the default settings a desync is narrowed down to the steps between two comparisons", () => {
  const party = new Party(USUAL);
  party.host();
  const client = party.join({
    sabotage(app) {
      if (app.stepIndex !== 404) return;
      app.world.query(Avatar).each((eid) => app.world.setField(eid, Avatar, "score", 99));
    },
  });
  const desyncs: Desync[] = [];
  client.session.onEvent((e) => e.type === "desync" && desyncs.push(e.desync));
  party.run(10);
  expect(desyncs.map((d) => [d.lastEqualStep, d.step])).toEqual([[400, 410]]);
  expect(desyncs[0]?.differences?.flatMap((d) => d.fields.map((f) => f.field))).toContain("score");
});

describe("over a slow line", () => {
  /** About 200 KB that do not get smaller by packing. */
  const level = defineRawResource("Level", 200 * 1024);
  const levelPlugin: Plugin = {
    name: "level",
    build(b) {
      b.resource(level);
      b.startup(({ world }) => {
        const bytes = world.rawResource(level);
        const random = createRng(3);
        for (let i = 0; i < bytes.length; i++) bytes[i] = 1 + Math.floor(random() * 255);
      });
    },
  };
  /** Runs, and returns how many steps of the game these machines lost at most. */
  const lostSteps = (party: Party, machines: readonly Machine<unknown>[], seconds: number) => {
    let most = 0;
    let previous = machines.map(({ app }) => app.stepIndex);
    let still = machines.map(() => 0);
    party.run(seconds, () => {
      const now = machines.map(({ app }) => app.stepIndex);
      still = now.map((step, i) => (step === previous[i] ? (still[i] as number) + 1 : 0));
      previous = now;
      most = Math.max(most, ...still);
      return false;
    });
    return most;
  };
  const start = (net: MachineOptions["net"] = {}, sabotage?: (app: App) => void) => {
    const party = new Party({ latency: 40, lossy: false });
    const plugins = [levelPlugin];
    const host = party.host({ plugins, net });
    const player = party.join({ plugins, net });
    const newcomer = () => party.join({ plugins, net, ...(sabotage && { sabotage }) });
    party.run(4);
    expect(player.session.status).toBe("playing");
    const isAt = (bandwidth: number) => {
      party.network.conditions = { ...party.network.conditions, bandwidth };
    };
    return { party, host, player, newcomer, isAt };
  };

  test("a newcomer who needs far longer than the timeout gets in, and the others play on", () => {
    const { party, host, player, newcomer, isAt } = start();
    isAt(14_000);
    const late = newcomer();
    expect(lostSteps(party, [host, player], 15)).toBeLessThan(6);
    expect(late.session.status).toBe("joining");
    expect(lostSteps(party, [host, player], 25)).toBeLessThan(6);
    expect(late.session.status).toBe("playing");
    expect(firstDifference(host, late, host.app.stepIndex - 60)).toBeUndefined();
    expect(late.hashes.size).toBeGreaterThan(100);
  });

  /** The host sends to each peer over the line that `lineOf` gives. Several peers can share one. */
  const overLines = (lineOf: (peer: PeerId) => { bandwidth: number; busyUntil: number }) => {
    const party = new Party({ latency: 40, lossy: false });
    const inner = party.network.host();
    const waiting: { readonly at: number; readonly send: () => void }[] = [];
    const transport: Transport = {
      lossy: false,
      send(peer, bytes, reliable) {
        const copy = bytes.slice();
        const line = lineOf(peer);
        line.busyUntil =
          Math.max(line.busyUntil, party.network.now) + (copy.length / line.bandwidth) * 1000;
        waiting.push({ at: line.busyUntil, send: () => inner.send(peer, copy, reliable) });
        return "accepted";
      },
      waitingBytes: () => 0,
      disconnect: (peer, reason) => inner.disconnect(peer, reason),
      onEvent: (listener) => inner.onEvent(listener),
      close: (reason) => inner.close(reason),
    };
    const run = (seconds: number) =>
      party.run(seconds, () => {
        waiting.sort((a, b) => a.at - b.at);
        while ((waiting[0]?.at ?? Infinity) <= party.network.now) waiting.shift()?.send();
        return false;
      });
    const plugins = [levelPlugin];
    const host = party.host({ plugins }, { transport });
    const join = (spectator = false) => party.join({ plugins }, { spectator });
    return { host, join, run };
  };

  test("several newcomers on one slow upload do not cost a player the game", () => {
    const line = { bandwidth: Infinity, busyUntil: 0 };
    const { host, join, run } = overLines(() => line);
    const player = join();
    run(4);
    expect(player.session.status).toBe("playing");
    line.bandwidth = 60_000;
    const newcomers = [join(), join(), join(true), join(true)];
    const { stepIndex } = host.app;
    run(50);
    expect(player.session.status).toBe("playing");
    const statuses = newcomers.map((n) => n.session.status);
    expect(statuses).toEqual(["playing", "playing", "watching", "watching"]);
    expect(host.app.stepIndex - stepIndex).toBeGreaterThan(0.85 * 50 * 60);
  });

  test("a newcomer with a slow line does not keep out those who come after", () => {
    const slow = { bandwidth: 14_000, busyUntil: 0 };
    const fast = { bandwidth: 1_000_000, busyUntil: 0 };
    const { join, run } = overLines((peer) => (peer === 1 ? slow : fast));
    const first = join();
    run(1);
    const second = join();
    run(5);
    expect(first.session.status).toBe("joining");
    expect(second.session.status).toBe("playing");
    run(25);
    expect(first.session.status).toBe("playing");
  });

  test("distant players who make the game wait all the time do not keep a newcomer out", () => {
    const party = new Party({ latency: 130, lossy: false });
    const plugins = [levelPlugin];
    party.host({ plugins });
    party.join({ plugins });
    party.run(6);
    const newcomer = party.join({ plugins });
    party.run(12);
    expect(newcomer.session.status).toBe("playing");
  });

  test("a spectator whose line becomes too slow for the input is removed and told so", () => {
    const net = { maxCatchUp: 10 };
    const party = new Party({ latency: 40, lossy: false });
    party.host({ net });
    const spectator = party.join({ net }, { spectator: true });
    party.run(3);
    expect(spectator.session.status).toBe("watching");
    party.network.conditions = { ...party.network.conditions, bandwidth: 1000 };
    party.run(90, () => spectator.session.status === "lost");
    expect(spectator.session).toMatchObject({ status: "lost", reason: CONNECTION_TOO_SLOW });
  });

  test("a newcomer whose line cannot carry the game in time is told so", () => {
    const { party, host, player, newcomer, isAt } = start({ maxCatchUp: 10 });
    isAt(14_000);
    const late = newcomer();
    expect(lostSteps(party, [host, player], 12)).toBeLessThan(6);
    expect(late.session).toMatchObject({ status: "lost", reason: CONNECTION_TOO_SLOW });
  });

  test("nobody waits for a player who gets the state again after a desync", () => {
    let at = Infinity;
    const { party, host, player, newcomer, isAt } = start({}, (app) => {
      if (app.stepIndex !== at) return;
      app.world.query(Avatar).each((eid) => app.world.setField(eid, Avatar, "score", 99));
    });
    const wrong = newcomer();
    party.run(4);
    expect(wrong.session.status).toBe("playing");
    const desyncs: Desync[] = [];
    wrong.session.onEvent((e) => e.type === "desync" && desyncs.push(e.desync));
    isAt(14_000);
    at = wrong.app.stepIndex + 10;
    expect(lostSteps(party, [host, player], 15)).toBeLessThan(6);
    expect(desyncs).toHaveLength(0);
    // What was sent behind the last part of the state still comes late.
    expect(lostSteps(party, [host, player], 25)).toBeLessThan(10);
    expect(desyncs).toHaveLength(1);
    expect(wrong.session.status).toBe("playing");
    const settled = host.app.stepIndex - 60;
    expect(wrong.hashes.get(settled)).toBe(host.hashes.get(settled) as number);
  });
});
