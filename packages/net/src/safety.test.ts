import { describe, expect, test } from "bun:test";
import { createRng } from "@takten/math";

import { ByteWriter } from "./bytes";
import {
  joinGame,
  MemoryNetwork,
  Net,
  readSeats,
  type HostSession,
  type Transport,
  type TransportEvent,
} from "./index";
import {
  inputBudget,
  MAX_MESSAGE_BYTES,
  Message,
  packZeros,
  writeEntries,
  writeHello,
  writeState,
} from "./protocol";
import { InputStream } from "./stream";
import {
  Avatar,
  Body,
  buildGame,
  firstDifference,
  Party,
  type Machine,
  type MachineOptions,
} from "./testGame";
import { runScopedSync } from "./testing";

/** A client that speaks the protocol by hand. */
function attacker(party: Party, net: MachineOptions["net"] = {}) {
  const transport = party.network.join();
  const received: { type: number; bytes: Uint8Array }[] = [];
  const state: { reason: string | undefined } = { reason: undefined };
  transport.onEvent((event: TransportEvent) => {
    if (event.type === "message") {
      received.push({ type: event.bytes[0] as number, bytes: event.bytes.slice() });
    }
    if (event.type === "close") state.reason = event.reason;
  });
  const send = (bytes: Uint8Array, reliable = true) => transport.send(0, bytes, reliable);
  const signal = (type: number) => send(Uint8Array.of(type));
  let confirmed = 0;
  /** Confirms the parts of the state that have arrived. */
  const confirm = () => {
    const parts = received.filter((m) => m.type === Message.stateChunk);
    const arrived = parts.reduce((sum, m) => sum + m.bytes.length - 1, 0);
    if (arrived === confirmed) return;
    confirmed = arrived;
    send(new ByteWriter().u8(Message.arrived).u32(arrived).bytes());
  };
  /** Says nothing but that it has all input before `step`. */
  const alive = (step = 0) => {
    const w = new ByteWriter().u8(Message.input).u32(0).u32(0).u32(0).u16(0xffff);
    for (let i = 0; i < 4; i++) w.u32(step);
    send(w.u8(0).bytes());
  };
  const hello = () => {
    const { fingerprint } = buildGame({ net }).app.get(Net);
    const w = new ByteWriter();
    writeHello(w, { fingerprint, client: "attacker", spectator: false });
    send(w.bytes());
  };
  return {
    state,
    received,
    send,
    signal,
    confirm,
    alive,
    hello,
    /** Like an honest client up to the point where its input counts. Returns its seat and first step. */
    join() {
      hello();
      for (let i = 0; i < 25; i++) {
        party.run(0.02);
        confirm();
      }
      signal(Message.ready);
      party.run(0.5);
      const start = received.find((m) => m.type === Message.start);
      const welcome = received.find((m) => m.type === Message.welcome);
      if (!start || !welcome) throw new Error("the host did not let the attacker play");
      return {
        seat: welcome.bytes[1] as number,
        from: new DataView(start.bytes.buffer).getUint32(1, true),
      };
    },
    input(seat: number, from: number, runs: readonly (readonly number[])[], acks = 0) {
      const w = new ByteWriter().u8(Message.input).u32(from).u32(0).u32(0).u16(0xffff);
      for (let i = 0; i < 4; i++) w.u32(acks);
      w.u8(1).u8(seat).u32(from).u8(runs.length);
      for (const run of runs) w.raw(Uint8Array.from(run));
      send(w.bytes());
    },
  };
}

const IDLE = [1, 1, 1, 1, 0];

/** The host and an honest client go on as if nothing had happened. */
function expectUnharmed(party: Party) {
  const [host, client] = party.machines as [(typeof party.machines)[0], (typeof party.machines)[0]];
  const { stepIndex } = host.app;
  party.run(3);
  expect(host.app.stepIndex).toBeGreaterThan(stepIndex + 150);
  expect(client.session.seat).toBe(1);
  const settled = host.app.stepIndex - 60;
  expect(firstDifference(host, client, settled)).toBeUndefined();
  expect(client.hashes.get(settled)).toBe(host.hashes.get(settled) as number);
}

function partyWithAttacker(net: MachineOptions["net"] = {}) {
  const party = new Party({ latency: 20 });
  party.host({ net });
  party.join({ net });
  party.run(1);
  return { party, attack: attacker(party, net) };
}

