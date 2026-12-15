import { describe, expect, test } from "bun:test";

import { ByteWriter } from "./bytes";
import {
  HOST,
  hostGame,
  InMemoryTransport,
  joinGame,
  MemoryNetwork,
  Net,
  type HostOptions,
  type HostSession,
  type PeerAuth,
  type PeerId,
  type SessionEvent,
  type TransportEvent,
} from "./index";
import { Message, NO_SEAT, writeHello } from "./protocol";
import { buildGame } from "./testGame";
import { runScopedSync } from "./testing";

function rawClient(
  network: MemoryNetwork,
  fingerprint: string,
  options: { readonly client?: string; readonly spectator?: boolean } = {},
) {
  const transport = network.join();
  const received: { readonly type: number; readonly bytes: Uint8Array }[] = [];
  const state: { closedReason: string | undefined; connected: boolean } = {
    closedReason: undefined,
    connected: false,
  };
  transport.onEvent((event: TransportEvent) => {
    if (event.type === "connect") state.connected = true;
    if (event.type === "message") {
      received.push({ type: event.bytes[0] as number, bytes: event.bytes.slice() });
    }
    if (event.type === "close") state.closedReason = event.reason;
  });
  let confirmed = 0;
  const send = (bytes: Uint8Array, reliable = true) => transport.send(HOST, bytes, reliable);
  const sendHello = () => {
    const w = new ByteWriter();
    writeHello(w, {
      fingerprint,
      client: options.client ?? "spoofed",
      spectator: options.spectator ?? false,
    });
    send(w.bytes());
  };
  const confirm = () => {
    const arrived = received
      .filter((m) => m.type === Message.stateChunk)
      .reduce((sum, m) => sum + m.bytes.length - 1, 0);
    if (arrived === confirmed) return;
    confirmed = arrived;
    send(new ByteWriter().u8(Message.arrived).u32(arrived).bytes());
  };
  return {
    transport,
    id: transport.id,
    received,
    state,
    send,
    sendHello,
    confirm,
    ready: () => send(Uint8Array.of(Message.ready)),
    welcomeSeat: () => received.find((m) => m.type === Message.welcome)?.bytes[1],
  };
}

function createDedicatedHost(
  options: {
    readonly seats?: number;
    readonly maxSpectators?: number;
    readonly minPlayers?: number;
    readonly resolvePeerAuth?: HostOptions["resolvePeerAuth"];
    readonly canStart?: HostOptions["canStart"];
    readonly sabotage?: (app: import("@takten/core").App) => void;
    readonly latency?: number;
  } = {},
) {
  const network = new MemoryNetwork({ lossy: false, latency: options.latency ?? 0 });
  const hostTransport = network.host();
  const hostMachine = buildGame({
    net: { seats: options.seats ?? 2 },
    ...(options.sabotage ? { sabotage: options.sabotage } : {}),
  });
  const clock = { now: () => network.now };
  const events: SessionEvent[] = [];
  const session: HostSession = runScopedSync(
    hostGame(hostMachine.app, {
      transport: hostTransport,
      clock,
      plays: false,
      minPlayers: options.minPlayers ?? 1,
      maxSpectators: options.maxSpectators ?? 2,
      ...(options.resolvePeerAuth ? { resolvePeerAuth: options.resolvePeerAuth } : {}),
      ...(options.canStart ? { canStart: options.canStart } : {}),
    }),
  );
  session.onEvent((event) => events.push(event));
  const fingerprint = hostMachine.app.get(Net).fingerprint;
  const tick = (steps = 1, dt = 1 / 60) => {
    for (let i = 0; i < steps; i++) {
      network.advance(dt * 1000);
      hostMachine.app.frame(dt);
    }
  };
  return { network, hostTransport, hostMachine, clock, session, events, fingerprint, tick };
}

function joinAuthorizedClient(
  host: ReturnType<typeof createDedicatedHost>,
  authByPeer: Map<PeerId, PeerAuth>,
  auth: PeerAuth,
  joinOptions: { readonly client?: string; readonly spectator?: boolean } = {},
) {
  const transport = host.network.join();
  authByPeer.set(transport.id, auth);
  const machine = buildGame({ net: { seats: host.hostMachine.app.get(Net).seats } });
  const session = runScopedSync(
    joinGame(machine.app, {
      transport,
      clock: host.clock,
      ...(joinOptions.client !== undefined ? { client: joinOptions.client } : {}),
      ...(joinOptions.spectator !== undefined ? { spectator: joinOptions.spectator } : {}),
    }),
  );
  const runBoth = (frames = 40) => {
    for (let i = 0; i < frames; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      machine.app.frame(0.02);
    }
  };
  return { transport, machine, session, runBoth };
}

