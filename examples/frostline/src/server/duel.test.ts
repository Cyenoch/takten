import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestGame } from "@takten/build/testing";
import { roomPath } from "@takten/api-client/rooms";
import { Platform, type PlatformApi } from "@takten/platform";
import { createSocket, Headless, headlessPlatform } from "@takten/platform/headless";
import { Effect } from "effect";

test("a cold relay process retries a new room after losing Welcome, restores a seat and persists both outcomes across restart", async () => {
  const project = await createTestGame(import.meta.dir, { record: false });
  await project.close();
  const { roomManifest } = await import("@project/rooms");
  const multiplayer = await import("../multiplayer");
  const region = roomManifest.regions[0]!;
  const dir = await mkdtemp(join(tmpdir(), "relay-duel-"));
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
        const connect = Effect.fnUntraced(function* (loseFirstWelcome = false) {
          let socket: WebSocket;
          const previousId = region.region + ":previous";
          const previousUrl = env.ROOM_ORIGIN + roomPath(roomManifest.wsPrefix, previousId);
          const testHost: PlatformApi = {
            ...host,
            httpSend: (request) => {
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
                    ws.onmessage = ({ data }) => sink.message(data);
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
            socket: () => socket,
            join: multiplayer
              .join(directory, "duel")
              .pipe(Effect.provideService(Platform, testHost)),
          };
        });
        const first = yield* connect(true);
        const second = yield* connect();
        yield* Effect.forkScoped(
          Effect.forever(Effect.sleep(8).pipe(Effect.map(() => host.clock.advance(8)))),
        );
        const [a, b] = yield* Effect.all([first.join, second.join], { concurrency: "unbounded" });
        expect(a.ticket.matchId).toBe(b.ticket.matchId);
        expect(a.session.activeRoomFence).toMatchObject({
          roomId: b.ticket.roomId,
          roomIncarnation: b.ticket.roomIncarnation,
          fenceEpoch: b.ticket.fenceEpoch,
        });
        expect(a.view.firstTick).toBeDefined();
        expect(b.view.firstTick).toBeDefined();
        expect(first.socket().protocol).toBe("takten.v1");
        const seat = a.session.player;
        const previous = a.view.checkpoint()!.controlGen;
        first.socket().close();
        yield* Effect.promise(async () => {
          await expect.poll(() => a.session.status).toBe("lost");
        });
        yield* a.recover;
        expect(a.view.firstTick).toBeDefined();
        expect(a.view.checkpoint()!.controlGen).toBeGreaterThan(previous);
        expect(a.session.player).toBe(seat);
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
      }).pipe(Effect.scoped, Effect.provide(headlessPlatform())),
    );
  } finally {
    if (child?.processHandle.exitCode === null) child.processHandle.kill("SIGKILL");
    await child?.processHandle.exited;
    await rm(output, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
