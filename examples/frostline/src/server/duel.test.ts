import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestGame } from "@takten/build/testing";
import { roomPath } from "@takten/api-client/rooms";
import { Platform, type PlatformApi } from "@takten/platform";
import { createSocket, Headless, headlessPlatform } from "@takten/platform/headless";
import { Deferred, Effect } from "effect";

test("a cold Valley room retries before Welcome, while waiting and during the first baseline, then resumes and persists both outcomes", async () => {
  const project = await createTestGame(import.meta.dir, { record: false });
  await project.close();
  const { roomManifest } = await import("@project/rooms");
  const multiplayer = await import("../multiplayer");
  const { ordersWire: command } = await import("../royale/network");
  const region = roomManifest.regions[0]!;
  const dir = await mkdtemp(join(tmpdir(), "valley-duel-"));
  const origin = "https://play.example.org";
  const env = {
    HOST: "127.0.0.1",
    PORT: "0",
    REGION: region.region,
    CLIENT_ORIGIN: origin,
    API_ORIGIN: region.apiOrigin,
    ROOM_ORIGIN: region.allowedRoomOrigins[0],
    TICKET_SECRET: crypto.randomUUID(),
    ACCESS_TOKEN_SECRET: crypto.randomUUID(),
    ACCESS_KEY_ID: "primary",
    ALLOW_GUEST: "true",
    DATABASE_URL: "sqlite://" + join(dir, "results.db"),
  };
  const root = join(import.meta.dir, "../..");
  const output = join(root, "dist", "duel-" + crypto.randomUUID());
  const launch = () => {
    const ready = Promise.withResolvers<string>();
    const processHandle = Bun.spawn([process.execPath, "--no-install", join(output, "server.js")], {
      cwd: output,
      env,
      stdout: "ignore",
      stderr: "ignore",
      ipc(message) {
        if (message.type === "takten:server-ready") ready.resolve(message.url);
      },
    });
    void processHandle.exited.then((code) => {
      ready.reject(new Error("server exited before readiness (" + code + ")"));
    });
    return { processHandle, ready: ready.promise };
  };
  let child: ReturnType<typeof launch> | undefined;
  try {
    const build = Bun.spawn(
      [
        process.execPath,
        join(root, "../../packages/tools/cli/src/main.ts"),
        "build",
        root,
        "--target",
        "server",
        "--out",
        output,
      ],
      { cwd: root, stdout: "ignore", stderr: "pipe" },
    );
    const diagnostic = await new Response(build.stderr).text();
    expect(await build.exited, diagnostic).toBe(0);
    child = launch();
    let url = await child.ready;
    const server = child;
    await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* Headless;
        const waitingAgain = yield* Deferred.make<void>();
        const connect = Effect.fnUntraced(function* (interrupt = false) {
          let loseFirstWelcome = interrupt;
          const admissions: string[] = [];
          let welcomes = 0;
          let lostBaseline = false;
          let socket: WebSocket;
          const previousId = region.region + ":previous";
          const previousUrl = env.ROOM_ORIGIN + roomPath(roomManifest.wsPrefix, previousId);
          const testHost: PlatformApi = {
            ...host,
            httpSend: (request) => {
              if (request.url.endsWith("/matches")) admissions.push("match");
              if (request.url.endsWith("/resume")) admissions.push("resume");
              if (loseFirstWelcome && request.url.endsWith("/matches")) {
                loseFirstWelcome = false;
                return Effect.succeed({
                  statusCode: 200,
                  header: { "content-type": "application/json" },
                  data: JSON.stringify({
                    region: region.region,
                    roomId: previousId,
                    roomIncarnation: "previous",
                    fenceEpoch: "9",
                    ownerGen: "1",
                    ownerServerId: "bundled",
                    matchId: "previous",
                    wsUrl: previousUrl,
                    ticket: "unused",
                    acceptedProtocol: "takten.v1",
                    expiresAtMs: Number.MAX_SAFE_INTEGER,
                  }),
                });
              }
              return host.httpSend({ ...request, url: request.url.replace(region.apiOrigin, url) });
            },
            connectSocket: (address, options) =>
              Effect.acquireRelease(
                Effect.sync(() =>
                  createSocket(address, (sink) => {
                    if (address === previousUrl) {
                      sink.opened("takten.v1");
                      return {
                        bufferedAmount: 0,
                        send: () => queueMicrotask(() => sink.closed(1006, "lost before Welcome")),
                        close: (code, reason) => sink.closed(code, reason),
                      };
                    }
                    const transportOptions: Bun.WebSocketOptions = {
                      headers: { Origin: origin },
                      protocols: [...(options?.protocols ?? [])],
                    };
                    const ws = new WebSocket(
                      address.replace(env.ROOM_ORIGIN, url.replace(/^http/, "ws")),
                      transportOptions as never,
                    );
                    socket = ws;
                    ws.binaryType = "arraybuffer";
                    ws.onopen = () => sink.opened(ws.protocol);
                    ws.onmessage = ({ data }) => {
                      const type = new Uint8Array(data)[0];
                      if (interrupt && type === 2) {
                        welcomes++;
                        sink.message(data);
                        if (welcomes === 1) ws.close();
                        if (welcomes === 2) Deferred.doneUnsafe(waitingAgain, Effect.void);
                        return;
                      }
                      if (interrupt && type === 6 && !lostBaseline) {
                        lostBaseline = true;
                        ws.close();
                        return;
                      }
                      sink.message(data);
                    };
                    ws.onerror = () => sink.failed("");
                    ws.onclose = ({ code, reason }) => sink.closed(code, reason);
                    return {
                      bufferedAmount: 0,
                      send: (data) => ws.send(data),
                      close: (code, reason) => ws.close(code, reason),
                    };
                  }),
                ),
                (peer) => Effect.sync(() => peer.shutdown()),
              ),
          };
          const directory = yield* multiplayer
            .login({ provider: "guest" })
            .pipe(Effect.provideService(Platform, testHost));
          return {
            directory,
            admissions,
            socket: () => socket,
            join: multiplayer.join(directory, "duel").pipe(
              Effect.provideService(Platform, testHost),
              Effect.tap(({ app, view }) =>
                Effect.sync(() => {
                  expect(view.firstTick).toBeDefined();
                  // Keep playing while the other participant retries admission.
                  const idle = command.substitute();
                  app.registerStepHook("duel.input", () => {
                    if (view.firstTick !== undefined) view.submit(idle);
                  });
                }),
              ),
            ),
          };
        });
        const first = yield* connect(true);
        const second = yield* connect();
        const [a, b] = yield* Effect.all(
          [first.join, Deferred.await(waitingAgain).pipe(Effect.andThen(second.join))],
          { concurrency: "unbounded" },
        );
        expect(first.admissions).toEqual(["match", "match", "match", "match"]);
        expect(a.ticket.matchId).toBe(b.ticket.matchId);
        expect(a.session.activeRoomFence).toMatchObject({
          roomId: b.ticket.roomId,
          roomIncarnation: b.ticket.roomIncarnation,
          fenceEpoch: b.ticket.fenceEpoch,
        });
        expect(first.socket().protocol).toBe("takten.v1");
        const seat = a.session.player;
        const checkpoint = a.view.checkpoint()!;
        const previous = checkpoint.controlGen;
        const move = { ...command.substitute(), moveX: 127 };
        expect(a.view.submit(move).controlGen).toBe(previous);
        first.socket().close();
        yield* Effect.promise(async () => {
          await expect
            .poll(
              () => a.view.firstTick !== undefined && a.view.checkpoint()!.controlGen > previous,
            )
            .toBe(true);
        });
        expect(first.admissions.at(-1)).toBe("resume");
        expect(a.view.checkpoint()!.actorId).toBe(checkpoint.actorId);
        expect(a.view.state()!.quantities).toEqual(checkpoint.state.quantities);
        expect(a.view.firstTick).toBeDefined();
        expect(a.view.checkpoint()!.controlGen).toBeGreaterThan(previous);
        expect(a.session.player).toBe(seat);
        expect(a.view.submit(move).controlGen).toBe(a.view.checkpoint()!.controlGen);
        server.processHandle.kill("SIGTERM");
        yield* Effect.promise(async () => {
          await expect.poll(async () => (await fetch(url + "/readyz")).status).toBe(503);
        });
        first.socket().close();
        second.socket().close();
        expect(yield* Effect.promise(() => server.processHandle.exited)).toBe(0);
        const restarted = launch();
        child = restarted;
        url = yield* Effect.promise(() => restarted.ready);
        for (const participant of [a, b])
          expect(yield* participant.result()).toEqual({
            state: "complete",
            result: { outcome: "interrupted" },
          });
        const other = yield* connect();
        expect((yield* Effect.flip(other.directory.result(a.ticket.matchId)))._tag).toBe("Closed");
        restarted.processHandle.kill("SIGINT");
        expect(yield* Effect.promise(() => restarted.processHandle.exited)).toBe(0);
      }).pipe(
        Effect.raceFirst(
          Effect.flatMap(Headless, (host) =>
            Effect.forever(Effect.sleep(8).pipe(Effect.map(() => host.clock.advance(8)))),
          ),
        ),
        Effect.scoped,
        Effect.provide(headlessPlatform()),
      ),
    );
  } finally {
    if (child?.processHandle.exitCode === null) child.processHandle.kill("SIGKILL");
    await child?.processHandle.exited;
    await rm(output, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
