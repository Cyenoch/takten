import { expect, test } from "bun:test";
import { defineComponent, f32, i32, u32, type EntityId } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createRng } from "@takten/math";

import { ByteReader, ByteWriter, MalformedMessage } from "./bytes";
import {
  defineNetMessage,
  hostWorld,
  joinWorld,
  MemoryNetwork,
  Networked,
  replicate,
  replicationPlugin,
  SPECTATOR_WELCOME,
  type MemoryNetworkOptions,
  type Transport,
  type WorldClient,
  type WorldHostOptions,
  type WorldJoinOptions,
} from "./index";
import { readHello, writeHello } from "./protocol";
import { Replication } from "./replicationPlugin";

const Place = defineComponent("Place", { x: f32(0), y: f32(0), angle: f32(0) });
const Health = defineComponent("Health", { hp: i32(100) });
const Hit = defineNetMessage("Hit", { target: u32(0), damage: i32(0) });
const Aim = defineNetMessage("Aim", { count: u32(0) }, { reliable: false });

const BAD = { latency: 50, jitter: 30, loss: 0.15, reorder: 0.1, duplicate: 0.05, seed: 9 };

const buildWorld = () =>
  buildTestApp(
    createApp({ stepRate: 60, seed: 1 }).use(
      replicationPlugin({
        version: "test",
        components: [
          replicate(Place, { interpolate: { x: "linear", y: "linear", angle: "angle" } }),
          replicate(Health, { isValid: ({ hp }) => hp <= 100 }),
        ],
        messages: [Hit, Aim],
      }),
    ),
  );

function setup(
  conditions: MemoryNetworkOptions,
  clients = 2,
  options: Partial<WorldHostOptions> = {},
  joinOptions: Partial<WorldJoinOptions> = {},
) {
  const network = new MemoryNetwork(conditions);
  const clock = { now: () => network.now };
  const hostApp = buildWorld();
  const traffic = { toClients: 0 };
  const inner = network.host();
  const transport: Transport = {
    lossy: inner.lossy,
    send(peer, bytes, reliable) {
      traffic.toClients += bytes.length;
      return inner.send(peer, bytes, reliable);
    },
    waitingBytes: (peer) => inner.waitingBytes(peer),
    disconnect: (peer, reason) => inner.disconnect(peer, reason),
    onEvent: (listener) => inner.onEvent(listener),
    close: (reason) => inner.close(reason),
  };
  const host = hostWorld(hostApp, { transport, clock, ...options });
  const spawned: number[] = [];
  const join = (transport: Transport = network.join()) => {
    const app = buildWorld();
    const onSpawn = (_eid: EntityId, kind: number) => void spawned.push(kind);
    // Every page counts from the moment it was opened.
    const offset = others.length * 300_000;
    const ownClock = { now: () => network.now + offset };
    const session = joinWorld(app, { transport, clock: ownClock, onSpawn, ...joinOptions });
    others.push({ app, session });
    return others.at(-1) as (typeof others)[0];
  };
  const others: { app: App; session: WorldClient }[] = [];
  for (let i = 0; i < clients; i++) join();
  const run = (seconds: number, each: () => void = () => {}) => {
    for (let i = 0; i < seconds * 60; i++) {
      network.advance(1000 / 60);
      each();
      for (const app of [hostApp, ...others.map((o) => o.app)]) app.frame(1 / 60);
    }
  };
  const spawn = (x: number, options?: { owner?: number; kind?: number }) => {
    const eid = hostApp.world.spawn();
    hostApp.world.add(eid, Place, { x });
    hostApp.world.add(eid, Health);
    return { eid, id: host.share(eid, options) };
  };
  return { network, hostApp, host, others, run, spawn, spawned, traffic, transport };
}

/** All shared entities of a World, by the id that is the same everywhere. */
function contents({ world }: App) {
  const found: Record<number, unknown> = {};
  world.query(Networked).each((eid) => {
    const { id, owner, kind } = world.get(eid, Networked);
    found[id] = { owner, kind, place: world.get(eid, Place), health: world.get(eid, Health) };
  });
  return found;
}

const local = (client: { app: App; session: WorldClient }, id: number) => {
  const eid = client.session.entity(id);
  if (eid === undefined) throw new Error(`entity ${id} did not arrive`);
  return eid;
};

test("on a bad network every machine ends up with the same entities", () => {
  const { hostApp, host, others, run, spawn, spawned } = setup(BAD);
  run(1);
  expect(host.players.map((p) => p.player)).toEqual([0, 1, 2]);
  const random = createRng(4);
  const alive: EntityId[] = [];
  for (let i = 0; i < 60; i++) alive.push(spawn(i, { kind: i }).eid);
  run(10, () => {
    const at = Math.floor(random() * alive.length);
    const eid = alive[at] as EntityId;
    if (random() < 0.05) {
      hostApp.world.destroyImmediate(eid);
      alive.splice(at, 1);
    } else {
      hostApp.world.set(eid, Place, { x: random() * 800, angle: random() * 3 });
      hostApp.world.set(eid, Health, { hp: Math.floor(random() * 100) });
    }
  });
  run(2);
  expect(alive.length).toBeLessThan(50);
  expect(Object.keys(contents(hostApp))).toHaveLength(alive.length);
  for (const { app } of others) expect(contents(app)).toEqual(contents(hostApp));
  expect(new Set(spawned).size).toBe(60);
});

test("on a bad network a player has exactly what is visible to them, complete", () => {
  // By player, entity index and phase: what each of them may see keeps changing.
  let phase = 0;
  const index = new Map<EntityId, number>();
  const sees = (eid: EntityId, player: number) =>
    ((index.get(eid) as number) * 7 + phase * player) % 5 < 2;
  const { hostApp, host, others, run, spawn } = setup(BAD, 2, { isVisible: sees });
  run(1);
  const random = createRng(8);
  const alive: EntityId[] = [];
  for (let i = 0; i < 60; i++) {
    const { eid } = spawn(i);
    index.set(eid, i);
    alive.push(eid);
  }
  run(20, () => {
    const at = Math.floor(random() * alive.length);
    const eid = alive[at] as EntityId;
    if (random() < 0.02) {
      hostApp.world.destroyImmediate(eid);
      alive.splice(at, 1);
      return;
    }
    if (random() < 0.1) phase++;
    // One of them changes hands faster than anybody hears of it.
    const passed = random() < 0.5 ? (alive[0] as EntityId) : eid;
    if (random() < 0.4) host.setOwner(passed, Math.floor(random() * 3));
    else if (hostApp.world.get(eid, Networked).owner === 0) {
      hostApp.world.set(eid, Place, { x: random() * 800 });
      if (hostApp.world.has(eid, Health)) {
        hostApp.world.set(eid, Health, { hp: Math.floor(random() * 100) });
      }
    }
  });
  run(3);
  const all = contents(hostApp) as Record<number, { owner: number }>;
  for (const { app, session } of others) {
    const player = session.player as number;
    const visible = Object.entries(all).filter(
      ([id, { owner }]) => owner === player || sees(host.entity(Number(id)) as EntityId, player),
    );
    expect(visible.length).toBeGreaterThan(5);
    expect(visible.length).toBeLessThan(alive.length);
    expect(contents(app)).toEqual(Object.fromEntries(visible));
  }
});

test("500 moving entities, of which 50 are near each player, cost a fifth of the traffic", () => {
  const play = (range: number) => {
    // Set below: the position of a player's view.
    const views = [0, 0, 0];
    const { hostApp, others, run, spawn, traffic } = setup({ latency: 30, lossy: false }, 2, {
      isVisible: (eid, player, had) =>
        Math.abs(hostApp.world.getField(eid, Place, "x") - (views[player] as number)) <
        range + (had ? 20 : 0),
    });
    const spawned = Array.from({ length: 500 }, (_, i) => spawn(i * 20));
    views[1] = 500;
    views[2] = 9000;
    run(2);
    traffic.toClients = 0;
    let turn = 0;
    run(5, () => {
      turn += 0.1;
      for (const { eid } of spawned) hostApp.world.set(eid, Place, { angle: turn % 3 });
    });
    const bytes = traffic.toClients;
    const { app, session } = others[0] as (typeof others)[0];
    const count = Object.keys(contents(app)).length;
    // The player walks to where they have never been.
    views[1] = 5000;
    run(1);
    const { id } = spawned[250] as (typeof spawned)[0];
    const there = session.entity(id);
    expect(there && app.world.get(there, Health).hp).toBe(100);
    expect(there && app.world.get(there, Place).x).toBe(5000);
    return { bytes, count };
  };
  const everything = play(Infinity);
  const near = play(500);
  expect(everything.count).toBe(500);
  expect(near.count).toBeGreaterThanOrEqual(49);
  expect(near.count).toBeLessThanOrEqual(53);
  expect(near.bytes).toBeLessThan(everything.bytes * 0.2);
});

test("unreliable messages may be missing, but never come twice or after a newer one", () => {
  const { host, others, run } = setup(BAD);
  run(1);
  const [a] = others as [(typeof others)[0]];
  const atHost: number[] = [];
  const atClient: number[] = [];
  host.onMessage(Aim, ({ count }) => atHost.push(count));
  a.session.onMessage(Aim, ({ count }) => atClient.push(count));
  let count = 0;
  run(5, () => {
    count++;
    a.session.send(Aim, { count });
    host.send(Aim, { count }, a.session.player);
  });
  run(1);
  for (const received of [atHost, atClient]) {
    expect(received).toEqual([...new Set(received)].sort((x, y) => x - y));
    expect(received.length).toBeGreaterThan(count * 0.3);
    expect(received.length).toBeLessThan(count * 0.95);
  }
});

test("the owner decides, the host passes it on, and ownership can move", () => {
  const { hostApp, host, others, run, spawn } = setup(BAD);
  run(1);
  const [a, b] = others as [(typeof others)[0], (typeof others)[0]];
  const owner = a.session.player as number;
  const { eid, id } = spawn(10, { owner });
  run(1);
  const own = local(a, id);
  for (let i = 0; i < 60; i++) run(1 / 60, () => a.app.world.set(own, Place, { x: 100 + i }));
  // Neither the host nor another player can move it.
  hostApp.world.set(eid, Health, { hp: 1 });
  b.app.world.set(local(b, id), Health, { hp: 2 });
  run(1);
  expect(a.app.world.get(own, Place).x).toBe(159);
  expect(a.app.world.get(own, Health).hp).toBe(100);
  expect(hostApp.world.get(eid, Place).x).toBe(159);
  expect(b.app.world.get(local(b, id), Place).x).toBe(159);

  host.setOwner(eid, b.session.player as number);
  run(1);
  b.app.world.set(local(b, id), Place, { x: 7 });
  a.app.world.set(own, Place, { x: 8 });
  run(1);
  expect(hostApp.world.get(eid, Place).x).toBe(7);

  b.session.close();
  run(1);
  expect(hostApp.world.get(eid, Networked).owner).toBe(0);
});

