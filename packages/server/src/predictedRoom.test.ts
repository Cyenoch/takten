import { expect, test } from "bun:test";
import { buildApp, createApp } from "@takten/core";
import { i16, u8 } from "@takten/ecs";
import {
  defineNetMessage,
  definePredictedWorld,
  fixedLayout,
  joinWorld,
  MemoryNetwork,
} from "@takten/net";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createRoomManager } from "./roomManager";
import { createInMemoryRoomTransport } from "./testing";

test("managed prediction authenticates two tickets, resumes the same seat and settles the committed score", async () => {
  const result = defineNetMessage("Resolved", { value: i16() });
  const profile = definePredictedWorld({
    version: "garden",
    stepRate: 20,
    snapshotRate: 20,
    command: fixedLayout([
      ["move", i16()],
      ["action", u8()],
    ]),
    self: fixedLayout([["value", i16()]]),
    components: [],
    events: [result],
    model: () => ({ advance: (state, frame) => ({ value: state.value + frame.command.move }) }),
  });
  const configure = (seed: number) =>
    createApp({ seed, stepRate: 20, rollback: false, deterministic: false }).use(profile.plugin);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const transport = createInMemoryRoomTransport(new MemoryNetwork({ lossy: false }));
        const roomId = "garden";
        const totals = [0, 0, 0];
        const closed: number[][] = [];
        const manager = yield* createRoomManager({
          mode: "replication",
          buildApp: ({ seed }) => configure(seed),
          stepRate: 20,
          maxPlayers: 2,
          maxSpectators: 0,
          transportFactory: () => transport,
          onDrainSnapshot: () =>
            Effect.sync(() => {
              closed.push(totals.slice());
            }),
        });
        const { host, app, seed, platform } = yield* manager.createRoom({ ownerId: "one", roomId });
        const players = [0, host.share(app.world.spawn()), host.share(app.world.spawn())];
        profile.bindHost(host, {
          readSelf: (seat) => ({ actorId: players[seat]!, state: { value: totals[seat]! } }),
          priority: () => "near",
          consume(seat, _tick, input) {
            if (input.kind !== "command") return;
            const { command, controlGen, inputSeq } = input.frame;
            totals[seat] = totals[seat]! + command.move;
            if (command.action)
              host.send(result, { value: totals[seat]! }, seat, {
                actorId: players[seat]!,
                controlGen,
                inputSeq,
              });
          },
        });
        const connect = (playerId: string) =>
          Effect.gen(function* () {
            const ticket = yield* manager.issueJoinTicket({ roomId, playerId });
            const admitted = manager.acceptWsUpgrade(roomId, ticket.token);
            if (!admitted.ok) throw admitted.error;
            expect(manager.acceptWsUpgrade(roomId, ticket.token).ok).toBe(false);
            const { client } = transport.prepareClient(admitted.auth);
            const local = yield* buildApp(configure(seed));
            const session = joinWorld(local, { clock: platform.clock, transport: client, roomId });
            const received: number[] = [];
            session.onMessage(result, ({ value }) => received.push(value));
            const view = profile.bindClient(session);
            transport.network.advance(0);
            return { local, session, view, received, client };
          });
        const a = yield* connect("one"),
          b = yield* connect("two");
        const clients = [a, b];
        const pump = () => {
          transport.network.advance(0);
          app.frame(0);
          transport.network.advance(0);
          for (const c of clients) c.local.frame(0);
          transport.network.advance(0);
        };
        for (let i = 0; i < 2; i++) {
          yield* TestClock.adjust("50 millis");
          transport.network.advance(0);
          for (const c of clients) c.local.frame(0);
          transport.network.advance(0);
        }
        expect(app.stepIndex).toBe(0);
        expect(a.view.firstTick).toBe(2);
        expect([a.session.player, b.session.player]).toEqual([1, 2]);
        yield* manager.startRoom(roomId, "one");
        a.view.submit({ move: 7, action: 1 }, 0);
        b.view.submit({ move: 5, action: 1 }, 0);
        pump();
        yield* TestClock.adjust("100 millis");
        pump();
        expect(a.received).toEqual([7]);
        expect(b.received).toEqual([5]);
        a.session.close();
        pump();
        const back = yield* connect("one");
        clients[0] = back;
        pump();
        pump();
        expect(back.session.player).toBe(1);
        expect(back.view.state()?.value).toBe(7);
        expect(back.view.submit({ move: 4, action: 1 }, 1)).toMatchObject({
          controlGen: 2,
          inputSeq: 1,
        });
        pump();
        yield* TestClock.adjust("100 millis");
        pump();
        expect(back.received).toEqual([11]);
        const samples: number[] = [];
        const network = transport.network;
        for (const loss of [0.01, 0.05]) {
          for (let seconds = 1; seconds <= 10; seconds++) {
            const old = back.view.checkpoint()!;
            const prior = back.session.player;
            back.client.close();
            network.advance(500);
            expect(back.session.status).toBe("lost");
            expect(back.view.firstTick).toBeUndefined();
            yield* TestClock.adjust(seconds * 1000);
            network.advance(seconds * 1000 - 500);
            const started = network.now;
            const ticket = yield* manager.issueJoinTicket({ roomId, playerId: "one" });
            const admitted = manager.acceptWsUpgrade(roomId, ticket.token);
            if (!admitted.ok) throw admitted.error;
            network.conditions = { ...network.conditions, latency: 40, jitter: 12, loss };
            const { client } = transport.prepareClient(admitted.auth);
            back.session.reconnect(client, { roomId });
            back.client = client;
            while (back.view.firstTick === undefined && network.now - started <= 2000) {
              network.advance(10);
              app.frame(0);
              for (const c of clients) c.local.frame(0);
            }
            expect(back.session.player).toBe(prior);
            expect(back.view.firstTick).toBeDefined();
            expect(back.view.checkpoint()!.controlGen).toBeGreaterThan(old.controlGen);
            expect(back.view.checkpoint()!.actorId).toBe(old.actorId);
            expect(back.view.state()?.value).toBe(11);
            expect(back.received).toEqual([11]);
            samples.push(network.now - started);
          }
        }
        samples.sort((a, b) => a - b);
        expect(samples[Math.ceil(samples.length * 0.95) - 1]).toBeLessThanOrEqual(2000);
        const end = yield* manager.closeRoom(roomId, "manual");
        expect(end.phase).toBe("closed");
        expect(closed).toEqual([[0, 11, 5]]);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
});

