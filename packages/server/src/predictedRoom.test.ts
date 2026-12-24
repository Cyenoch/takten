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
            return { local, session, view, received };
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
        const end = yield* manager.closeRoom(roomId, "manual");
        expect(end.phase).toBe("closed");
        expect(closed).toEqual([[0, 11, 5]]);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
});