test("an entity handed from one player to another rests where the first left it, on every machine", () => {
  const { hostApp, host, others, run, spawn } = setup({ latency: 30 });
  run(1);
  const [a, b] = others as [(typeof others)[0], (typeof others)[0]];
  const { eid, id } = spawn(0, { owner: a.session.player as number });
  run(1);
  run(1, () => {
    const place = a.app.world.get(local(a, id), Place);
    a.app.world.set(local(a, id), Place, { x: place.x + 5 });
  });
  host.setOwner(eid, b.session.player as number);
  run(2);
  const { x } = a.app.world.get(local(a, id), Place);
  expect(hostApp.world.get(eid, Place).x).toBe(x);
  expect(b.app.world.get(local(b, id), Place).x).toBe(x);
});

test("a moving entity changes hands without a jump, also between machines whose clocks differ", () => {
  const { hostApp, host, others, run, spawn } = setup({ latency: 30 });
  run(1);
  const [a, b] = others as [(typeof others)[0], (typeof others)[0]];
  const { eid, id } = spawn(0, { owner: a.session.player as number });
  run(1);
  let x = 0;
  let largest = 0;
  const before = new Map<App, number>();
  const move = (owner?: { app: App; session: WorldClient }) => {
    x += 2;
    if (owner) owner.app.world.set(local(owner, id), Place, { x });
    else hostApp.world.set(eid, Place, { x });
    for (const { app, at } of [
      { app: hostApp, at: eid },
      { app: a.app, at: local(a, id) },
      { app: b.app, at: local(b, id) },
    ]) {
      const now = app.world.get(at, Place).x;
      largest = Math.max(largest, Math.abs(now - (before.get(app) ?? now)));
      before.set(app, now);
    }
  };
  run(2, () => move(a));
  expect(x - hostApp.world.get(eid, Place).x).toBeLessThan(30);
  host.setOwner(eid, b.session.player as number);
  // Until the news arrives, the old owner still moves it, and nobody listens.
  run(0.2, () => move(a));
  run(2, () => move(b));
  expect(x - hostApp.world.get(eid, Place).x).toBeLessThan(30);
  host.setOwner(eid, 0);
  run(2, () => move());
  expect(x - a.app.world.get(local(a, id), Place).x).toBeLessThan(30);
  // 130 ms of movement at the most, where somebody takes over ahead of what was shown.
  expect(largest).toBeLessThan(40);
});

test("an entity jumps where it is told to, and moves everywhere else", () => {
  const { hostApp, host, others, run, spawn } = setup({ latency: 30, loss: 0.2, seed: 3 }, 1);
  const { eid, id } = spawn(0);
  run(1);
  const viewer = others[0] as (typeof others)[0];
  const seen = new Set<number>();
  const look = () => seen.add(Math.round(viewer.app.world.get(local(viewer, id), Place).x));
  hostApp.world.set(eid, Place, { x: 900 });
  host.jump(eid);
  run(1, look);
  expect([...seen]).toEqual([0, 900]);
  hostApp.world.set(eid, Place, { x: 0 });
  run(1, look);
  expect(seen.size).toBeGreaterThan(3);
});

test("more entities than one packet can list all arrive, also when all of them move", () => {
  const { hostApp, others, run, spawn } = setup({ latency: 30, lossy: false }, 1);
  const all = Array.from({ length: 400 }, () => spawn(0));
  let x = 0;
  const move = () => {
    x++;
    for (const { eid } of all) hostApp.world.set(eid, Place, { x });
  };
  run(3, move);
  const late = spawn(5);
  run(2, move);
  const { app, session } = others[0] as (typeof others)[0];
  expect(Object.keys(contents(app))).toHaveLength(401);
  expect(session.entity(late.id)).toBeDefined();
});

test("a client accepts from the host what a player may not claim", () => {
  const { hostApp, others, run, spawn } = setup({ latency: 30 }, 1);
  const { eid, id } = spawn(0);
  run(1);
  const client = others[0] as (typeof others)[0];
  hostApp.world.set(eid, Health, { hp: 500 });
  run(1);
  expect(client.app.world.get(local(client, id), Health).hp).toBe(500);
  hostApp.world.remove(eid, Health);
  run(1);
  expect(client.app.world.has(local(client, id), Health)).toBe(false);
});

test("a player cannot take a component off their entity", () => {
  const { hostApp, others, run, spawn } = setup({ latency: 30 }, 1);
  run(1);
  const cheat = others[0] as (typeof others)[0];
  const { eid, id } = spawn(0, { owner: cheat.session.player as number });
  run(1);
  cheat.app.world.remove(local(cheat, id), Health);
  run(1);
  expect(cheat.session.reason).toContain("it removed Health");
  expect(hostApp.world.get(eid, Health).hp).toBe(100);
});

test("hundreds of messages per second arrive in order, and too many are an error where they are sent", () => {
  const { host, others, run } = setup(BAD, 1);
  run(1);
  const { session } = others[0] as (typeof others)[0];
  const received: number[] = [];
  session.onMessage(Hit, ({ target }) => received.push(target));
  let sent = 0;
  run(30, () => {
    for (let i = 0; i < 10; i++) host.send(Hit, { target: sent++, damage: 1 });
  });
  run(1);
  expect(received).toEqual(Array.from({ length: sent }, (_, i) => i));
  expect(() => {
    for (let i = 0; i < 20_000; i++) host.send(Hit, { target: 0, damage: 1 });
  }).toThrow('more than 1000 messages per second to one machine, the last one "Hit"');
});

test("a number that cannot be sent is an error on the machine that has it", () => {
  const { hostApp, run, spawn } = setup({ latency: 30 }, 1);
  const { eid } = spawn(0);
  run(1);
  hostApp.world.set(eid, Place, { x: NaN });
  expect(() => run(1)).toThrow(`entity ${eid}: Place.x is NaN`);
});

test("a client that never answers is removed, and one that says nothing yet is left alone", () => {
  const { host, hostApp, network, run } = setup({ latency: 20 }, 0);
  const { fingerprint } = hostApp.get(Replication);
  const raw = (client: string) => {
    const transport = network.join();
    const end = { transport, reason: undefined as string | undefined };
    transport.onEvent((event) => {
      if (event.type === "close") end.reason = event.reason;
    });
    const hello = () => {
      const w = new ByteWriter();
      writeHello(w, { fingerprint, client, spectator: false });
      transport.send(0, w.bytes(), true);
    };
    return { ...end, end, hello };
  };
  const quiet = raw("quiet");
  const deaf = raw("");
  run(0.1);
  deaf.hello();
  run(0.1);
  expect(quiet.end.reason).toBeUndefined();
  expect(host.players).toHaveLength(2);
  let packet = 0;
  run(7, () => {
    // An empty state that acknowledges nothing.
    const w = new ByteWriter().u8(3).u32(0).u32(0).u32(0).u16(0xffff).u8(20);
    deaf.transport.send(0, w.u32(++packet).u32(0).u32(0).u8(0).bytes(), true);
  });
  expect(deaf.end.reason).toBe("ignores what it is sent");
});

test("a claim reaches the machine of the one who is hit, exactly once", () => {
  const { hostApp, host, others, run, spawn } = setup(BAD);
  run(1);
  const [shooter, victim] = others as [(typeof others)[0], (typeof others)[0]];
  const { id } = spawn(0, { owner: victim.session.player as number });
  run(1);
  host.onMessage(Hit, (hit) => {
    const eid = host.entity(hit.target);
    if (eid !== undefined) host.send(Hit, hit, hostApp.world.get(eid, Networked).owner);
  });
  const from: number[] = [];
  victim.session.onMessage(Hit, ({ target, damage }, sender) => {
    from.push(sender);
    const eid = local(victim, target);
    const { hp } = victim.app.world.get(eid, Health);
    victim.app.world.set(eid, Health, { hp: hp - damage });
  });
  for (let i = 0; i < 5; i++) shooter.session.send(Hit, { target: id, damage: 10 });
  run(2);
  expect(from).toEqual([0, 0, 0, 0, 0]);
  expect(shooter.app.world.get(local(shooter, id), Health).hp).toBe(50);
});

for (const [rate, loss] of [
  [20, 0.05],
  [10, 0],
] as const) {
  test(`others see an even movement at ${rate} updates per second and ${loss * 100}% loss`, () => {
    const { hostApp, others, run, spawn } = setup({ latency: 30, loss, seed: 3 }, 1, { rate });
    const { eid, id } = spawn(0);
    run(1);
    const viewer = others[0] as (typeof others)[0];
    const moves: number[] = [];
    let x = 0;
    let before = 0;
    run(20, () => {
      x += 4;
      hostApp.world.set(eid, Place, { x });
      const now = viewer.app.world.get(local(viewer, id), Place).x;
      moves.push(now - before);
      before = now;
    });
    const steady = moves.slice(120);
    expect(Math.min(...steady)).toBeGreaterThan(2);
    expect(Math.max(...steady)).toBeLessThan(7);
  });
}

test("others see an even movement, and turns go the short way", () => {
  const { hostApp, others, run, spawn } = setup({ latency: 40, jitter: 15 }, 1);
  const { eid, id } = spawn(0);
  run(1);
  const viewer = others[0] as (typeof others)[0];
  const seen = local(viewer, id);
  const moves: number[] = [];
  let before = 0;
  let x = 0;
  const angles: number[] = [];
  run(3, () => {
    x += 4;
    hostApp.world.set(eid, Place, { x, angle: x % 8 === 0 ? 3.1 : -3.1 });
    const place = viewer.app.world.get(seen, Place);
    moves.push(place.x - before);
    before = place.x;
    angles.push(place.angle);
  });
  const steady = moves.slice(60);
  expect(Math.min(...steady)).toBeGreaterThan(1);
  expect(Math.max(...steady)).toBeLessThan(8);
  // 40 ms on the way, 130 ms of interpolation delay and up to one update.
  expect((x - before) / 4).toBeLessThan(20);
  // From 3.1 to -3.1 it never passes 0.
  expect(Math.min(...angles.slice(60).map(Math.abs))).toBeGreaterThan(3);
  // After a turn across the back, others have exactly the owner's angle.
  hostApp.world.set(eid, Place, { angle: 3.1 });
  run(1);
  hostApp.world.set(eid, Place, { angle: -3.1 });
  run(1);
  expect(viewer.app.world.get(seen, Place).angle).toBe(hostApp.world.get(eid, Place).angle);
});

test("a player who sends an impossible value is removed, and the rest play on", () => {
  const { hostApp, host, others, run, spawn } = setup({ latency: 20 });
  run(1);
  const [cheat, honest] = others as [(typeof others)[0], (typeof others)[0]];
  const { eid, id } = spawn(0, { owner: cheat.session.player as number });
  run(1);
  cheat.app.world.set(local(cheat, id), Health, { hp: 100_000 });
  run(1);
  expect(cheat.session.reason).toContain("an impossible Health");
  expect(hostApp.world.get(eid, Health).hp).toBe(100);
  expect(honest.session.status).toBe("playing");
  expect(host.players).toHaveLength(2);
});