test("frozen seats retire private views, observe only permitted actors and activate a fresh baseline once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const profile = definePredictedWorld({
        version: "orchard",
        stepRate: 20,
        snapshotRate: 20,
        command: fixedLayout([["move", i16()]]),
        self: fixedLayout([["value", i16()]]),
        components: [],
        events: [],
        model: () => ({ advance: (state, frame) => ({ value: state.value + frame.command.move }) }),
      });
      const configure = () =>
        createApp({ stepRate: 20, deterministic: false, rollback: false }).use(profile.plugin);
      const transport = createInMemoryRoomTransport(new MemoryNetwork({ lossy: false }));
      const manager = yield* createRoomManager({
        mode: "replication",
        buildApp: configure,
        stepRate: 20,
        maxPlayers: 2,
        maxSpectators: 0,
        transportFactory: () => transport,
      });
      const room = yield* manager.createRoom({ ownerId: "one", start: "ready", minimumPlayers: 2 });
      const { app, host, seats, roomId } = room;
      const actors = [0, host.share(app.world.spawn()), host.share(app.world.spawn())];
      const hidden = host.share(app.world.spawn());
      const values = [0, 30, 90];
      const actions: number[] = [];
      let placed = true;
      profile.bindHost(host, {
        placed: (seat) => seat !== 1 || placed,
        readSelf: (seat) => ({ actorId: actors[seat]!, state: { value: values[seat]! } }),
        priority: () => "near",
        observation: {
          readSelf: () => ({ actorId: actors[2]!, state: { value: 4 } }),
          priority: () => "hidden",
        },
        result: (seat) => ({ actorId: actors[seat]!, state: { value: values[seat]! } }),
        consume(seat, _tick, input) {
          if (input.kind !== "command") return;
          actions.push(input.frame.command.move);
          values[seat] = values[seat]! + input.frame.command.move;
        },
      });
      const connect = Effect.fnUntraced(function* (playerId: string) {
        const ticket = yield* manager.issueJoinTicket({ roomId, playerId });
        const admitted = manager.acceptWsUpgrade(roomId, ticket.token);
        if (!admitted.ok) throw admitted.error;
        const { client, peer } = transport.prepareClient(admitted.auth);
        const frames: Uint8Array[] = [];
        const send = client.send.bind(client);
        client.send = (to, bytes, reliable) => {
          frames.push(bytes.slice());
          return send(to, bytes, reliable);
        };
        const local = yield* buildApp(configure());
        const session = joinWorld(local, { transport: client, clock: room.platform.clock, roomId });
        return { local, client, peer, frames, session, view: profile.bindClient(session) };
      });
      let a = yield* connect("one");
      const b = yield* connect("two");
      const pump = () => {
        transport.network.advance(0);
        host.pumpPrediction();
        transport.network.advance(0);
        a.local.frame(0);
        b.local.frame(0);
        transport.network.advance(0);
      };
      pump();
      pump();
      expect(a.view.state()).toBeUndefined();
      expect(seats.activate(1)).toBe(false);
      yield* manager.startRoom(roomId, "one");
      pump();
      expect(a.view.state()?.value).toBe(30);
      expect(() => a.view.submit({ move: 1 }, 0)).toThrow("start");
      pump();
      expect(a.session.entity(hidden)).toBeDefined();
      const old = a.view.submit({ move: 70 }, 0);
      const oldInput = a.frames.find((bytes) => bytes[0] === 5)!;
      placed = false;
      expect(seats.observe(1)).toBe(true);
      pump();
      pump();
      expect(a.view.checkpoint()).toMatchObject({
        correction: "observation",
        actorId: actors[2],
        state: { value: 4 },
      });
      expect(a.session.entity(hidden)).toBeUndefined();
      expect(b.session.entity(hidden)).toBeDefined();
      expect(() => a.view.submit({ move: 3 }, 0)).toThrow("start");
      a.session.close();
      pump();
      a = yield* connect("one");
      pump();
      pump();
      expect(a.view.checkpoint()?.correction).toBe("observation");
      expect(a.session.entity(hidden)).toBeUndefined();
      values[1] = 12;
      expect(seats.activate(1)).toBe(true);
      expect(seats.activate(1)).toBe(false);
      pump();
      expect(a.view.checkpoint()).toBeUndefined();
      placed = true;
      pump();
      expect(a.view.firstTick).toBeUndefined();
      expect(a.view.state()?.value).toBe(12);
      pump();
      expect(a.view.submit({ move: 5 }, 0)).toMatchObject({ inputSeq: 1 });
      expect(a.view.checkpoint()!.controlGen).toBeGreaterThan(old.controlGen);
      a.client.send(0, oldInput, true);
      pump();
      yield* TestClock.adjust("100 millis");
      pump();
      expect(actions).toEqual([5]);
      expect(values).toEqual([0, 17, 90]);
      placed = false;
      expect(seats.observe(1)).toBe(true);
      pump();
      pump();
      const send = transport.send.bind(transport);
      let late: Uint8Array | undefined;
      transport.send = (peer, bytes, reliable) => {
        if (peer === a.peer && bytes[0] === 6) {
          late = bytes.slice();
          return "accepted";
        }
        return send(peer, bytes, reliable);
      };
      placed = true;
      expect(seats.activate(1)).toBe(true);
      pump();
      expect(late).toBeDefined();
      transport.send = send;
      placed = false;
      expect(seats.retire(1)).toBe(true);
      send(a.peer, late!, true);
      pump();
      pump();
      expect(a.view.firstTick).toBeUndefined();
      expect(a.view.checkpoint()).toMatchObject({ correction: "death", state: { value: 17 } });
      expect(a.session.entity(hidden)).toBeUndefined();
      expect(seats.activate(1)).toBe(false);
      values[1] = 88;
      a = yield* connect("one");
      pump();
      pump();
      expect(a.view.state()?.value).toBe(17);
      expect(a.view.firstTick).toBeUndefined();
      const unused = yield* manager.issueJoinTicket({ roomId, playerId: "two" });
      expect(seats.observe(2)).toBe(true);
      pump();
      pump();
      expect(b.view.checkpoint()?.correction).toBe("observation");
      // A respawn can send a new baseline while the observer's ping is still in flight.
      yield* TestClock.adjust("1 second");
      transport.network.advance(0);
      b.local.frame(0);
      expect(seats.activate(2)).toBe(true);
      host.pumpPrediction();
      yield* TestClock.adjust("50 millis");
      pump();
      pump();
      expect(b.view.state()?.value).toBe(90);
      expect(seats.observe(2)).toBe(true);
      pump();
      pump();
      expect(b.view.checkpoint()?.correction).toBe("observation");
      // Observers keep receiving snapshots without sending movement commands.
      const firstTick = b.view.checkpoint()!.tick;
      transport.waitingBytes = (peer) => (peer === b.peer ? undefined : 0);
      for (let tick = 0; tick < 120; tick++) {
        yield* TestClock.adjust("50 millis");
        pump();
        expect(b.view.checkpoint()!.tick).toBe(firstTick + tick + 1);
      }
      expect(b.session.reason).toBeUndefined();
      expect(b.view.checkpoint()?.correction).toBe("observation");
      yield* manager.kickPlayer(roomId, "one", "two");
      pump();
      expect(b.session.status).toBe("lost");
      expect(b.view.state()).toBeUndefined();
      expect(seats.activate(2)).toBe(false);
      expect(manager.acceptWsUpgrade(roomId, unused.token).ok).toBe(false);
      const after = yield* manager.issueJoinTicket({ roomId, playerId: "one" });
      yield* manager.closeRoom(roomId);
      expect(seats.activate(1)).toBe(false);
      expect(manager.acceptWsUpgrade(roomId, after.token).ok).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));