describe("a client that breaks the rules is disconnected with the reason", () => {
  const cases: [string, (a: ReturnType<typeof attacker>) => void, string][] = [
    [
      "speaks before introducing itself",
      (a) => a.signal(Message.ready),
      "did not introduce itself",
    ],
    ["sends an empty message", (a) => a.send(new Uint8Array(0)), "too short"],
    ["sends a huge message", (a) => a.send(new Uint8Array(100_000)), "too large"],
    [
      "sends an unknown message",
      (a) => {
        a.join();
        a.signal(77);
      },
      "unknown message 77",
    ],
    [
      "sends input for someone else's seat",
      (a) => a.input(1, a.join().from, [IDLE]),
      "input for seat 1",
    ],
    [
      "sends input for a seat that does not exist",
      (a) => a.input(200, a.join().from, [IDLE]),
      "200",
    ],
    [
      "sends input that no player can produce",
      (a) => {
        const { seat, from } = a.join();
        a.input(seat, from, [[1, 1, 9, 1, 0]]);
      },
      "no player can produce",
    ],
    [
      "sends more input than a message may hold",
      (a) => {
        const { seat, from } = a.join();
        a.input(seat, from, [[255, ...IDLE.slice(1)]]);
      },
      "too much input",
    ],
    [
      "floods",
      (a) => {
        a.join();
        for (let i = 0; i < 6000; i++) a.alive();
      },
      "too many messages",
    ],
    [
      "asks for the state again and again",
      (a) => {
        a.join();
        const w = new ByteWriter().u8(Message.diverged).u32(10);
        for (let i = 0; i < 8; i++) a.send(w.bytes());
      },
      "a state is on its way",
    ],
    ["makes everyone wait for its input", (a) => void a.join(), "its input did not arrive"],
    ["says nothing at all", () => {}, "timed out"],
  ];
  for (const [what, act, reason] of cases) {
    test(what, () => {
      const { party, attack } = partyWithAttacker();
      act(attack);
      const keepAlive = reason.startsWith("its input");
      for (let i = 0; i < 70 && attack.state.reason === undefined; i++) {
        if (keepAlive) attack.alive(1e6);
        party.run(0.1);
      }
      expect(attack.state.reason).toContain(reason);
      expectUnharmed(party);
    });
  }
});

test("a client that hands out its input one step at a time is removed", () => {
  const { party, attack } = partyWithAttacker();
  const { seat, from } = attack.join();
  for (let i = 0; i < 40 && attack.state.reason === undefined; i++) {
    attack.input(seat, from + i, [IDLE], 1e6);
    party.run(0.4);
  }
  expect(attack.state.reason).toContain("its input did not arrive");
  expectUnharmed(party);
});

test("a client that never starts to play does not keep its seat", () => {
  const { party, attack } = partyWithAttacker({ maxCatchUp: 10 });
  attack.hello();
  for (let i = 0; i < 24 && attack.state.reason === undefined; i++) {
    attack.confirm();
    attack.alive(1e6);
    party.run(0.5);
  }
  expect(attack.state.reason).toBe("took too long to catch up");
  expectUnharmed(party);
});

test("a client that stops confirming the state does not keep its seat", () => {
  const { party, attack } = partyWithAttacker();
  attack.hello();
  for (let i = 0; i < 12 && attack.state.reason === undefined; i++) {
    attack.alive();
    party.run(0.5);
  }
  expect(attack.state.reason).toBe("stopped receiving the game");
  expectUnharmed(party);
});

test("a kicked player stops within half a second, and the next one in the seat starts anew", () => {
  const { party, attack } = partyWithAttacker();
  const [host] = party.machines as [Machine<HostSession>];
  const { seat, from } = attack.join();
  for (let i = 0; i < 5; i++) attack.input(seat, from + i * 60, [[60, 1, 2, 1, 0]]);
  party.run(0.3);
  const seats = readSeats(host.app);
  const changes: [string, number][] = [];
  host.app.onAfterStep(() => {
    if (seats.joined(seat)) changes.push(["joined", host.app.stepIndex]);
    if (seats.left(seat)) changes.push(["left", host.app.stepIndex]);
  });
  const kickedAt = host.app.stepIndex;
  host.session.kick(seat, "cheating");
  // Takes the seat nobody had yet.
  party.join();
  const next = party.join();
  party.run(3);
  expect(next.session.seat).toBe(seat);
  expect(changes.map(([what]) => what)).toEqual(["left", "joined"]);
  expect((changes[0] as [string, number])[1]).toBeLessThan(kickedAt + 35);
  expectUnharmed(party);
});