test("damaged messages crash neither side", () => {
  const random = createRng(21);
  const wire = (inner: Transport): Transport => ({
    lossy: inner.lossy,
    send(peer, bytes, reliable) {
      const out = bytes.slice();
      if (random() < 0.05) out[Math.floor(random() * out.length)] = Math.floor(random() * 256);
      return inner.send(
        peer,
        random() < 0.02 ? out.slice(0, random() * out.length) : out,
        reliable,
      );
    },
    waitingBytes: (peer) => inner.waitingBytes(peer),
    disconnect: (peer, reason) => inner.disconnect(peer, reason),
    onEvent: (listener) => inner.onEvent(listener),
    close: (reason) => inner.close(reason),
  });
  const network = new MemoryNetwork({ latency: 20 });
  const clock = { now: () => network.now };
  const hostApp = buildWorld();
  const host = hostWorld(hostApp, { transport: wire(network.host()), clock });
  const app = buildWorld();
  const client = joinWorld(app, { transport: wire(network.join()), clock });
  let losses = 0;
  client.onEvent((event) => event.type === "lost" && losses++);
  const eids = Array.from({ length: 10 }, () => {
    const eid = hostApp.world.spawn();
    hostApp.world.add(eid, Place);
    host.share(eid);
    return eid;
  });
  for (let i = 0; i < 6000; i++) {
    network.advance(1000 / 60);
    for (const eid of eids) hostApp.world.set(eid, Place, { x: i });
    for (const a of [hostApp, app]) a.frame(1 / 60);
    if (client.status === "lost") client.reconnect(wire(network.join()));
  }
  expect(losses).toBeGreaterThan(5);
});

test("ByteWriter.u64 and ByteReader.u64 round-trip little-endian bounds 0n..MAX_UINT64 and reject invalid values", () => {
  const MAX_U64 = 18446744073709551615n;
  const cases = [0n, 1n, 0x0102030405060708n, 9007199254740993n, 9223372036854775807n, MAX_U64];
  const w = new ByteWriter();
  for (const v of cases) w.u64(v);
  const bytes = w.bytes();
  expect(bytes.length).toBe(cases.length * 8);
  // Little-endian check for 0x0102030405060708n at offset 16..23: LSB 0x08 first.
  expect([...bytes.subarray(16, 24)]).toEqual([0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01]);

  const r = new ByteReader(bytes);
  for (const expected of cases) {
    expect(r.u64()).toBe(expected);
  }
  r.end();

  expect(() => new ByteWriter().u64(-1n)).toThrow(RangeError);
  expect(() => new ByteWriter().u64(MAX_U64 + 1n)).toThrow(RangeError);
  expect(() => new ByteReader(new Uint8Array(7)).u64()).toThrow(MalformedMessage);
});

test("ClientWorld rejects welcome with fenceEpoch === 0n", () => {
  const network = new MemoryNetwork({ latency: 5, lossy: false });
  const clock = { now: () => network.now };
  const hostEnd = network.host();
  const clientApp = buildWorld();
  const client = joinWorld(clientApp, { transport: network.join(), clock, roomId: "room-zero" });

  let lostReason: string | undefined;
  client.onEvent((event) => {
    if (event.type === "lost") lostReason = event.reason;
  });

  hostEnd.onEvent((event) => {
    if (event.type === "message") {
      // Reply with invalid fenceEpoch = 0n.
      const welcome = new ByteWriter().u8(2).u8(1).u64(0n).text("inc-1");
      hostEnd.send(event.peer, welcome.bytes(), true);
    }
  });

  for (let i = 0; i < 10; i++) {
    network.advance(16);
    clientApp.frame(1 / 60);
  }

  expect(client.status).toBe("lost");
  expect(lostReason).toContain("fenceEpoch");
  expect(client.activeRoomFence).toBeUndefined();
});

test("HostWorld pending_handshake isolates unverified/stale/timeout/wrong-fingerprint peers from healthy player and promotes atomically on hello", () => {
  const network = new MemoryNetwork({ latency: 10, lossy: false });
  const clock = { now: () => network.now };
  const hostApp = buildWorld();
  const authByPeer = new Map<number, import("./index").PeerAuth>();
  const hostEvents: import("./index").WorldEvent[] = [];

  const host = hostWorld(hostApp, {
    transport: network.host(),
    clock,
    fenceEpoch: 5n,
    roomIncarnation: "inc-alpha",
    gracePeriodMs: 1000,
    resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
  });
  host.onEvent((event) => hostEvents.push(event));

  // 1. Healthy player Alice (gen=1) connects and owns an entity.
  const alice1App = buildWorld();
  const alice1Transport = network.join();
  authByPeer.set(alice1Transport.id, { playerId: "alice", role: "player", connectionGen: 1 });
  const alice1 = joinWorld(alice1App, {
    transport: alice1Transport,
    clock,
    roomId: "room-auth",
  });
  const alice1Events: import("./index").WorldEvent[] = [];
  alice1.onEvent((event) => alice1Events.push(event));

  const run = (frames: number, dtMs = 1000 / 60) => {
    for (let i = 0; i < frames; i++) {
      network.advance(dtMs);
      hostApp.frame(dtMs / 1000);
      alice1App.frame(dtMs / 1000);
    }
  };
  run(15);

  expect(alice1.status).toBe("playing");
  expect(alice1.player).toBe(1);
  expect(alice1.activeRoomFence).toEqual({
    roomId: "room-auth",
    fenceEpoch: 5n,
    roomIncarnation: "inc-alpha",
  });

  const ownedEid = hostApp.world.spawn();
  hostApp.world.add(ownedEid, Place, { x: 42 });
  hostApp.world.add(ownedEid, Health, { hp: 80 });
  const sharedId = host.share(ownedEid, { owner: 1 });
  run(10);

  // 2. Unauthorized peer and stale gen=1 peer rejected immediately at connect.
  const intruder = network.join();
  let intruderReason: string | undefined;
  intruder.onEvent((e) => {
    if (e.type === "close") intruderReason = e.reason;
  });
  const stale = network.join();
  authByPeer.set(stale.id, { playerId: "alice", role: "player", connectionGen: 1 });
  let staleReason: string | undefined;
  stale.onEvent((e) => {
    if (e.type === "close") staleReason = e.reason;
  });
  run(5);
  expect(intruderReason).toBe("unauthorized");
  expect(staleReason).toBe("stale connection generation");

  // 3. Higher-gen pending peers that misbehave (non-hello, wrong fingerprint, timeout) NEVER kick Alice1.
  const nonHello = network.join();
  authByPeer.set(nonHello.id, { playerId: "alice", role: "player", connectionGen: 2 });
  let nonHelloReason: string | undefined;
  nonHello.onEvent((e) => {
    if (e.type === "close") nonHelloReason = e.reason;
  });
  run(3);
  nonHello.send(0, Uint8Array.of(3, 0, 0), true); // WorldMessage.state before hello
  run(5);
  expect(nonHelloReason).toContain("did not introduce itself");
  expect(alice1.status).toBe("playing");
  expect(hostApp.world.get(ownedEid, Networked).owner).toBe(1);

  const wrongFp = network.join();
  authByPeer.set(wrongFp.id, { playerId: "alice", role: "player", connectionGen: 2 });
  let wrongFpReason: string | undefined;
  wrongFp.onEvent((e) => {
    if (e.type === "close") wrongFpReason = e.reason;
  });
  run(3);
  const badHello = new ByteWriter();
  writeHello(badHello, { fingerprint: "wrong/fp", client: "spoof", spectator: false });
  wrongFp.send(0, badHello.bytes(), true);
  run(5);
  expect(wrongFpReason).toContain("another version");
  expect(alice1.status).toBe("playing");

  // Timeout in pending_handshake (5s) also leaves Alice1 healthy and committedGen still 1.
  const silentPending = network.join();
  authByPeer.set(silentPending.id, { playerId: "alice", role: "player", connectionGen: 2 });
  let silentReason: string | undefined;
  silentPending.onEvent((e) => {
    if (e.type === "close") silentReason = e.reason;
  });
  run(330); // > 5.5s
  expect(silentReason).toBe("handshake timed out");
  expect(alice1.status).toBe("playing");
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(0);

  // 4. Legitimate gen=2 reconnect sends valid hello -> atomic promotion:
  //    - alice1 is disconnected with "connected again"
  //    - ownedEid keeps owner === 1 (NEVER reverts to 0) and ZERO fake leave events fire!
  const alice2App = buildWorld();
  const alice2Transport = network.join();
  authByPeer.set(alice2Transport.id, { playerId: "alice", role: "player", connectionGen: 2 });
  const alice2 = joinWorld(alice2App, {
    transport: alice2Transport,
    clock,
    roomId: "room-auth",
  });
  for (let i = 0; i < 20; i++) {
    network.advance(1000 / 60);
    hostApp.frame(1 / 60);
    alice1App.frame(1 / 60);
    alice2App.frame(1 / 60);
  }
  expect(alice1.status).toBe("lost");
  expect(alice1.reason).toBe("connected again");
  expect(alice2.status).toBe("playing");
  expect(alice2.player).toBe(1);
  expect(alice2.entity(sharedId)).toBeDefined();
  expect(hostApp.world.get(ownedEid, Networked).owner).toBe(1);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(0);

  // 5. Grace period double-guard: disconnect enters suspended, reconnect within grace keeps owner, expiry releases.
  alice2Transport.close("blip");
  for (let i = 0; i < 20; i++) {
    network.advance(1000 / 60);
    hostApp.frame(1 / 60);
  }
  expect(hostApp.world.get(ownedEid, Networked).owner).toBe(1);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(0);

  // Reconnect gen=3 within grace period (< 1000ms) cancels grace release.
  const alice3Transport = network.join();
  authByPeer.set(alice3Transport.id, { playerId: "alice", role: "player", connectionGen: 3 });
  alice2.reconnect(alice3Transport);
  for (let i = 0; i < 20; i++) {
    network.advance(1000 / 60);
    hostApp.frame(1 / 60);
    alice2App.frame(1 / 60);
  }
  expect(alice2.status).toBe("playing");
  expect(hostApp.world.get(ownedEid, Networked).owner).toBe(1);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(0);

  // Now disconnect and wait past 1000ms grace period -> releases to HOST and emits leave once.
  alice3Transport.close("quit");
  for (let i = 0; i < 80; i++) {
    network.advance(1000 / 60);
    hostApp.frame(1 / 60);
  }
  expect(hostApp.world.get(ownedEid, Networked).owner).toBe(0);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(1);
});