describe("authoritative hostGame handshake & InMemoryTransport", () => {
  test("exports InMemoryTransport with PeerId from MemoryNetwork", () => {
    const network = new MemoryNetwork({ lossy: false });
    const host = network.host();
    const client = network.join();
    expect(host).toBeInstanceOf(InMemoryTransport);
    expect(client).toBeInstanceOf(InMemoryTransport);
    expect(host.id).toBe(HOST);
    expect(client.id).toBeGreaterThan(HOST);
  });

  test("rejects connections immediately when resolvePeerAuth returns null without falling back to Hello", () => {
    const authByPeer = new Map<PeerId, PeerAuth>();
    const host = createDedicatedHost({
      resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
    });
    const intruder = rawClient(host.network, host.fingerprint, {
      client: "alice",
      spectator: false,
    });
    // Even if intruder attempts to send a valid Hello, it is already rejected as unauthorized.
    host.tick(2);
    intruder.sendHello();
    host.tick(5);

    expect(intruder.state.closedReason).toBe("unauthorized");
    expect(intruder.welcomeSeat()).toBeUndefined();
    expect(host.session.players).toHaveLength(0);
  });

  test("ignores spoofed Hello.client and Hello.spectator when resolvePeerAuth is set", () => {
    const authByPeer = new Map<PeerId, PeerAuth>();
    const host = createDedicatedHost({
      seats: 2,
      maxSpectators: 2,
      resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
    });

    const alice = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      connectionGen: 1,
    });
    alice.runBoth(40);
    expect(alice.session.seat).toBe(0);
    expect(host.session.players.map((p) => p.seat)).toEqual([0]);

    // Spectator lies in Hello claiming client="alice" and spectator=false.
    const spy = rawClient(host.network, host.fingerprint, {
      client: "alice",
      spectator: false,
    });
    authByPeer.set(spy.id, { playerId: "spec-1", role: "spectator", connectionGen: 1 });
    host.tick(2);
    spy.sendHello();
    for (let i = 0; i < 25; i++) {
      host.tick(1, 0.02);
      alice.machine.app.frame(0.02);
      spy.confirm();
    }
    expect(spy.welcomeSeat()).toBe(NO_SEAT);
    // Alice was NOT kicked by spy spoofing client="alice".
    expect(alice.session.status).toBe("playing");
    expect(host.session.players.map((p) => p.seat)).toEqual([0]);
    // Trying to send Message.ready as a spectator disconnects the spy.
    spy.ready();
    host.tick(5);
    expect(spy.state.closedReason).toContain("cannot start playing");

    // Player Bob lies in Hello claiming client="alice": gets seat 1 instead of hijacking Alice.
    const bob = joinAuthorizedClient(
      host,
      authByPeer,
      { playerId: "bob", role: "player", connectionGen: 1 },
      { client: "alice", spectator: true },
    );
    for (let i = 0; i < 40; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      alice.machine.app.frame(0.02);
      bob.machine.app.frame(0.02);
    }
    expect(alice.session.status).toBe("playing");
    expect(alice.session.seat).toBe(0);
    expect(bob.session.status).toBe("playing");
    expect(bob.session.seat).toBe(1);
  });

  test("locks disconnected seats in full rooms: rejects newcomers, allows original playerId reclaim, and unlocks after releaseSeat", () => {
    const authByPeer = new Map<PeerId, PeerAuth>();
    const host = createDedicatedHost({
      seats: 2,
      maxSpectators: 0,
      resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
    });

    const alice = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      connectionGen: 1,
    });
    const bob = joinAuthorizedClient(host, authByPeer, {
      playerId: "bob",
      role: "player",
      connectionGen: 1,
    });
    for (let i = 0; i < 40; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      alice.machine.app.frame(0.02);
      bob.machine.app.frame(0.02);
    }
    expect(alice.session.seat).toBe(0);
    expect(bob.session.seat).toBe(1);
    expect(host.session.releaseSeat(0)).toBe(false);

    // Alice disconnects: seat 0 remains reserved for "alice".
    alice.session.close("network drop");
    for (let i = 0; i < 5; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      bob.machine.app.frame(0.02);
    }
    expect(host.session.players.map((p) => p.seat)).toEqual([1]);

    // New player Carol cannot steal Alice's reserved seat.
    const carolDenied = rawClient(host.network, host.fingerprint, { client: "carol" });
    authByPeer.set(carolDenied.id, { playerId: "carol", role: "player", connectionGen: 1 });
    host.tick(5);
    expect(carolDenied.state.closedReason).toBe("every seat is taken");

    // Original Alice reconnects with higher connectionGen and reclaims seat 0.
    const aliceRejoined = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      connectionGen: 2,
    });
    for (let i = 0; i < 40; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      bob.machine.app.frame(0.02);
      aliceRejoined.machine.app.frame(0.02);
    }
    expect(aliceRejoined.session.status).toBe("playing");
    expect(aliceRejoined.session.seat).toBe(0);

    // After Alice disconnects and grace period expires, releaseSeat(0) opens seat 0 to Carol.
    aliceRejoined.session.close("left");
    for (let i = 0; i < 5; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      bob.machine.app.frame(0.02);
    }
    expect(host.session.releaseSeat(0)).toBe(true);

    const carol = joinAuthorizedClient(host, authByPeer, {
      playerId: "carol",
      role: "player",
      connectionGen: 2,
    });
    for (let i = 0; i < 40; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      bob.machine.app.frame(0.02);
      carol.machine.app.frame(0.02);
    }
    expect(carol.session.status).toBe("playing");
    expect(carol.session.seat).toBe(0);
  });

  test("supersedes live peer on full-room higher-gen reconnect, ignores late disconnect, and rejects stale connectionGen", () => {
    const authByPeer = new Map<PeerId, PeerAuth>();
    const host = createDedicatedHost({
      seats: 2,
      maxSpectators: 0,
      resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
    });

    const alice1 = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      seat: 0,
      connectionGen: 1,
    });
    const bob = joinAuthorizedClient(host, authByPeer, {
      playerId: "bob",
      role: "player",
      seat: 1,
      connectionGen: 1,
    });
    for (let i = 0; i < 40; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      alice1.machine.app.frame(0.02);
      bob.machine.app.frame(0.02);
    }
    expect(host.session.players.map((p) => p.seat)).toEqual([0, 1]);

    // Full room (2/2 live peers): Alice reconnects with gen=2 BEFORE alice1 disconnects.
    const alice2 = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      seat: 0,
      connectionGen: 2,
    });
    for (let i = 0; i < 40; i++) {
      host.network.advance(20);
      host.hostMachine.app.frame(0.02);
      bob.machine.app.frame(0.02);
      alice2.machine.app.frame(0.02);
    }
    expect(alice2.session.status).toBe("playing");
    expect(alice2.session.seat).toBe(0);

    // Late disconnect from superseded old peer id must not disturb alice2.
    host.hostTransport.deliver({ type: "disconnect", peer: alice1.transport.id, reason: "late" });
    host.tick(5);
    expect(alice2.session.status).toBe("playing");
    expect(host.session.players.map((p) => p.seat)).toEqual([0, 1]);

    // Stale connectionGen (<= 2) for "alice" is rejected immediately.
    const stale = rawClient(host.network, host.fingerprint, { client: "alice" });
    authByPeer.set(stale.id, { playerId: "alice", role: "player", seat: 0, connectionGen: 2 });
    host.tick(5);
    expect(stale.state.closedReason).toBe("stale connection generation");
    expect(alice2.session.status).toBe("playing");
  });

  test("unifies HostSession.mayRun with canStart across waiting -> running -> draining -> settling", () => {
    type Phase = "waiting" | "running" | "draining" | "settling";
    let phase: Phase = "waiting";
    const authByPeer = new Map<PeerId, PeerAuth>();
    const host = createDedicatedHost({
      seats: 2,
      minPlayers: 1,
      resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
      canStart: () => phase === "running" || phase === "draining",
    });

    const alice = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      connectionGen: 1,
    });
    alice.runBoth(40);
    expect(alice.session.status).toBe("playing");
    expect(host.session.players).toHaveLength(1);
    // Even though players.length >= minPlayers, phase is "waiting" so simulation stays at step 0.
    expect(host.hostMachine.app.stepIndex).toBe(0);

    // Move to "running": simulation advances.
    phase = "running";
    alice.runBoth(20);
    const runningStep = host.hostMachine.app.stepIndex;
    expect(runningStep).toBeGreaterThan(0);

    // Move to "draining": simulation continues advancing so players can finish/settle.
    phase = "draining";
    alice.runBoth(20);
    const drainingStep = host.hostMachine.app.stepIndex;
    expect(drainingStep).toBeGreaterThan(runningStep);

    // Move to "settling": simulation immediately freezes.
    phase = "settling";
    alice.runBoth(20);
    expect(host.hostMachine.app.stepIndex).toBe(drainingStep);
  });

  test("re-checks canStart between fixed steps inside a multi-step frame (running -> settling stops after 1 step)", () => {
    let phase: "waiting" | "running" | "settling" = "waiting";
    const authByPeer = new Map<PeerId, PeerAuth>();
    const host = createDedicatedHost({
      seats: 2,
      minPlayers: 1,
      resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
      canStart: () => phase === "running",
      sabotage: (app) => {
        if (phase === "running" && app.stepIndex === 0) {
          phase = "settling";
        }
      },
    });

    const alice = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      connectionGen: 1,
    });
    alice.runBoth(40);
    expect(alice.session.status).toBe("playing");
    expect(host.hostMachine.app.stepIndex).toBe(0);

    // Feed enough input from Alice for multiple steps, then run a single 80 ms frame (4 steps at 60 Hz).
    for (let i = 0; i < 6; i++) {
      host.network.advance(20);
      alice.machine.app.frame(0.02);
    }
    phase = "running";
    host.network.advance(80);
    const frame = host.hostMachine.app.frame(0.08);
    expect(frame.steps).toBe(1);
    expect(host.hostMachine.app.stepIndex).toBe(1);

    // Subsequent frames remain frozen while settling.
    host.network.advance(80);
    const frozen = host.hostMachine.app.frame(0.08);
    expect(frozen.steps).toBe(0);
    expect(host.hostMachine.app.stepIndex).toBe(1);
  });

  test("protects seat ownership and player capacity before Hello arrives for accepted reconnects and newcomers", () => {
    const authByPeer = new Map<PeerId, PeerAuth>();
    const host = createDedicatedHost({
      seats: 2,
      maxSpectators: 2,
      resolvePeerAuth: (peer) => authByPeer.get(peer) ?? null,
    });

    const alice1 = joinAuthorizedClient(host, authByPeer, {
      playerId: "alice",
      role: "player",
      connectionGen: 1,
    });
    alice1.runBoth(40);
    expect(alice1.session.seat).toBe(0);

    // Alice reconnects with gen=2: connect event is delivered, superseding alice1, BEFORE alice2 sends Hello.
    // Even synchronously inside the `leave` listener triggered by superseding alice1, releaseSeat(0) must return false.
    const releaseResultsInsideLeave: boolean[] = [];
    host.session.onEvent((event) => {
      if (event.type === "leave" && event.seat === 0) {
        releaseResultsInsideLeave.push(host.session.releaseSeat(event.seat));
      }
    });
    const alice2 = rawClient(host.network, host.fingerprint, { client: "alice" });
    authByPeer.set(alice2.id, { playerId: "alice", role: "player", connectionGen: 2 });
    host.tick(1);
    expect(releaseResultsInsideLeave).toEqual([false]);
    expect(alice2.state.connected).toBe(true);
    expect(alice2.state.closedReason).toBeUndefined();
    // Seat 0 is already bound to the pending reconnect and cannot be released early.
    expect(host.session.releaseSeat(0)).toBe(false);

    // Pending newcomer Bob claims seat 1 at connect time; a 3rd un-welcomed player Carol is rejected immediately
    // even though maxPeers (seats + maxSpectators = 4) still has spectator headroom.
    const bobPending = rawClient(host.network, host.fingerprint, { client: "bob" });
    authByPeer.set(bobPending.id, { playerId: "bob", role: "player", connectionGen: 1 });
    const carolPending = rawClient(host.network, host.fingerprint, { client: "carol" });
    authByPeer.set(carolPending.id, { playerId: "carol", role: "player", connectionGen: 1 });
    host.tick(2);

    expect(bobPending.state.closedReason).toBeUndefined();
    expect(host.session.releaseSeat(1)).toBe(false);
    expect(carolPending.state.closedReason).toBe("every seat is taken");

    // Once alice2 completes Hello, it receives its reserved seat 0 cleanly.
    alice2.sendHello();
    for (let i = 0; i < 20; i++) {
      host.tick(1, 0.02);
      alice2.confirm();
    }
    expect(alice2.welcomeSeat()).toBe(0);
  });
});