test("input that has piled up fits into one message, and no seat is left out", () => {
  const random = createRng(1);
  const streams = Array.from({ length: 16 }, () => {
    const stream = new InputStream(1024, 600);
    for (let i = 0; i < 60; i++) {
      stream.push(Uint8Array.from({ length: 1025 }, (_, at) => (at ? random() * 256 : 1)));
    }
    return stream;
  });
  const w = new ByteWriter();
  streams.forEach((stream, seat) => {
    const end = writeEntries(w, seat, stream, 0, 60, inputBudget(w, 16 - seat));
    expect(end).toBeGreaterThan(0);
  });
  expect(w.length).toBeLessThan(MAX_MESSAGE_BYTES);
});

test("a message that turns out invalid at its end has no effect at all", () => {
  const { party, attack } = partyWithAttacker();
  const { seat, from } = attack.join();
  const [host] = party.machines as [(typeof party.machines)[0]];
  const moved: number[] = [];
  host.app.onAfterStep(() =>
    host.app.world.query(Avatar, Body).each((eid) => {
      if (host.app.world.get(eid, Avatar).seat === seat) {
        moved.push(host.app.world.get(eid, Body).vx);
      }
    }),
  );
  // Valid input to the right, then input that no player can produce.
  attack.input(seat, from, [
    [10, 1, 2, 1, 0],
    [1, 1, 9, 1, 0],
  ]);
  party.run(1);
  expect(attack.state.reason).toContain("no player can produce");
  expect(moved.filter((vx) => vx !== 0)).toEqual([]);
});

test("a state that does not load leaves the client's World as it was", () => {
  const network = new MemoryNetwork();
  const hostEnd = network.host();
  const { app } = buildGame({ crowd: 20 });
  const client = runScopedSync(
    joinGame(app, { transport: network.join(), clock: { now: () => network.now } }),
  );
  network.advance(1);
  const before = app.world.stateHash();
  const other = buildGame({ crowd: 20 }).app;
  other.stepN(5);
  const bytes = other.world.snapshot();
  const send = (w: ByteWriter) => hostEnd.send(1, w.bytes(), true);
  send(new ByteWriter().u8(Message.welcome).u8(1));
  const packed = packZeros(bytes, new ByteWriter());
  const w = new ByteWriter();
  // The host says step 9, but the state is that of step 5.
  writeState(w, {
    step: 9,
    hash: other.world.stateHash(),
    stateBytes: bytes.length,
    packedBytes: packed.length,
    previous: [0, 1, 2, 3].map(() => new Uint8Array(4)),
  });
  send(w);
  send(new ByteWriter().u8(Message.stateChunk).raw(packed));
  network.advance(1);
  expect(client.reason).toContain("the state does not load");
  expect(app.world.stateHash()).toBe(before);
});

test("input far in the future is not kept", () => {
  const { party, attack } = partyWithAttacker();
  const { seat, from } = attack.join();
  for (let i = 0; i < 40; i++) attack.input(seat, from + i * 64, [[64, ...IDLE.slice(1)]]);
  party.run(0.5);
  attack.alive();
  party.run(1);
  expectUnharmed(party);
});

test("random and damaged messages crash neither the host nor a client", () => {
  const random = createRng(11);
  const damage = (bytes: Uint8Array) => {
    const out = bytes.slice(0, random() < 0.3 ? Math.floor(random() * bytes.length) : undefined);
    for (let i = 0; i < 3 && out.length > 0; i++) {
      out[Math.floor(random() * out.length)] = Math.floor(random() * 256);
    }
    return out;
  };
  /** Damages some of what goes through. */
  const unreliableWire = (inner: Transport): Transport => ({
    lossy: inner.lossy,
    send: (peer, bytes, reliable) =>
      inner.send(peer, random() < 0.02 ? damage(bytes) : bytes, reliable),
    waitingBytes: (peer) => inner.waitingBytes(peer),
    disconnect: (peer, reason) => inner.disconnect(peer, reason),
    onEvent: (listener) => inner.onEvent(listener),
    close: (reason) => inner.close(reason),
  });
  const party = new Party({ latency: 20 });
  const host = party.host({}, { transport: unreliableWire(party.network.host()) });
  let disconnects = 0;
  const clients = [0, 1].map(() => {
    const client = party.join({}, { transport: unreliableWire(party.network.join()) });
    client.session.onEvent((event) => {
      if (event.type === "lost") disconnects++;
    });
    return client;
  });
  for (let i = 0; i < 300; i++) {
    party.run(0.2);
    for (const { session } of clients) {
      if (session.status === "lost") session.reconnect(unreliableWire(party.network.join()));
    }
  }
  expect(disconnects).toBeGreaterThan(20);
  expect(host.app.stepIndex).toBeGreaterThan(1000);
});