test("ClientWorld failover advances activeRoomFence, destroys stale replicas, rebuilds over multiple FLAG_HEADER frames, drops stale messages, and resets on leaveRoom", () => {
  // GS1 (epoch 1n, "gs1") with stale entity + 60 entities (exceeds 1100B lossy packet budget -> >= 2 frames)
  const net1 = new MemoryNetwork({ latency: 10, lossy: true });
  const clock1 = { now: () => net1.now };
  const gs1App = buildWorld();
  const gs1 = hostWorld(gs1App, {
    transport: net1.host(),
    clock: clock1,
    fenceEpoch: 1n,
    roomIncarnation: "gs1",
  });

  // Track raw listener on T1 so we can simulate a late in-flight frame after switchTransport.
  const t1Inner = net1.join();
  const t1Listeners = new Set<(event: import("./index").TransportEvent) => void>();
  let t1Closed = false;
  const t1: Transport = {
    lossy: t1Inner.lossy,
    send: (peer, bytes, reliable) => t1Inner.send(peer, bytes, reliable),
    waitingBytes: (peer) => t1Inner.waitingBytes(peer),
    disconnect: (peer, reason) => t1Inner.disconnect(peer, reason),
    onEvent(listener) {
      t1Listeners.add(listener);
      const unsub = t1Inner.onEvent(listener);
      return () => {
        t1Listeners.delete(listener);
        unsub();
      };
    },
    close(reason) {
      t1Closed = true;
      t1Inner.close(reason);
    },
  };

  const clientApp = buildWorld();
  const client = joinWorld(clientApp, { transport: t1, clock: clock1, roomId: "room-42" });
  const receivedHits: number[] = [];
  client.onMessage(Hit, ({ target }) => receivedHits.push(target));

  // Spawn stale entity only on GS1 (id = 1) + 59 shared entities (id = 2..60)
  const staleEid = gs1App.world.spawn();
  gs1App.world.add(staleEid, Place, { x: 999 });
  gs1App.world.add(staleEid, Health, { hp: 50 });
  const staleId = gs1.share(staleEid);
  expect(staleId).toBe(1);

  for (let i = 2; i <= 60; i++) {
    const eid = gs1App.world.spawn();
    gs1App.world.add(eid, Place, { x: i * 10 });
    gs1App.world.add(eid, Health, { hp: 100 });
    gs1.share(eid);
  }

  for (let i = 0; i < 60; i++) {
    net1.advance(1000 / 60);
    gs1App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("playing");
  expect(client.entity(staleId)).toBeDefined();
  expect(Object.keys(contents(clientApp))).toHaveLength(60);

  // Send reliable & unreliable messages on GS1 to advance newestMessage.
  gs1.send(Hit, { target: 1, damage: 5 });
  for (let i = 1; i <= 5; i++) gs1.send(Aim, { count: i });
  for (let i = 0; i < 15; i++) {
    net1.advance(1000 / 60);
    gs1App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(receivedHits).toEqual([1]);

  // GS2 takes over at fenceEpoch = 2n, roomIncarnation = "gs2" without staleId (only 60 new entities).
  const net2 = new MemoryNetwork({ latency: 10, lossy: true });
  const clock2 = { now: () => net2.now };
  const gs2App = buildWorld();
  const gs2 = hostWorld(gs2App, {
    transport: net2.host(),
    clock: clock2,
    fenceEpoch: 2n,
    roomIncarnation: "gs2",
  });
  for (let i = 0; i < 70; i++) {
    const eid = gs2App.world.spawn();
    gs2App.world.add(eid, Place, { x: 2000 + i });
    gs2App.world.add(eid, Health, { hp: 90 });
    gs2.share(eid);
  }
  // Reserve a stale listener handle before switch to simulate late T1 frame ignoring unsubscribe.
  const capturedListenersBeforeSwitch: ((event: import("./index").TransportEvent) => void)[] = [];
  for (const l of t1Listeners) capturedListenersBeforeSwitch.push(l);

  const t2Raw = net2.join();
  let statePacketsFromGs2 = 0;
  const t2: Transport = {
    lossy: t2Raw.lossy,
    send: (peer, bytes, reliable) => t2Raw.send(peer, bytes, reliable),
    waitingBytes: (peer) => t2Raw.waitingBytes(peer),
    disconnect: (peer, reason) => t2Raw.disconnect(peer, reason),
    onEvent(listener) {
      return t2Raw.onEvent((event) => {
        if (event.type === "message" && event.bytes[0] === 3) statePacketsFromGs2++;
        listener(event);
      });
    },
    close: (reason) => t2Raw.close(reason),
  };

  client.switchTransport(t2);
  // Advance until GS2 welcome promotes (before all state frames finish, or right through rebuild).
  let promoted = false;
  for (let i = 0; i < 10; i++) {
    net2.advance(1000 / 60);
    gs2App.frame(1 / 60);
    clientApp.frame(1 / 60);
    if (!promoted && client.activeRoomFence?.fenceEpoch === 2n) {
      promoted = true;
      expect(t1Closed).toBe(true);
      // Stale entity from GS1 MUST be gone immediately at welcome switch!
      expect(client.entity(staleId)).toBeUndefined();
      // Deliver late old-epoch message + state through captured stale T1 listener -> 0 effect!
      const staleMsg = new ByteWriter().u8(4).u8(0).u32(999).u32(77);
      for (const l of capturedListenersBeforeSwitch) {
        l({ type: "message", peer: 0, bytes: staleMsg.bytes() });
      }
      expect(receivedHits).toEqual([1]);
    }
  }
  expect(promoted).toBe(true);

  // Finish multi-frame FLAG_HEADER rebuild from GS2.
  for (let i = 0; i < 90; i++) {
    net2.advance(1000 / 60);
    gs2App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(statePacketsFromGs2).toBeGreaterThanOrEqual(2);
  expect(Object.keys(contents(clientApp))).toHaveLength(70);
  expect(clientApp.world.get(local({ app: clientApp, session: client }, 1), Place).x).toBe(2000);

  // New GS2 Aim messages starting at seq=1 work (newestMessage was reset!).
  const aims: number[] = [];
  client.onMessage(Aim, ({ count }) => aims.push(count));
  gs2.send(Aim, { count: 42 });
  for (let i = 0; i < 15; i++) {
    net2.advance(1000 / 60);
    gs2App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(aims).toEqual([42]);

  // Same-epoch different incarnation and lower epoch are rejected while activeRoomFence is held.
  t2Raw.close("drop");
  for (let i = 0; i < 5; i++) {
    net2.advance(1000 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("lost");
  expect(client.activeRoomFence?.fenceEpoch).toBe(2n);

  const staleHostNet = new MemoryNetwork({ latency: 5, lossy: false });
  const staleHostApp = buildWorld();
  hostWorld(staleHostApp, {
    transport: staleHostNet.host(),
    clock: { now: () => staleHostNet.now },
    fenceEpoch: 2n,
    roomIncarnation: "gs-other-split-brain",
  });
  client.reconnect(staleHostNet.join());
  for (let i = 0; i < 10; i++) {
    staleHostNet.advance(1000 / 60);
    staleHostApp.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("lost");
  expect(client.reason).toContain("fence");
  expect(client.activeRoomFence?.fenceEpoch).toBe(2n);

  // leaveRoom clears activeRoomFence so a fresh room (e.g. bundled restart at 1n) is accepted.
  client.leaveRoom();
  expect(client.activeRoomFence).toBeUndefined();
});

test("ClientWorld allows Bundled same-roomId rebuild e2 > e1, rejects lower epoch, and resets on new joinWorld", () => {
  const net1 = new MemoryNetwork({ latency: 5, lossy: false });
  const clock1 = { now: () => net1.now };
  const host1App = buildWorld();
  const host1 = hostWorld(host1App, {
    transport: net1.host(),
    clock: clock1,
    fenceEpoch: 1n,
    roomIncarnation: "inst-1",
  });
  const e1 = host1App.world.spawn();
  host1App.world.add(e1, Place, { x: 111 });
  host1App.world.add(e1, Health, { hp: 100 });
  host1.share(e1);

  const clientApp = buildWorld();
  const client = joinWorld(clientApp, {
    transport: net1.join(),
    clock: clock1,
    roomId: "reused-id",
  });
  for (let i = 0; i < 15; i++) {
    net1.advance(1000 / 60);
    host1App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("playing");
  expect(client.activeRoomFence).toEqual({
    roomId: "reused-id",
    fenceEpoch: 1n,
    roomIncarnation: "inst-1",
  });

  // Close room 1 and rebuild same roomId with monotonic e2 = 2n > e1 = 1n.
  host1.close("closed");
  for (let i = 0; i < 5; i++) {
    net1.advance(1000 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("lost");

  const net2 = new MemoryNetwork({ latency: 5, lossy: false });
  const clock2 = { now: () => net2.now };
  const host2App = buildWorld();
  const host2 = hostWorld(host2App, {
    transport: net2.host(),
    clock: clock2,
    fenceEpoch: 2n,
    roomIncarnation: "inst-2",
  });
  const e2 = host2App.world.spawn();
  host2App.world.add(e2, Place, { x: 222 });
  host2App.world.add(e2, Health, { hp: 75 });
  host2.share(e2);

  client.reconnect(net2.join());
  for (let i = 0; i < 15; i++) {
    net2.advance(1000 / 60);
    host2App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("playing");
  expect(client.activeRoomFence).toEqual({
    roomId: "reused-id",
    fenceEpoch: 2n,
    roomIncarnation: "inst-2",
  });
  expect(clientApp.world.get(local({ app: clientApp, session: client }, 1), Place).x).toBe(222);

  // Lower epoch (< 2n) is rejected on reconnect while fence is retained.
  host2.close("drop");
  for (let i = 0; i < 5; i++) {
    net2.advance(1000 / 60);
    clientApp.frame(1 / 60);
  }
  const netOld = new MemoryNetwork({ latency: 5, lossy: false });
  const oldApp = buildWorld();
  hostWorld(oldApp, {
    transport: netOld.host(),
    clock: { now: () => netOld.now },
    fenceEpoch: 1n,
    roomIncarnation: "inst-1",
  });
  client.reconnect(netOld.join());
  for (let i = 0; i < 10; i++) {
    netOld.advance(1000 / 60);
    oldApp.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("lost");
  expect(client.reason).toContain("stale room fence");

  // Brand-new joinWorld session starts with clean activeRoomFence (accepts epoch 1n after process restart).
  client.close();
  const freshApp = buildWorld();
  const netFresh = new MemoryNetwork({ latency: 5, lossy: false });
  const freshHostApp = buildWorld();
  hostWorld(freshHostApp, {
    transport: netFresh.host(),
    clock: { now: () => netFresh.now },
    fenceEpoch: 1n,
    roomIncarnation: "restarted-1",
  });
  const freshClient = joinWorld(freshApp, {
    transport: netFresh.join(),
    clock: { now: () => netFresh.now },
    roomId: "reused-id",
  });
  for (let i = 0; i < 15; i++) {
    netFresh.advance(1000 / 60);
    freshHostApp.frame(1 / 60);
    freshApp.frame(1 / 60);
  }
  expect(freshClient.status).toBe("playing");
  expect(freshClient.activeRoomFence?.fenceEpoch).toBe(1n);
});

test("dual-endpoint spectator protocol: visibility guard, 0xff welcome, interpolate(-1), u8(0) keepalive, and write blocking", () => {
  // 1. Configuring isVisible without isVisibleSpectator forbids maxSpectators > 0 and defaults maxSpectators = 0.
  {
    const net = new MemoryNetwork({ lossy: false });
    const clock = { now: () => net.now };
    expect(() =>
      hostWorld(buildWorld(), {
        transport: net.host(),
        clock,
        isVisible: () => true,
        maxSpectators: 2,
      }),
    ).toThrow("isVisibleSpectator");

    const safeHostApp = buildWorld();
    hostWorld(safeHostApp, {
      transport: new MemoryNetwork({ lossy: false }).host(),
      clock,
      isVisible: () => true,
    });
  }
  {
    const net = new MemoryNetwork({ lossy: false });
    const clock = { now: () => net.now };
    const hApp = buildWorld();
    hostWorld(hApp, { transport: net.host(), clock, isVisible: () => true });
    const specApp = buildWorld();
    const spec = joinWorld(specApp, { transport: net.join(), clock, spectator: true });
    for (let i = 0; i < 10; i++) {
      net.advance(1000 / 60);
      hApp.frame(1 / 60);
      specApp.frame(1 / 60);
    }
    expect(spec.status).toBe("lost");
    expect(spec.reason).toBe("there are enough spectators");
  }

  // 2. Full spectator lifecycle with fog-of-war visibility isolation, interpolation, keepalive, and write kicks.
  const net = new MemoryNetwork({ latency: 20, lossy: false });
  const clock = { now: () => net.now };
  const hostApp = buildWorld();
  const authByPeer = new Map<number, import("./index").PeerAuth>();
  const hiddenFromSpectator = new Set<EntityId>();
  const hostMessages: number[] = [];

  const host = hostWorld(hostApp, {
    transport: net.host(),
    clock,
    timeout: 1, // short 1s timeout to prove u8(0) keepalives keep spectator alive past timeout!
    maxPlayers: 4,
    maxSpectators: 2,
    resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
    isVisible: () => true,
    isVisibleSpectator: (eid) => !hiddenFromSpectator.has(eid),
  });
  host.onMessage(Hit, ({ target }) => hostMessages.push(target));

  // Connect 1 player and 1 spectator.
  const playerApp = buildWorld();
  const playerT = net.join();
  authByPeer.set(playerT.id, { playerId: "p1", role: "player", connectionGen: 1 });
  const player = joinWorld(playerApp, { transport: playerT, clock, roomId: "spec-room" });

  const specApp = buildWorld();
  const specT = net.join();
  authByPeer.set(specT.id, { playerId: "spec-1", role: "spectator", connectionGen: 1 });
  const specEvents: import("./index").WorldEvent[] = [];
  let sawWelcomeByte: number | undefined;
  const wrappedSpecT: Transport = {
    lossy: specT.lossy,
    send: (p, b, r) => specT.send(p, b, r),
    waitingBytes: (p) => specT.waitingBytes(p),
    disconnect: (p, r) => specT.disconnect(p, r),
    onEvent(listener) {
      return specT.onEvent((event) => {
        if (event.type === "message" && event.bytes[0] === 2) {
          sawWelcomeByte = event.bytes[1];
        }
        listener(event);
      });
    },
    close: (r) => specT.close(r),
  };
  const spec = joinWorld(specApp, {
    transport: wrappedSpecT,
    clock,
    spectator: true,
    roomId: "spec-room",
  });
  spec.onEvent((e) => specEvents.push(e));

  const run = (frames: number) => {
    for (let i = 0; i < frames; i++) {
      net.advance(1000 / 60);
      hostApp.frame(1 / 60);
      playerApp.frame(1 / 60);
      specApp.frame(1 / 60);
    }
  };
  run(20);

  expect(sawWelcomeByte).toBe(SPECTATOR_WELCOME);
  expect(spec.status).toBe("spectating");
  expect(spec.player).toBeUndefined();
  expect(specEvents).toContainEqual({ type: "spectating" });
  expect(host.players.map((p) => p.player)).toEqual([0, 1]);

  // Spawn 3 entities: host-visible, player-owned-visible, and secret-hidden-from-spectator.
  const hostVis = hostApp.world.spawn();
  hostApp.world.add(hostVis, Place, { x: 0 });
  hostApp.world.add(hostVis, Health);
  const hostVisId = host.share(hostVis);

  const playerVis = hostApp.world.spawn();
  hostApp.world.add(playerVis, Place, { x: 0 });
  hostApp.world.add(playerVis, Health);
  const playerVisId = host.share(playerVis, { owner: 1 });

  const secretEid = hostApp.world.spawn();
  hostApp.world.add(secretEid, Place, { x: 777 });
  hostApp.world.add(secretEid, Health);
  hiddenFromSpectator.add(secretEid);
  const secretId = host.share(secretEid);

  run(20);
  expect(player.entity(secretId)).toBeDefined();
  expect(spec.entity(secretId)).toBeUndefined();
  expect(spec.entity(hostVisId)).toBeDefined();
  expect(spec.entity(playerVisId)).toBeDefined();

  // Move both host-owned and player-owned entities continuously for 2.5s (> timeout = 1s!):
  // spectator stays alive via u8(0) keepalives AND smoothly interpolates both via interpolate(-1).
  const specHostPositions: number[] = [];
  const specPlayerPositions: number[] = [];
  let x = 0;
  for (let i = 0; i < 150; i++) {
    x += 4;
    hostApp.world.set(hostVis, Place, { x });
    playerApp.world.set(local({ app: playerApp, session: player }, playerVisId), Place, { x });
    run(1);
    specHostPositions.push(
      specApp.world.get(local({ app: specApp, session: spec }, hostVisId), Place).x,
    );
    specPlayerPositions.push(
      specApp.world.get(local({ app: specApp, session: spec }, playerVisId), Place).x,
    );
  }
  expect(spec.status).toBe("spectating");
  expect(specHostPositions.at(-1)).toBeGreaterThan(400);
  expect(specPlayerPositions.at(-1)).toBeGreaterThan(400);
  expect(new Set(specPlayerPositions.slice(40)).size).toBeGreaterThan(30);

  // Spectator client.send() is a silent no-op (does not reach host).
  spec.send(Hit, { target: 99, damage: 1 });
  run(10);
  expect(hostMessages).toEqual([]);

  // Rogue spectator sending WorldMessage.messages over raw wire is immediately kicked.
  const rogue1 = net.join();
  authByPeer.set(rogue1.id, { playerId: "rogue-1", role: "spectator", connectionGen: 1 });
  let rogue1Reason: string | undefined;
  rogue1.onEvent((e) => {
    if (e.type === "close") rogue1Reason = e.reason;
  });
  run(3);
  const rogueHello = new ByteWriter();
  writeHello(rogueHello, {
    fingerprint: hostApp.get(Replication).fingerprint,
    client: "rogue1",
    spectator: true,
  });
  rogue1.send(0, rogueHello.bytes(), true);
  run(5);
  rogue1.send(0, new ByteWriter().u8(4).u8(0).u32(1).u32(1).bytes(), true);
  run(5);
  expect(rogue1Reason).toContain("spectators cannot send messages");

  // Rogue spectator sending non-zero entity count tail in WorldMessage.state is immediately kicked.
  const rogue2 = net.join();
  authByPeer.set(rogue2.id, { playerId: "rogue-2", role: "spectator", connectionGen: 1 });
  let rogue2Reason: string | undefined;
  rogue2.onEvent((e) => {
    if (e.type === "close") rogue2Reason = e.reason;
  });
  run(3);
  rogue2.send(0, rogueHello.bytes(), true);
  run(5);
  const badState = new ByteWriter()
    .u8(3)
    .u32(0)
    .u32(0)
    .u32(0)
    .u16(0xffff)
    .u8(20)
    .u32(1)
    .u32(0)
    .u32(0)
    .u8(1); // non-zero entity count!
  rogue2.send(0, badState.bytes(), false);
  run(5);
  expect(rogue2Reason).toContain("spectators cannot send entities");
});

test("default clientId on independent ClientWorld instances uses unique high-entropy IDs and never collides", () => {
  const net = new MemoryNetwork({ latency: 5, lossy: false });
  const clock = { now: () => net.now };
  const hostApp = buildWorld();
  const hostInner = net.host();
  const seenHelloClients: string[] = [];
  const hostTransport: Transport = {
    lossy: hostInner.lossy,
    send: (p, b, r) => hostInner.send(p, b, r),
    waitingBytes: (p) => hostInner.waitingBytes(p),
    disconnect: (p, r) => hostInner.disconnect(p, r),
    onEvent(listener) {
      return hostInner.onEvent((event) => {
        if (event.type === "message" && event.bytes[0] === 1) {
          const r = new ByteReader(event.bytes);
          r.u8();
          const hello = readHello(r);
          if (typeof hello !== "string") seenHelloClients.push(hello.client);
        }
        listener(event);
      });
    },
    close: (r) => hostInner.close(r),
  };
  const host = hostWorld(hostApp, { transport: hostTransport, clock });

  const app1 = buildWorld();
  const c1 = joinWorld(app1, { transport: net.join(), clock });
  const app2 = buildWorld();
  const c2 = joinWorld(app2, { transport: net.join(), clock });

  for (let i = 0; i < 20; i++) {
    net.advance(1000 / 60);
    hostApp.frame(1 / 60);
    app1.frame(1 / 60);
    app2.frame(1 / 60);
  }

  expect(seenHelloClients).toHaveLength(2);
  expect(seenHelloClients[0]).not.toBe(seenHelloClients[1]);
  expect(seenHelloClients[0]).not.toMatch(/^client-\d+$/);
  expect(seenHelloClients[1]).not.toMatch(/^client-\d+$/);
  expect(c1.status).toBe("playing");
  expect(c2.status).toBe("playing");
  expect(c1.player).not.toBe(c2.player);
  expect(host.players.map((p) => p.player)).toEqual([0, 1, 2]);
});

test("HostWorld handles same playerId switching player <-> spectator without dual connections or slot/ownership leaks", () => {
  const net = new MemoryNetwork({ latency: 5, lossy: false });
  const clock = { now: () => net.now };
  const hostApp = buildWorld();
  const authByPeer = new Map<number, import("./index").PeerAuth>();
  const hostEvents: import("./index").WorldEvent[] = [];

  const host = hostWorld(hostApp, {
    transport: net.host(),
    clock,
    maxPlayers: 2, // HOST + 1 remote seat (seat 1)
    maxSpectators: 2,
    gracePeriodMs: 1000,
    resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
  });
  host.onEvent((e) => hostEvents.push(e));

  // 1. Alice joins as player (seat 1) and owns an entity.
  const alicePlayerApp = buildWorld();
  const tPlayer1 = net.join();
  authByPeer.set(tPlayer1.id, { playerId: "alice", role: "player", connectionGen: 1 });
  const alicePlayer = joinWorld(alicePlayerApp, {
    transport: tPlayer1,
    clock,
    roomId: "role-swap",
  });
  for (let i = 0; i < 15; i++) {
    net.advance(1000 / 60);
    hostApp.frame(1 / 60);
    alicePlayerApp.frame(1 / 60);
  }
  expect(alicePlayer.status).toBe("playing");
  expect(alicePlayer.player).toBe(1);

  const eid = hostApp.world.spawn();
  hostApp.world.add(eid, Place, { x: 10 });
  hostApp.world.add(eid, Health);
  host.share(eid, { owner: 1 });
  for (let i = 0; i < 5; i++) {
    net.advance(1000 / 60);
    hostApp.frame(1 / 60);
    alicePlayerApp.frame(1 / 60);
  }

  // 2. Alice switches player -> spectator (gen=2):
  //    old player peer MUST disconnect, seat 1 MUST be released (usable by Bob), ownership MUST revert to HOST.
  const aliceSpecApp = buildWorld();
  const tSpec = net.join();
  authByPeer.set(tSpec.id, { playerId: "alice", role: "spectator", connectionGen: 2 });
  const aliceSpec = joinWorld(aliceSpecApp, {
    transport: tSpec,
    clock,
    spectator: true,
    roomId: "role-swap",
  });
  for (let i = 0; i < 15; i++) {
    net.advance(1000 / 60);
    hostApp.frame(1 / 60);
    alicePlayerApp.frame(1 / 60);
    aliceSpecApp.frame(1 / 60);
  }

  expect(alicePlayer.status).toBe("lost");
  expect(aliceSpec.status).toBe("spectating");
  expect(hostApp.world.get(eid, Networked).owner).toBe(0);
  expect(host.players.map((p) => p.player)).toEqual([0]);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(1);

  // Seat 1 is now free for Bob even though maxPlayers = 2.
  const bobApp = buildWorld();
  const tBob = net.join();
  authByPeer.set(tBob.id, { playerId: "bob", role: "player", connectionGen: 1 });
  const bob = joinWorld(bobApp, { transport: tBob, clock, roomId: "role-swap" });
  for (let i = 0; i < 15; i++) {
    net.advance(1000 / 60);
    hostApp.frame(1 / 60);
    bobApp.frame(1 / 60);
  }
  expect(bob.status).toBe("playing");
  expect(bob.player).toBe(1);

  // Bob leaves so seat 1 frees again after grace period.
  tBob.close("bob left");
  for (let i = 0; i < 75; i++) {
    net.advance(1000 / 60);
    hostApp.frame(1 / 60);
  }
  expect(host.players.map((p) => p.player)).toEqual([0]);

  // 3. Alice switches spectator -> player (gen=3): old spectator connection MUST disconnect, single player active.
  const alicePlayer2App = buildWorld();
  const tPlayer2 = net.join();
  authByPeer.set(tPlayer2.id, { playerId: "alice", role: "player", connectionGen: 3 });
  const alicePlayer2 = joinWorld(alicePlayer2App, {
    transport: tPlayer2,
    clock,
    roomId: "role-swap",
  });
  for (let i = 0; i < 15; i++) {
    net.advance(1000 / 60);
    hostApp.frame(1 / 60);
    aliceSpecApp.frame(1 / 60);
    alicePlayer2App.frame(1 / 60);
  }
  expect(aliceSpec.status).toBe("lost");
  expect(alicePlayer2.status).toBe("playing");
  expect(alicePlayer2.player).toBe(1);
  expect(host.players.map((p) => p.player)).toEqual([0, 1]);
});

test("ClientWorld promoteConnection with synchronous snapshot-closing transport never emits false lost, and drop() invalidates token against late messages", () => {
  // Custom transport whose close() synchronously notifies a snapshot of ALL registered listeners,
  // ignoring unsubscribe() (like ServerWsTransport style), and can still replay late messages to snapshot.
  const makeSnapshotTransport = (inner: Transport) => {
    const listeners = new Set<(e: import("./index").TransportEvent) => void>();
    const snapshotOnClose: ((e: import("./index").TransportEvent) => void)[] = [];
    let closed = false;
    const wrapped: Transport = {
      lossy: inner.lossy,
      send: (p, b, r) => inner.send(p, b, r),
      waitingBytes: (p) => inner.waitingBytes(p),
      disconnect: (p, r) => inner.disconnect(p, r),
      onEvent(listener) {
        listeners.add(listener);
        snapshotOnClose.push(listener);
        const unsub = inner.onEvent((event) => {
          if (listeners.has(listener)) listener(event);
        });
        return () => {
          listeners.delete(listener);
          unsub();
        };
      },
      close(reason = "closed") {
        if (closed) return;
        closed = true;
        inner.close(reason);
        for (const listener of Array.from(snapshotOnClose)) {
          listener({ type: "close", reason });
        }
      },
    };
    return {
      transport: wrapped,
      replayLateToSnapshot(bytes: Uint8Array) {
        for (const listener of Array.from(snapshotOnClose)) {
          listener({ type: "message", peer: 0, bytes });
        }
      },
    };
  };

  const net1 = new MemoryNetwork({ latency: 5, lossy: false });
  const clock = { now: () => net1.now };
  const h1App = buildWorld();
  hostWorld(h1App, {
    transport: net1.host(),
    clock,
    fenceEpoch: 1n,
    roomIncarnation: "s1",
  });
  const t1Snap = makeSnapshotTransport(net1.join());

  const clientApp = buildWorld();
  const client = joinWorld(clientApp, {
    transport: t1Snap.transport,
    clock,
    roomId: "snap-room",
  });
  const events: import("./index").WorldEvent[] = [];
  client.onEvent((e) => events.push(e));
  const hitTargets: number[] = [];
  client.onMessage(Hit, ({ target }) => hitTargets.push(target));

  for (let i = 0; i < 15; i++) {
    net1.advance(1000 / 60);
    h1App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("playing");

  // Switch to GS2 (epoch 2n): synchronous snapshot close on T1 MUST NOT emit "lost"!
  const net2 = new MemoryNetwork({ latency: 5, lossy: false });
  const clock2 = { now: () => net2.now };
  const h2App = buildWorld();
  hostWorld(h2App, {
    transport: net2.host(),
    clock: clock2,
    fenceEpoch: 2n,
    roomIncarnation: "s2",
  });
  client.switchTransport(net2.join());
  for (let i = 0; i < 15; i++) {
    net2.advance(1000 / 60);
    h2App.frame(1 / 60);
    clientApp.frame(1 / 60);
  }
  expect(client.status).toBe("playing");
  expect(client.activeRoomFence?.fenceEpoch).toBe(2n);
  expect(events.filter((e) => e.type === "lost")).toHaveLength(0);

  // Also test drop(): after drop(), late message pushed to snapshot listener must not enter handle() or fire onMessage.
  const t2Snap = makeSnapshotTransport(net2.join());
  const c2App = buildWorld();
  const c2 = joinWorld(c2App, { transport: t2Snap.transport, clock: clock2, roomId: "drop-room" });
  const c2Hits: number[] = [];
  c2.onMessage(Hit, ({ target }) => c2Hits.push(target));
  for (let i = 0; i < 15; i++) {
    net2.advance(1000 / 60);
    h2App.frame(1 / 60);
    c2App.frame(1 / 60);
  }
  expect(c2.status).toBe("playing");
  t2Snap.transport.close("dropped");
  expect(c2.status).toBe("lost");
  const lateMsg = new ByteWriter().u8(4).u8(0).u32(123).u32(9).bytes();
  t2Snap.replayLateToSnapshot(lateMsg);
  expect(c2Hits).toEqual([]);
});

test("ClientWorld preserves roomId when switchTransport fails before welcome and derives roomId from activeRoomFence", () => {
  // 1. joinWorld with activeRoomFence and no explicit roomId uses activeRoomFence.roomId.
  const net = new MemoryNetwork({ latency: 5, lossy: false });
  const clock = { now: () => net.now };
  const hApp = buildWorld();
  hostWorld(hApp, {
    transport: net.host(),
    clock,
    fenceEpoch: 2n,
    roomIncarnation: "other-inc",
  });
  const cApp = buildWorld();
  const c = joinWorld(cApp, {
    transport: net.join(),
    clock,
    activeRoomFence: { roomId: "pinned-room", fenceEpoch: 3n, roomIncarnation: "pinned-inc" },
  });
  for (let i = 0; i < 10; i++) {
    net.advance(1000 / 60);
    hApp.frame(1 / 60);
    cApp.frame(1 / 60);
  }
  expect(c.status).toBe("lost");
  expect(c.reason).toContain("stale room fence");
  expect(c.activeRoomFence).toEqual({
    roomId: "pinned-room",
    fenceEpoch: 3n,
    roomIncarnation: "pinned-inc",
  });

  // Explicit conflicting roomId + activeRoomFence.roomId throws.
  expect(() =>
    joinWorld(buildWorld(), {
      transport: net.join(),
      clock,
      roomId: "wrong",
      activeRoomFence: { roomId: "pinned-room", fenceEpoch: 3n, roomIncarnation: "pinned-inc" },
    }),
  ).toThrow("roomId");

  // 2. Failed switchTransport with a new roomId does not pollute active this.roomId.
  const netA = new MemoryNetwork({ latency: 5, lossy: false });
  const clockA = { now: () => netA.now };
  const hAApp = buildWorld();
  hostWorld(hAApp, {
    transport: netA.host(),
    clock: clockA,
    fenceEpoch: 5n,
    roomIncarnation: "incA",
  });
  const cAApp = buildWorld();
  const cA = joinWorld(cAApp, { transport: netA.join(), clock: clockA, roomId: "room-A" });
  for (let i = 0; i < 15; i++) {
    netA.advance(1000 / 60);
    hAApp.frame(1 / 60);
    cAApp.frame(1 / 60);
  }
  expect(cA.activeRoomFence?.roomId).toBe("room-A");

  const netBad = new MemoryNetwork({ latency: 5, lossy: false });
  const tBad = netBad.host(); // raw dead/closing transport
  cA.switchTransport(tBad, { roomId: "room-B" });
  tBad.close("unreachable");
  netBad.advance(20);
  expect(cA.activeRoomFence?.roomId).toBe("room-A");

  // Subsequent stale reconnect on room-A is STILL blocked because roomId stayed "room-A".
  tBad.close("done");
  const netStaleA = new MemoryNetwork({ latency: 5, lossy: false });
  const hStaleApp = buildWorld();
  hostWorld(hStaleApp, {
    transport: netStaleA.host(),
    clock: { now: () => netStaleA.now },
    fenceEpoch: 4n,
    roomIncarnation: "incA-old",
  });
  cA.switchTransport(netStaleA.join());
  for (let i = 0; i < 10; i++) {
    netStaleA.advance(1000 / 60);
    hStaleApp.frame(1 / 60);
    cAApp.frame(1 / 60);
  }
  expect(cA.activeRoomFence).toEqual({ roomId: "room-A", fenceEpoch: 5n, roomIncarnation: "incA" });
});

test("ClientWorld dropPending while joining keeps primary transport intact without premature or duplicate lost events", () => {
  const net1 = new MemoryNetwork({ latency: 50, lossy: false });
  const clock1 = { now: () => net1.now };
  const h1App = buildWorld();
  hostWorld(h1App, {
    transport: net1.host(),
    clock: clock1,
    fenceEpoch: 1n,
    roomIncarnation: "r1",
  });

  const cApp = buildWorld();
  const c = joinWorld(cApp, { transport: net1.join(), clock: clock1, roomId: "r1" });
  const events: import("./index").WorldEvent[] = [];
  c.onEvent((e) => events.push(e));
  expect(c.status).toBe("joining");

  // While still joining on t1, start a switchTransport(t2) that immediately fails.
  const net2 = new MemoryNetwork({ latency: 5, lossy: false });
  net2.host();
  const t2 = net2.join();
  c.switchTransport(t2);
  t2.close("t2 failed");
  net2.advance(20);

  // Must remain "joining" on t1 with 0 "lost" events, and t1 completes normally!
  expect(c.status).toBe("joining");
  expect(events.filter((e) => e.type === "lost")).toHaveLength(0);

  for (let i = 0; i < 20; i++) {
    net1.advance(1000 / 60);
    h1App.frame(1 / 60);
    cApp.frame(1 / 60);
  }
  expect(c.status).toBe("playing");
  expect(events.filter((e) => e.type === "lost")).toHaveLength(0);

  // When already "lost", a failed switchTransport must NOT emit a duplicate "lost" event.
  c.close();
  const c2App = buildWorld();
  const net3 = new MemoryNetwork({ latency: 5, lossy: false });
  net3.host();
  const t3 = net3.join();
  const c2 = joinWorld(c2App, { transport: t3, clock: { now: () => net3.now } });
  const c2Events: import("./index").WorldEvent[] = [];
  c2.onEvent((e) => c2Events.push(e));
  t3.close("initial drop");
  net3.advance(20);
  expect(c2.status).toBe("lost");
  expect(c2Events.filter((e) => e.type === "lost")).toHaveLength(1);

  const t4 = net3.join();
  c2.switchTransport(t4);
  t4.close("second drop");
  net3.advance(20);
  expect(c2.status).toBe("lost");
  expect(c2Events.filter((e) => e.type === "lost")).toHaveLength(1);
});

test("HostWorld validates negative and NaN maxSpectators even when isVisible is set without isVisibleSpectator", () => {
  const net = new MemoryNetwork({ lossy: false });
  const clock = { now: () => net.now };
  expect(() =>
    hostWorld(buildWorld(), {
      transport: net.host(),
      clock,
      isVisible: () => true,
      maxSpectators: -1,
    }),
  ).toThrow("maxSpectators");
  expect(() =>
    hostWorld(buildWorld(), {
      transport: new MemoryNetwork({ lossy: false }).host(),
      clock,
      isVisible: () => true,
      maxSpectators: Number.NaN,
    }),
  ).toThrow("maxSpectators");
});

test("minigame fallback without crypto or performance avoids client-0-1 and prevents connected-again kicks", () => {
  const g = globalThis as {
    crypto?: unknown;
    performance?: unknown;
    wx?: { getPerformance?: () => { now: () => number } };
  };
  const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const origPerfDesc = Object.getOwnPropertyDescriptor(globalThis, "performance");
  const origWxDesc = Object.getOwnPropertyDescriptor(globalThis, "wx");

  try {
    Object.defineProperty(globalThis, "crypto", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "performance", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    let wxNow = 1234.567;
    Object.defineProperty(globalThis, "wx", {
      value: { getPerformance: () => ({ now: () => wxNow }) },
      configurable: true,
      writable: true,
    });

    const net = new MemoryNetwork({ latency: 5, lossy: false });
    const hostInner = net.host();
    const seenClients: string[] = [];
    const hostTransport: Transport = {
      lossy: hostInner.lossy,
      send: (p, b, r) => hostInner.send(p, b, r),
      waitingBytes: (p) => hostInner.waitingBytes(p),
      disconnect: (p, r) => hostInner.disconnect(p, r),
      onEvent(listener) {
        return hostInner.onEvent((event) => {
          if (event.type === "message" && event.bytes[0] === 1) {
            const r = new ByteReader(event.bytes);
            r.u8();
            const hello = readHello(r);
            if (typeof hello !== "string") seenClients.push(hello.client);
          }
          listener(event);
        });
      },
      close: (r) => hostInner.close(r),
    };
    const hostApp = buildWorld();
    const host = hostWorld(hostApp, { transport: hostTransport, clock: { now: () => net.now } });

    const app1 = buildWorld();
    const c1 = joinWorld(app1, { transport: net.join(), clock: { now: () => net.now + 10 } });

    // Simulate a second independent minigame client with different wx.getPerformance / clock readings.
    wxNow = 9876.543;
    const app2 = buildWorld();
    const c2 = joinWorld(app2, { transport: net.join(), clock: { now: () => net.now + 200 } });

    for (let i = 0; i < 20; i++) {
      net.advance(1000 / 60);
      hostApp.frame(1 / 60);
      app1.frame(1 / 60);
      app2.frame(1 / 60);
    }

    expect(seenClients).toHaveLength(2);
    expect(seenClients[0]).not.toBe("client-0-1");
    expect(seenClients[1]).not.toBe("client-0-1");
    expect(seenClients[0]).not.toBe(seenClients[1]);
    expect(seenClients[0]).toContain(Math.trunc(1234.567 * 1000).toString(36));
    expect(seenClients[1]).toContain(Math.trunc(9876.543 * 1000).toString(36));
    expect(c1.status).toBe("playing");
    expect(c2.status).toBe("playing");
    expect(host.players.map((p) => p.player)).toEqual([0, 1, 2]);
  } finally {
    if (origCryptoDesc) Object.defineProperty(globalThis, "crypto", origCryptoDesc);
    else delete g.crypto;
    if (origPerfDesc) Object.defineProperty(globalThis, "performance", origPerfDesc);
    else delete g.performance;
    if (origWxDesc) Object.defineProperty(globalThis, "wx", origWxDesc);
    else delete g.wx;
  }
});

test("HostWorld.releaseSeat guards HOST (0) / invalid / vacant seats and releases occupied, grace, and pending seats for reuse", () => {
  const net = new MemoryNetwork({ latency: 5, lossy: false });
  const clock = { now: () => net.now };
  const hostApp = buildWorld();
  const authByPeer = new Map<number, import("./index").PeerAuth>();
  const hostEvents: import("./index").WorldEvent[] = [];

  // maxPlayers = 2 -> HOST (0) + 1 remote player seat (1).
  const host = hostWorld(hostApp, {
    transport: net.host(),
    clock,
    maxPlayers: 2,
    maxSpectators: 0,
    gracePeriodMs: 1000,
    resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
  });
  host.onEvent((event) => hostEvents.push(event));

  // Invalid, HOST=0, out-of-range, and vacant seats safely return false without disrupting host state.
  expect(host.releaseSeat(0)).toBe(false);
  expect(host.releaseSeat(-1)).toBe(false);
  expect(host.releaseSeat(1.5)).toBe(false);
  expect(host.releaseSeat(2)).toBe(false);
  expect(host.releaseSeat(1)).toBe(false);
  expect(host.players.map((p) => p.player)).toEqual([0]);

  const run = (frames: number, ...apps: App[]) => {
    for (let i = 0; i < frames; i++) {
      net.advance(1000 / 60);
      hostApp.frame(1 / 60);
      for (const app of apps) app.frame(1 / 60);
    }
  };

  // 1. Occupied seat eviction via releaseSeat(1): disconnects peer, returns owned entities to HOST, frees seat 1.
  const aliceApp = buildWorld();
  const tAlice = net.join();
  authByPeer.set(tAlice.id, { playerId: "alice", role: "player", seat: 1, connectionGen: 1 });
  const alice = joinWorld(aliceApp, { transport: tAlice, clock, roomId: "release-seat" });
  run(15, aliceApp);
  expect(alice.status).toBe("playing");
  expect(alice.player).toBe(1);

  const eid1 = hostApp.world.spawn();
  hostApp.world.add(eid1, Place, { x: 10 });
  hostApp.world.add(eid1, Health, { hp: 90 });
  host.share(eid1, { owner: 1 });
  run(5, aliceApp);

  expect(host.releaseSeat(1, "evicted")).toBe(true);
  expect(host.releaseSeat(1)).toBe(false);
  run(5, aliceApp);
  expect(alice.status).toBe("lost");
  expect(hostApp.world.get(eid1, Networked).owner).toBe(0);
  expect(host.players.map((p) => p.player)).toEqual([0]);
  expect(hostEvents.filter((e) => e.type === "leave")).toEqual([
    { type: "leave", player: 1, reason: "evicted" },
  ]);

  // 2. Grace-reserved seat release: Bob joins seat 1, disconnects into grace, newcomer Carol is blocked until releaseSeat(1).
  const bobApp = buildWorld();
  const tBob = net.join();
  authByPeer.set(tBob.id, { playerId: "bob", role: "player", seat: 1, connectionGen: 1 });
  const bob = joinWorld(bobApp, { transport: tBob, clock, roomId: "release-seat" });
  run(15, bobApp);
  expect(bob.status).toBe("playing");
  expect(bob.player).toBe(1);

  const eid2 = hostApp.world.spawn();
  hostApp.world.add(eid2, Place, { x: 20 });
  hostApp.world.add(eid2, Health, { hp: 75 });
  host.share(eid2, { owner: 1 });
  run(5, bobApp);

  tBob.close("network drop");
  run(5);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(1);

  const carolBlockedApp = buildWorld();
  const tCarolBlocked = net.join();
  authByPeer.set(tCarolBlocked.id, { playerId: "carol", role: "player", connectionGen: 1 });
  const carolBlocked = joinWorld(carolBlockedApp, {
    transport: tCarolBlocked,
    clock,
    roomId: "release-seat",
  });
  run(15, carolBlockedApp);
  expect(carolBlocked.status).toBe("lost");
  expect(carolBlocked.reason).toBe("the game is full");

  // Explicit releaseSeat(1) clears Bob's grace reservation and returns eid2 to HOST immediately.
  expect(host.releaseSeat(1)).toBe(true);
  expect(host.releaseSeat(1)).toBe(false);
  expect(hostApp.world.get(eid2, Networked).owner).toBe(0);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(2);

  // Carol can now claim seat 1; later passing Bob's old grace window must NOT emit a duplicate leave.
  const carolApp = buildWorld();
  const tCarol = net.join();
  authByPeer.set(tCarol.id, { playerId: "carol", role: "player", connectionGen: 2 });
  const carol = joinWorld(carolApp, { transport: tCarol, clock, roomId: "release-seat" });
  run(75, carolApp); // > 1000ms past Bob's disconnect
  expect(carol.status).toBe("playing");
  expect(carol.player).toBe(1);
  expect(host.players.map((p) => p.player)).toEqual([0, 1]);
  expect(hostEvents.filter((e) => e.type === "leave")).toHaveLength(2);

  // 3. Pending-handshake seat eviction: Dave connects without sending hello, releaseSeat(1) disconnects him cleanly.
  expect(host.releaseSeat(1, "rotating")).toBe(true);
  const tDave = net.join();
  authByPeer.set(tDave.id, { playerId: "dave", role: "player", seat: 1, connectionGen: 1 });
  let daveCloseReason: string | undefined;
  tDave.onEvent((event) => {
    if (event.type === "close") daveCloseReason = event.reason;
  });
  run(2);
  expect(host.releaseSeat(1, "pending evicted")).toBe(true);
  run(2);
  expect(daveCloseReason).toBe("pending evicted");
  expect(host.releaseSeat(1)).toBe(false);
});

test("HostWorld.releaseSeat evicts seatless pendingHandshakes, blocks stale gen retry, emits explicit reason on suspended slots, and rejects conflicting connect seats", () => {
  const net = new MemoryNetwork({ latency: 5, lossy: false });
  const clock = { now: () => net.now };
  const hostApp = buildWorld();
  const authByPeer = new Map<number, import("./index").PeerAuth>();
  const hostEvents: import("./index").WorldEvent[] = [];

  const host = hostWorld(hostApp, {
    transport: net.host(),
    clock,
    maxPlayers: 2, // HOST (0) + seat 1
    maxSpectators: 0,
    gracePeriodMs: 1000,
    resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
  });
  host.onEvent((event) => hostEvents.push(event));

  const run = (frames: number, ...apps: App[]) => {
    for (let i = 0; i < frames; i++) {
      net.advance(1000 / 60);
      hostApp.frame(1 / 60);
      for (const app of apps) app.frame(1 / 60);
    }
  };

  // 1. Alice joins seat 1 with seat: undefined; opens a second seatless pending connection peer2 (gen=2).
  const alice1App = buildWorld();
  const tAlice1 = net.join();
  authByPeer.set(tAlice1.id, { playerId: "alice", role: "player", connectionGen: 1 });
  const alice1 = joinWorld(alice1App, { transport: tAlice1, clock, roomId: "seatless-evict" });
  run(15, alice1App);
  expect(alice1.status).toBe("playing");
  expect(alice1.player).toBe(1);

  const tPeer2 = net.join();
  authByPeer.set(tPeer2.id, { playerId: "alice", role: "player", connectionGen: 2 });
  let peer2CloseReason: string | undefined;
  tPeer2.onEvent((event) => {
    if (event.type === "close") peer2CloseReason = event.reason;
  });
  run(2); // tPeer2 connect delivered, awaiting hello in pendingHandshakes.

  // releaseSeat(1, "evicted") must evict BOTH alice1 and seatless tPeer2, and bump committedGenByPlayer to >= 2.
  expect(host.releaseSeat(1, "evicted")).toBe(true);
  run(2, alice1App);
  expect(alice1.status).toBe("lost");
  expect(peer2CloseReason).toBe("evicted");

  // Sending hello on tPeer2 or retrying with connectionGen=2 cannot reclaim seat 1.
  const lateHello = new ByteWriter();
  writeHello(lateHello, {
    fingerprint: hostApp.get(Replication).fingerprint,
    client: "alice",
    spectator: false,
  });
  tPeer2.send(0, lateHello.bytes(), true);
  run(3);
  expect(host.players.map((p) => p.player)).toEqual([0]);

  const tRetryGen2 = net.join();
  authByPeer.set(tRetryGen2.id, { playerId: "alice", role: "player", connectionGen: 2 });
  let retryCloseReason: string | undefined;
  tRetryGen2.onEvent((event) => {
    if (event.type === "close") retryCloseReason = event.reason;
  });
  run(2);
  expect(retryCloseReason).toBe("stale connection generation");

  // 2. Grace-suspended slot released via releaseSeat(1, "evicted") emits "leave" with explicit "evicted" reason.
  const bobApp = buildWorld();
  const tBob = net.join();
  authByPeer.set(tBob.id, { playerId: "bob", role: "player", seat: 1, connectionGen: 1 });
  const bob = joinWorld(bobApp, { transport: tBob, clock, roomId: "seatless-evict" });
  run(15, bobApp);
  expect(bob.status).toBe("playing");

  tBob.close("network drop");
  run(3);
  expect(host.releaseSeat(1, "evicted")).toBe(true);
  const leaves = hostEvents.filter((e) => e.type === "leave");
  expect(leaves.at(-1)).toEqual({ type: "leave", player: 1, reason: "evicted" });

  // 3. Conflicting resolved.seat in connect is rejected immediately before entering pendingHandshakes.
  const tCarol = net.join();
  authByPeer.set(tCarol.id, { playerId: "carol", role: "player", seat: 1, connectionGen: 1 });
  run(1); // Carol sits in pendingHandshakes on seat 1 (not yet promoted).

  const tMallory = net.join();
  authByPeer.set(tMallory.id, { playerId: "mallory", role: "player", seat: 1, connectionGen: 1 });
  let malloryCloseReason: string | undefined;
  tMallory.onEvent((event) => {
    if (event.type === "close") malloryCloseReason = event.reason;
  });
  run(2);
  expect(malloryCloseReason).toBe("seat is taken by another player");
});

test("declined introductions and removals stay due and reliable failure retires the peer", () => {
  const r = setup({ lossy: false }, 1);
  r.run(0.2);
  const client = r.others[0]!.session;
  const send = r.transport.send;
  let decline = true;
  const packets: number[] = [];
  r.transport.send = (peer, bytes, reliable) => {
    if (bytes[0] === 3)
      packets.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(16, true));
    if (decline) return "dropped";
    return send(peer, bytes, reliable);
  };
  const actor = r.spawn(8);
  r.run(0.2);
  expect(client.entity(actor.id)).toBeUndefined();
  expect(packets.length).toBeGreaterThan(1);
  expect(new Set(packets).size).toBe(1);
  decline = false;
  r.run(0.1);
  expect(client.entity(actor.id)).toBeDefined();
  decline = true;
  r.hostApp.world.destroyImmediate(actor.eid);
  r.run(0.2);
  expect(client.entity(actor.id)).toBeDefined();
  decline = false;
  r.run(0.1);
  expect(client.entity(actor.id)).toBeUndefined();
  decline = true;
  r.host.send(Hit, { target: 1, damage: 2 });
  r.run(0.1);
  expect(client.status).toBe("lost");
  expect(client.reason).toContain("reliable");
});

test("a replacement must match the authorized seat, role and exact ticket before promotion", () => {
  const r = setup(
    { lossy: false },
    1,
    { fenceEpoch: 1n, roomIncarnation: "one" },
    { roomId: "room" },
  );
  r.run(0.2);
  const client = r.others[0]!.session;
  const active = client.activeRoomFence!;
  const attempts = [
    { seat: 2 },
    { role: "spectator" as const },
    { fenceEpoch: 3n },
    { roomIncarnation: "stale" },
    {},
    {},
  ];
  for (const [i, override] of attempts.entries()) {
    const network = new MemoryNetwork({ lossy: false });
    const app = buildWorld();
    const expected = {
      roomId: "room",
      fenceEpoch: 2n,
      roomIncarnation: "two",
      seat: 1,
      role: "player" as const,
    };
    const host = hostWorld(app, {
      transport: network.host(),
      clock: { now: () => network.now },
      fenceEpoch: 2n,
      roomIncarnation: "two",
    });
    client.switchTransport(network.join(), {
      roomId: "room",
      expectedRoom: { ...expected, ...override },
    });
    network.advance(0);
    expect(client.status).toBe("playing");
    expect(client.player).toBe(1);
    expect(client.activeRoomFence).toEqual(
      i < 4 ? active : { roomId: "room", fenceEpoch: 2n, roomIncarnation: "two" },
    );
    expect(host.players.length).toBe(i < 4 ? 1 : 2);
  }
  client.leaveRoom();
  expect(client.activeRoomFence).toBeUndefined();
});

test("a synchronous candidate close during Hello cannot disconnect the active host", () => {
  const r = setup({ lossy: false }, 1);
  r.run(0.2);
  const client = r.others[0]!.session;
  const active = client.activeRoomFence;
  let listener: Parameters<Transport["onEvent"]>[0] | undefined;
  const candidate: Transport = {
    lossy: false,
    waitingBytes: () => undefined,
    send() {
      listener?.({ type: "close", reason: "candidate failed" });
      return "closed";
    },
    onEvent(fn) {
      listener = fn;
      fn({ type: "connect", peer: 0 });
      return () => {
        listener = undefined;
      };
    },
    disconnect() {},
    close() {},
  };
  client.switchTransport(candidate);
  expect(listener).toBeUndefined();
  expect(client.status).toBe("playing");
  expect(client.activeRoomFence).toBe(active);
  const actor = r.spawn(12);
  r.run(0.2);
  expect(client.entity(actor.id)).toBeDefined();
});

test("a peer may acknowledge the current state synchronously inside send", () => {
  const r = setup({ lossy: false }, 1);
  const client = r.others[0]!;
  const send = r.transport.send;
  let echoed = false;
  let acknowledged = 0;
  r.transport.onEvent((event) => {
    if (event.type === "message" && event.bytes[0] === 3)
      acknowledged = new DataView(event.bytes.buffer, event.bytes.byteOffset).getUint32(20, true);
  });
  r.transport.send = (peer, bytes, reliable) => {
    const result = send(peer, bytes, reliable);
    if (!echoed && bytes[0] === 3) {
      echoed = true;
      r.network.advance(0);
      client.app.frame(1 / 60);
      r.network.advance(0);
      const packet = new DataView(bytes.buffer, bytes.byteOffset).getUint32(16, true);
      expect(acknowledged).toBe(packet);
    }
    return result;
  };
  const actor = r.spawn(7);
  r.run(0.2);
  expect(echoed).toBe(true);
  expect(client.session.status).toBe("playing");
  expect(client.session.entity(actor.id)).toBeDefined();
});
