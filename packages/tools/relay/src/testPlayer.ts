/**
 * One machine of the two-process test: `bun testPlayer.ts <relay url> <seed> <steps> <speed> [room code]`.
 * Hosts without a code. Prints its room as `{"room"}` and what it computed as `{"result"}`.
 * A client goes offline for 2 seconds after a third of the steps.
 */
import { BunRuntime } from "@effect/platform-bun";
import { autoReconnect, hostGame, joinGame, relayTransport, type Transport } from "@takten/net";
import { Effect, Schedule } from "effect";

import { arenaMachine } from "../../../net/src/arena.test-support";
import { connectSocket } from "./testSocket";

const [url = "", seed = "1", stepCount = "600", speed = "1", room] = Bun.argv.slice(2);
const steps = Number(stepCount);
const factor = Number(speed);
const clock = { now: () => performance.now() * factor };
const print = (message: object) => console.log(JSON.stringify(message));

const traffic = { sent: 0, received: 0 };
const connect = () =>
  relayTransport(
    {
      connectSocket: (address) =>
        Effect.map(connectSocket(address), (socket) => {
          socket.onEvent((event) => {
            if (event.type === "message") traffic.received += event.data.length;
          });
          return {
            ...socket,
            get state() {
              return socket.state;
            },
            get bufferedAmount() {
              return socket.bufferedAmount;
            },
            send(data) {
              traffic.sent += data.length;
              socket.send(data);
            },
          };
        }),
    },
    { url, ...(room === undefined ? { onRoom: (code) => print({ room: code }) } : { join: room }) },
  );

const program = Effect.gen(function* () {
  const machine = arenaMachine(Number(seed));
  const { app } = machine;
  let transport: Transport = yield* connect();
  const client = room === undefined ? undefined : yield* joinGame(app, { transport, clock });
  const session = client ?? (yield* hostGame(app, { transport, clock }));
  const seats: number[] = [];
  session.onEvent((event) => {
    if (event.type === "start") seats.push(event.seat);
  });

  if (client) {
    yield* autoReconnect(client, {
      connect: connect().pipe(
        Effect.tap((next) =>
          Effect.sync(() => {
            transport = next;
          }),
        ),
      ),
      schedule: Schedule.max([
        Schedule.spaced(`${Math.round(2000 / factor)} millis`),
        Schedule.recurs(5),
      ]),
    }).pipe(Effect.forkScoped);
  }

  /** How many corrections ran how many steps again. */
  const depths: Record<number, number> = {};
  let offline: "not yet" | "done" = "not yet";
  let reported = false;
  let settled = 0;
  let last = clock.now();
  const startedAt = last;

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      setInterval(() => {
        const now = clock.now();
        if (reported) {
          app.frame(1 / 60);
          return;
        }
        const before = session.stats.resimulated;
        // As in `startLoop`.
        app.frame(Math.min(0.25, (now - last) / 1000));
        last = now;
        if (app.stepIndex < steps) machine.play();
        const { resimulated, predicted } = session.stats;
        if (resimulated > before) {
          depths[resimulated - before] = (depths[resimulated - before] ?? 0) + 1;
        }
        settled = app.stepIndex - predicted;

        if (client?.status === "playing" && offline === "not yet" && app.stepIndex > steps / 3) {
          offline = "done";
          // Nobody else ever computes what it guessed last.
          for (const step of machine.steps.keys()) {
            if (step > session.finalStep) machine.steps.delete(step);
          }
          transport.close("offline");
        }
        if (settled < steps) return;
        reported = true;
        const hashes = [...machine.steps].flatMap(([step, { hash }]) =>
          step <= steps ? [[step, hash]] : [],
        );
        const seconds = (now - startedAt) / 1000;
        print({ result: { hashes, seats, depths, traffic, seconds } });
      }, 16 / factor),
    ),
    (timer) => Effect.sync(() => clearInterval(timer)),
  );

  yield* Effect.never;
}).pipe(Effect.scoped);

BunRuntime.runMain(program);
