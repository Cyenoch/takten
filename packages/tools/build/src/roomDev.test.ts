import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  catchUpAfterActivity,
  createHostEffect,
  DockerRunner,
  ENGINE_ROOT,
  ServiceProber,
  openWebView,
} from "@takten/tools-host";
import { Effect, Exit, Fiber, Layer, Scope } from "effect";

import { pairedPeerFrameHead } from "./roomDevPage";
import {
  authorizeRoomDevAction,
  BuildServiceKey,
  buildTools,
  parseLoopbackOrigin,
  ROOM_DEV_CONTROLLER_HEADER,
  ROOM_DEV_OBSERVER_HEADER,
  ROOM_DEV_ROUTE_BASE,
  sanitizeRoomDevReason,
  startDevServer,
  type DevServerHandle,
  type DevServerOptions,
} from "./index";

setDefaultTimeout(90_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-room-dev-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

async function createRoomProject(
  name: string,
  files: Record<string, string> = {},
  configOverride: Record<string, unknown> = {},
): Promise<string> {
  const root = join(temp, name);
  await cp(join(ENGINE_ROOT, "tools/cli/templates/blank"), root, { recursive: true });
  await Bun.write(
    join(root, "takten.json"),
    JSON.stringify({
      name,
      server: {
        entry: "src/server/main.ts",
        apiPrefix: "/api",
        wsPrefix: "/rooms",
        watchDirs: ["src/server"],
      },
      ...configOverride,
    }),
  );
  for (const [path, text] of Object.entries(files)) {
    await Bun.write(join(root, path), text);
  }
  await Bun.sleep(250);
  return root;
}

function makeRouteServer(
  options: {
    apiPrefix?: string;
    wsPrefix?: string;
    pidFile?: string;
    rejectShortSecret?: boolean;
  } = {},
) {
  return `
import {writeFileSync} from "node:fs";
const pidFile=${JSON.stringify(options.pidFile)};
if(pidFile)writeFileSync(pidFile,String(process.pid));
if(${!!options.rejectShortSecret} && !process.env.TICKET_SECRET)process.exit(1);
const VERSION = "v1";
if(VERSION==="gen-2")await Bun.sleep(850);
const apiPrefix=${JSON.stringify(options.apiPrefix ?? "/api")};
const wsPrefix=${JSON.stringify(options.wsPrefix ?? "/rooms")};
let devPublicOrigin;
const generation=process.env.TAKTEN_DEV_GENERATION;
process.on("message",msg=>{
  if(msg.type!=="takten:dev-origin"||msg.generation!==generation)return;
  devPublicOrigin=msg.origin;
  process.send({...msg,type:"takten:dev-origin-ack"});
});
let pending=0;
const srv=Bun.serve({hostname:"127.0.0.1",port:0,fetch(req,server){
  const path=new URL(req.url).pathname;
  if(path===wsPrefix+"/held/ws"&&server.upgrade(req,{headers:{
    "Sec-WebSocket-Protocol":"takten.v1",
    "x-takten-room-admission":encodeURIComponent(JSON.stringify({subjectId:"alice",roomId:"match",roomIncarnation:"held",seat:0}))
  }}))return;
  if(path===wsPrefix+"/invalid/ws"&&server.upgrade(req,{headers:{"Sec-WebSocket-Protocol":"unrequested"}}))return;
  if(path===apiPrefix+"/info")return Response.json({pending,version:VERSION,generation,devPublicOrigin,hasPeerHeader:req.headers.has("x-takten-dev-peer"),hasControllerHeader:req.headers.has("x-takten-room-controller")});
  if(path===apiPrefix+"/slow"||path===wsPrefix+"/slow-handshake/ws"){pending++;return new Promise(()=>{});}
  return new Response(null,{status:404});
},websocket:{message(){}}});
process.send?.({type:"takten:server-ready",url:srv.url.href});
`;
}

async function openPairedDev(
  root: string,
  options: Partial<DevServerOptions> = {},
  extraLayer?: Layer.Layer<DockerRunner | ServiceProber>,
): Promise<{
  readonly dev: DevServerHandle;
  readonly scope: Scope.Closeable;
  readonly errors: unknown[];
  readonly close: () => Promise<void>;
}> {
  const scope = Scope.makeUnsafe();
  const errors: unknown[] = [];
  const effect = Effect.gen(function* () {
    const created = yield* createHostEffect();
    yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
    yield* created.project.open(root);
    return yield* startDevServer(created, {
      port: 0,
      hostname: "127.0.0.1",
      watchEngine: false,
      noServices: true,
      roomPeers: 2,
      onError: (err) => errors.push(err),
      ...options,
    });
  }).pipe(Scope.provide(scope));

  const dev = await Effect.runPromise(
    extraLayer ? effect.pipe(Effect.provide(extraLayer)) : effect,
  );
  return {
    dev,
    scope,
    errors,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

describe("launch-local-room-peers (@takten/build)", () => {
  test("rejects incompatible requests before side effects and preserves ordinary single-view dev", async () => {
    const noServerProject = await createRoomProject("no-server-cfg", {}, { server: undefined });
    const validServerProject = await createRoomProject("valid-validation", {
      "src/server/main.ts": makeRouteServer(),
    });
    const serviceProject = await createRoomProject(
      "unapproved-services",
      { "src/server/main.ts": makeRouteServer() },
      { services: { redis: {} } },
    );

    const expectRejected = async (
      root: string,
      opts: Partial<DevServerOptions>,
      pattern: RegExp,
    ) => {
      const scope = Scope.makeUnsafe();
      try {
        await expect(
          Effect.runPromise(
            Effect.gen(function* () {
              const created = yield* createHostEffect();
              yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
              yield* created.project.open(root);
              return yield* startDevServer(created, {
                port: 0,
                hostname: "127.0.0.1",
                watchEngine: false,
                noServices: true,
                onError() {},
                ...opts,
              });
            }).pipe(Scope.provide(scope)),
          ),
        ).rejects.toThrow(pattern);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    };

    // Unsupported count
    await expectRejected(validServerProject, { roomPeers: 3 as 2 }, /--room-peers.*2/);
    // Non-loopback host
    await expectRejected(
      validServerProject,
      { roomPeers: 2, hostname: "0.0.0.0" },
      /loopback.*--host/i,
    );
    // --no-server conflict
    await expectRejected(validServerProject, { roomPeers: 2, noServer: true }, /--no-server/);
    // Incompatible --scene selection
    await expectRejected(
      validServerProject,
      { roomPeers: 2, scene: "scenes/main.scene" },
      /--scene/,
    );
    // Missing server.entry in takten.json
    await expectRejected(noServerProject, { roomPeers: 2 }, /server\.entry/);
    // Unauthorized / unavailable Docker services when noServices is false
    await expectRejected(
      serviceProject,
      { roomPeers: 2, noServices: false, approveServices: false },
      /services|DockerRunner/i,
    );

    // Omitting roomPeers keeps ordinary single-view dev working cleanly.
    const ordinaryScope = Scope.makeUnsafe();
    try {
      const ordinary = await Effect.runPromise(
        Effect.gen(function* () {
          const created = yield* createHostEffect();
          yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* created.project.open(validServerProject);
          return yield* startDevServer(created, {
            port: 0,
            hostname: "127.0.0.1",
            watchEngine: false,
            noServices: true,
            onError(err) {
              throw err;
            },
          });
        }).pipe(Scope.provide(ordinaryScope)),
      );
      expect(ordinary.roomDev).toBeUndefined();
      const html = await (await fetch(ordinary.url)).text();
      expect(html).not.toContain("Paired Room Dev");
      expect(html).toContain('<div id="game"></div>');
    } finally {
      await Effect.runPromise(Scope.close(ordinaryScope, Exit.void));
    }
  });

  test("delivers post-bind loopback dev origin over private IPC, supports custom prefixes, and rejects invalid IPC", async () => {
    expect(parseLoopbackOrigin(" http://LOCALHOST:80/ ")).toBe("http://localhost");
    expect(parseLoopbackOrigin("http://localhost")).toBeUndefined();
    for (const origin of ["http://127.1:3000", "https://evil.example:4123", "http://127.0.0.1:0"])
      expect(parseLoopbackOrigin(origin)).toBeUndefined();
    const root = await createRoomProject(
      "custom-prefixes-ipc",
      {
        "src/server/main.ts": makeRouteServer({
          apiPrefix: "/game-api",
          wsPrefix: "/duel-ws",
        }),
      },
      {
        server: {
          entry: "src/server/main.ts",
          apiPrefix: "/game-api",
          wsPrefix: "/duel-ws",
          watchDirs: ["src/server"],
        },
      },
    );

    const handle = await openPairedDev(root);
    try {
      const expectedOrigin = new URL(handle.dev.url).origin;
      expect(handle.dev.roomDev?.origin).toBe(expectedOrigin);

      // Even if a request supplies a spoofed X-Forwarded-Host, the backend uses ONLY the IPC origin.
      const infoRes = await fetch(`${expectedOrigin}/game-api/info`, {
        headers: {
          "X-Forwarded-Host": "evil.example.com",
          "x-takten-dev-peer": "A",
          [ROOM_DEV_CONTROLLER_HEADER]: handle.dev.roomDev!.controllerToken,
        },
      });
      expect(infoRes.status).toBe(200);
      const info = (await infoRes.json()) as {
        devPublicOrigin: string;
        generation: string;
        hasPeerHeader: boolean;
        hasControllerHeader: boolean;
      };
      expect(info.devPublicOrigin).toBe(expectedOrigin);
      expect(info.generation).toBe(handle.dev.roomDev!.generation);
      // Dev headers must be stripped before reaching the backend.
      expect(info.hasPeerHeader).toBe(false);
      expect(info.hasControllerHeader).toBe(false);

      const manifestRes = await fetch(`${expectedOrigin}${ROOM_DEV_ROUTE_BASE}/manifest`);
      expect(manifestRes.status).toBe(200);
      const manifest = (await manifestRes.json()) as {
        origin: string;
        apiPrefix: string;
        wsPrefix: string;
        generation: string;
      };
      expect(manifest).toMatchObject({
        origin: expectedOrigin,
        apiPrefix: "/game-api",
        wsPrefix: "/duel-ws",
        generation: handle.dev.roomDev!.generation,
      });
    } finally {
      await handle.close();
    }
  });

  test("invalidates prior generation during backend restart, rejects stale routes/callbacks, recovers from failed replacement, and keeps art hot-reload", async () => {
    const pidFile = join(temp, "paired-restart-pid.txt");
    const root = await createRoomProject("paired-restart-isolation", {
      "src/server/state.ts": 'export const SERVER_TAG = "gen-1";\n',
      "src/server/main.ts": `
import { SERVER_TAG } from "./state";
${makeRouteServer({ pidFile }).replace('const VERSION = "v1";', "const VERSION = SERVER_TAG;")}
`,
    });

    const handle = await openPairedDev(root);
    try {
      const roomDev = handle.dev.roomDev!;
      const origin = new URL(handle.dev.url).origin;
      const gen1 = roomDev.generation;
      const ctrl1 = roomDev.controllerToken;
      const pid1 = Number((await Bun.file(pidFile).text()).trim());

      // Art-only reload (touching assets/player.png) must NOT restart backend or invalidate generation.
      const sseRes = await fetch(`${origin}/_engine/events`, {
        signal: AbortSignal.timeout(25000),
      });
      const sseReader = sseRes.body!.pipeThrough(new TextDecoderStream()).getReader();
      await sseReader.read(); // connected banner
      const launch = await fetch(origin + ROOM_DEV_ROUTE_BASE + "/session", {
        method: "POST",
        headers: { origin, Authorization: "Bearer " + new URL(handle.dev.url).hash.slice(1) },
      });
      const { session } = (await launch.json()) as { session: string };
      const cookie = launch.headers.get("set-cookie")!.split(";")[0]!;
      const peerPage = await fetch(origin + ROOM_DEV_ROUTE_BASE + "/peer/A?generation=" + gen1, {
        headers: { cookie },
      });
      expect(peerPage.status).toBe(200);
      await peerPage.body?.cancel();
      const playerPng = join(root, "assets/player.png");
      await Bun.write(playerPng, await Bun.file(playerPng).bytes());
      const changed = await Promise.race([
        sseReader.read(),
        Bun.sleep(5000).then(() => ({ value: "missing picture notification" })),
      ]);
      expect(changed.value).toContain("pictures");
      expect(roomDev.generation).toBe(gen1);
      const http = fetch(origin + "/api/slow", { signal: AbortSignal.timeout(10000) });
      const slowUpgradePromise = fetch(
        `${origin}${ROOM_DEV_ROUTE_BASE}/ws/${encodeURIComponent(gen1)}/1/B/${crypto.randomUUID()}/rooms/slow-handshake/ws`,
        {
          headers: {
            origin,
            cookie,
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
          },
        },
      );

      await expect
        .poll(async () => await (await fetch(origin + "/api/info")).json(), { timeout: 4000 })
        .toMatchObject({ pending: 2 });
      // Trigger backend replacement by editing watched server file.
      await Bun.write(join(root, "src/server/state.ts"), 'export const SERVER_TAG = "gen-2";\n');

      // In-flight B upgrade MUST be aborted cleanly with 503.
      const slowRes = await slowUpgradePromise;
      expect(slowRes.status).toBe(503);
      expect((await http).status).toBe(503);

      // Wait for generation 2 to become active on the SAME advertised dev URL.
      await expect
        .poll(() => ({ phase: roomDev.lifecycle, generation: roomDev.generation }), {
          timeout: 15000,
        })
        .toMatchObject({ phase: "ready", generation: expect.not.stringMatching(gen1) });
      expect(await (await fetch(origin + "/api/info")).json()).toMatchObject({ version: "gen-2" });
      const gen2 = roomDev.generation;
      expect(gen2).not.toBe(gen1);
      expect(roomDev.isAdmissionReady()).toBe(true);

      // Old backend process must be reaped (no orphan!).
      expect(() => process.kill(pid1, 0)).toThrow();

      // Stale generation routes, WS paths, and old status callbacks MUST be rejected and cannot alter gen2!
      expect(
        (
          await fetch(
            `${origin}${ROOM_DEV_ROUTE_BASE}/peer/A?generation=${encodeURIComponent(gen1)}`,
          )
        ).status,
      ).toBe(410);
      expect(
        (
          await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/status`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              origin,
              Authorization: "Bearer " + session,
              [ROOM_DEV_CONTROLLER_HEADER]: ctrl1,
            },
            body: JSON.stringify({
              generation: gen1,
              round: 1,
              peer: "A",
              phase: "playing",
              seat: 0,
              roomId: "duel-room-1",
              protocol: "takten.v1",
              baselineInstalled: true,
              startMapped: true,
            }),
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/status`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              origin,
              Authorization: "Bearer " + session,
              [ROOM_DEV_CONTROLLER_HEADER]: roomDev.controllerToken,
            },
            body: JSON.stringify({
              generation: gen1,
              round: 1,
              peer: "A",
              phase: "ready",
              seat: 0,
              roomId: "duel-room-1",
              protocol: "takten.v1",
            }),
          })
        ).status,
      ).toBe(410);
      expect(roomDev.status().peers.A).toEqual({ phase: "connecting" });
      expect(roomDev.status().peers.B).toEqual({ phase: "connecting" });

      // Stale WS path rejected with 410 before touching backend.
      const staleWsRes = await fetch(
        `${origin}${ROOM_DEV_ROUTE_BASE}/ws/${encodeURIComponent(gen1)}/1/A/${crypto.randomUUID()}/rooms/duel-room-1/ws`,
        {
          headers: {
            origin,
            cookie,
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": Buffer.from("fedcba9876543210").toString("base64"),
          },
        },
      );
      expect(staleWsRes.status).toBe(410);

      // Failed replacement: break server file -> visible failure, zero false ready peers!
      const pid2 = Number((await Bun.file(pidFile).text()).trim());
      await Bun.write(
        join(root, "src/server/state.ts"),
        'export const SERVER_TAG="broken";process.stderr.write("Bearer SENTINEL ticket=SENTINEL");process.exit(1);',
      );
      await expect.poll(() => roomDev.status().peers.A.phase, { timeout: 15000 }).toBe("failed");
      expect(roomDev.activateGeneration(roomDev.generation)).toBe(false);
      expect(
        roomDev.reportPeerStatus({
          generation: roomDev.generation,
          round: roomDev.round,
          peer: "A",
          phase: "playing",
          seat: 0,
          protocol: "takten.v1",
          baselineInstalled: true,
          startMapped: true,
        }).ok,
      ).toBe(false);
      expect(roomDev.isAdmissionReady()).toBe(false);
      expect(handle.errors.map(String).join()).toContain("replacement failed");
      expect(handle.errors.map(String).join()).not.toContain("SENTINEL");
      expect(roomDev.status().peers.A.phase).toBe("failed");
      expect(roomDev.status().peers.B.phase).toBe("failed");
      expect((await fetch(origin)).status).toBe(200);
      expect(() => process.kill(pid2, 0)).toThrow();

      // Close and verify corrected launch can bind the exact same port!
      const samePort = handle.dev.port;
      await sseReader.cancel();
      await handle.close();

      await Bun.write(join(root, "src/server/state.ts"), 'export const SERVER_TAG = "gen-3";\n');
      const recovered = await openPairedDev(root, { port: samePort });
      try {
        expect(recovered.dev.port).toBe(samePort);
        expect(recovered.dev.roomDev?.isAdmissionReady()).toBe(true);
        const info = (await (await fetch(origin + "/api/info")).json()) as {
          version: string;
        };
        expect(info.version).toBe("gen-3");
      } finally {
        await recovered.close();
      }
    } finally {
      await handle.close();
    }
  });

  test("enforces explicit empty TICKET_SECRET failure, secret redaction, observer read-only authority, shutdown during startup, and release purity", async () => {
    // 1. Secret redaction
    for (const value of [
      "ticket=SENTINEL",
      '{"token":"SENTINEL"}',
      "TICKET_SECRET=SENTINEL",
      "Bearer SENTINEL",
    ])
      expect(sanitizeRoomDevReason(value)).not.toContain("SENTINEL");
    const fakeSecret = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const redacted = sanitizeRoomDevReason(
      `failed with TICKET_SECRET=${fakeSecret} Authorization: Bearer tok_secret_123 ticket.abc.def.ghi`,
    );
    expect(redacted).not.toContain(fakeSecret);
    expect(redacted).not.toContain("tok_secret_123");
    expect(redacted).not.toContain("abc.def.ghi");

    // 2. Explicit empty TICKET_SECRET="" MUST fail (never masked by ephemeral dev secret).
    const emptySecretProject = await createRoomProject("empty-secret-paired", {
      "src/server/main.ts": makeRouteServer({ rejectShortSecret: true }),
    });
    const emptyScope = Scope.makeUnsafe();
    try {
      await expect(
        Effect.runPromise(
          Effect.gen(function* () {
            const created = yield* createHostEffect();
            yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
            yield* created.project.open(emptySecretProject);
            return yield* startDevServer(created, {
              port: 0,
              hostname: "127.0.0.1",
              watchEngine: false,
              noServices: true,
              roomPeers: 2,
              env: { ...process.env, TICKET_SECRET: "" },
              onError() {},
            });
          }).pipe(Scope.provide(emptyScope)),
        ),
      ).rejects.toThrow(/exited with code 1|invalid TICKET_SECRET/i);
    } finally {
      await Effect.runPromise(Scope.close(emptyScope, Exit.void));
    }

    // 3. Observer read-only authority on live paired room routes.
    const obsProject = await createRoomProject("observer-authority", {
      "src/server/main.ts": makeRouteServer(),
    });
    const handle = await openPairedDev(obsProject);
    try {
      const roomDev = handle.dev.roomDev!;
      const origin = new URL(handle.dev.url).origin;
      const obsHeaders = {
        "Content-Type": "application/json",
        [ROOM_DEV_OBSERVER_HEADER]: roomDev.observerToken,
      };

      const publicHtml = await (await fetch(origin, { headers: obsHeaders })).text();
      expect(publicHtml).not.toContain(roomDev.controllerToken);
      expect(
        (
          await fetch(origin + ROOM_DEV_ROUTE_BASE + "/peer/A?generation=" + roomDev.generation, {
            headers: obsHeaders,
          })
        ).status,
      ).toBe(403);
      expect(
        (await fetch(origin + ROOM_DEV_ROUTE_BASE + "/events", { headers: obsHeaders })).status,
      ).toBe(403);
      expect(publicHtml).not.toContain(new URL(handle.dev.url).hash.slice(1));
      expect(
        (
          await fetch(origin + ROOM_DEV_ROUTE_BASE + "/session", {
            method: "POST",
            headers: { ...obsHeaders, origin },
          })
        ).status,
      ).toBe(403);
      const authorize = (from: string) =>
        fetch(origin + ROOM_DEV_ROUTE_BASE + "/session", {
          method: "POST",
          headers: {
            origin: from,
            Authorization: "Bearer " + new URL(handle.dev.url).hash.slice(1),
          },
        });
      expect((await authorize("https://foreign.example")).status).toBe(403);
      const owner = await authorize(origin);
      const { session } = (await owner.json()) as { session: string };
      expect((await authorize(origin)).status).toBe(403);
      expect(
        (
          await fetch(origin + ROOM_DEV_ROUTE_BASE + "/reconnect", {
            method: "POST",
            headers: { origin, [ROOM_DEV_CONTROLLER_HEADER]: roomDev.controllerToken },
            body: JSON.stringify({ generation: roomDev.generation, peer: "B" }),
          })
        ).status,
      ).toBe(401);
      const controlHeaders = {
        origin,
        authorization: "Bearer " + session,
        [ROOM_DEV_CONTROLLER_HEADER]: roomDev.controllerToken,
      };
      const staleRound = { generation: roomDev.generation, round: roomDev.round + 1, peer: "B" };
      const missingRound = await fetch(origin + ROOM_DEV_ROUTE_BASE + "/action", {
        method: "POST",
        headers: controlHeaders,
        body: JSON.stringify({ generation: roomDev.generation, action: "disconnect", peer: "B" }),
      });
      expect(missingRound.status).toBe(400);
      expect(await missingRound.json()).toEqual({ error: "invalid_action_request" });
      for (const [path, body] of [
        ["/reconnect", staleRound],
        ["/action", { ...staleRound, action: "disconnect" }],
      ] as const) {
        const response = await fetch(origin + ROOM_DEV_ROUTE_BASE + path, {
          method: "POST",
          headers: controlHeaders,
          body: JSON.stringify(body),
        });
        expect(response.status).toBe(410);
      }
      const statusRoute = origin + ROOM_DEV_ROUTE_BASE + "/status";
      expect(
        (
          await fetch(statusRoute, {
            method: "POST",
            headers: { ...controlHeaders, origin: "http://localhost:1" },
            body: "{}",
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(statusRoute, {
            method: "POST",
            headers: controlHeaders,
            body: new Uint8Array([255]),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(statusRoute, {
            method: "POST",
            headers: controlHeaders,
            body: new ReadableStream({
              start(writer) {
                writer.enqueue(new Uint8Array(8193));
                writer.close();
              },
            }),
          })
        ).status,
      ).toBe(413);
      expect(roomDev.disconnectPeer(roomDev.generation, "B")).toMatchObject({
        ok: false,
        closed: false,
      });
      expect(
        roomDev.reportPeerStatus({
          generation: roomDev.generation,
          round: roomDev.round,
          peer: "A",
          phase: "playing",
          startMapped: true,
          baselineInstalled: true,
          seat: 0,
          roomId: "r",
          protocol: "takten.v1",
        }).ok,
      ).toBe(false);
      expect(roomDev.status().peers.A.phase).toBe("connecting");
      // Unauthorized request rejected.
      expect((await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/status`)).status).toBe(401);

      // Authorized observer can read status.
      const obsRead = await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/status`, {
        headers: { [ROOM_DEV_OBSERVER_HEADER]: roomDev.observerToken },
      });
      expect(obsRead.status).toBe(200);
      expect(await obsRead.json()).toEqual(roomDev.status());

      // Observer refused on status write, disconnect, takeover, write_input, close, and write_result!
      expect(
        (
          await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/status`, {
            method: "POST",
            headers: obsHeaders,
            body: JSON.stringify({
              generation: roomDev.generation,
              peer: "A",
              phase: "connecting",
            }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/reconnect`, {
            method: "POST",
            headers: obsHeaders,
            body: JSON.stringify({ generation: roomDev.generation, peer: "B" }),
          })
        ).status,
      ).toBe(403);
      for (const action of [
        "takeover",
        "write_input",
        "disconnect",
        "close",
        "write_result",
      ] as const) {
        expect(authorizeRoomDevAction("observer", action).allowed).toBe(false);
        const res = await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/action`, {
          method: "POST",
          headers: obsHeaders,
          body: JSON.stringify({ generation: roomDev.generation, action, peer: "A" }),
        });
        expect(res.status).toBe(403);
        const body = (await res.json()) as { reason: string };
        expect(body.reason.length).toBeGreaterThan(0);
      }

      // Read-only observation still works after refusals.
      expect(
        (
          await fetch(`${origin}${ROOM_DEV_ROUTE_BASE}/status`, {
            headers: { [ROOM_DEV_OBSERVER_HEADER]: roomDev.observerToken },
          })
        ).status,
      ).toBe(200);
    } finally {
      await handle.close();
    }

    // 4. Shutdown during slow startup releases child process & ports immediately.
    const slowPidFile = join(temp, "paired-slow-startup-pid.txt");
    const slowProject = await createRoomProject("paired-shutdown-inflight", {
      "src/server/main.ts": `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(slowPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    });
    const abortScope = Scope.makeUnsafe();
    const fiber = Effect.runFork(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* created.project.open(slowProject);
        return yield* startDevServer(created, {
          port: 0,
          hostname: "127.0.0.1",
          watchEngine: false,
          noServices: true,
          roomPeers: 2,
          onError() {},
        });
      }).pipe(Scope.provide(abortScope)),
    );
    await expect.poll(() => Bun.file(slowPidFile).exists(), { timeout: 15000 }).toBe(true);
    const slowPid = Number((await Bun.file(slowPidFile).text()).trim());
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Fiber.interrupt(fiber);
        yield* Scope.close(abortScope, Exit.void);
      }),
    );
    expect(() => process.kill(slowPid, 0)).toThrow();

    // 5. Web, WeChat, and Douyin release builds exclude paired controls, dev IPC, and loopback routing.
    const releaseProject = await createRoomProject(
      "paired-release-purity",
      { "src/server/main.ts": makeRouteServer() },
      {
        targets: {
          web: {},
          wechat: { appid: "wx1234567890abcdef" },
          douyin: { appid: "tt1234567890abcdef" },
        },
      },
    );
    const buildScope = Scope.makeUnsafe();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const created = yield* createHostEffect();
          yield* created.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* created.project.open(releaseProject);
          const build = yield* created.service(BuildServiceKey);
          for (const target of ["web", "wechat", "douyin"] as const) {
            const report = yield* build.run(target);
            const forbiddenMarkers = [
              "/_engine/room-dev",
              "__taktenRoomView",
              "__taktenInputEnabled",
              "takten:dev-origin",
              "takten:room-dev-",
              "Paired Room Dev",
              "x-takten-room-controller",
            ];
            for (const file of report.files) {
              if (!/\.(?:js|html|json)$/.test(file.path)) continue;
              const content = yield* Effect.promise(() =>
                Bun.file(join(report.outDir, file.path)).text(),
              );
              for (const marker of forbiddenMarkers) {
                expect(content).not.toContain(marker);
              }
            }
          }
        }).pipe(Scope.provide(buildScope)),
      );
    } finally {
      await Effect.runPromise(Scope.close(buildScope, Exit.void));
    }
  });
});

test("both views survive cancellation before open but an invalid negotiated protocol fails the pair", async () => {
  const root = await createRoomProject("handshake", { "src/server/main.ts": makeRouteServer() });
  const handle = await openPairedDev(root);
  const room = handle.dev.roomDev!;
  try {
    await using view = await openWebView({ width: 1100, height: 640 });
    await view.navigate(handle.dev.url);
    const canvases = () =>
      view.evaluate(`Array.from(document.querySelectorAll("iframe"))
      .filter(frame => frame.contentWindow.engineHot && frame.contentDocument.querySelector("canvas")).length`);
    await expect.poll(canvases, { timeout: 20000 }).toBe(2);
    await view.evaluate(`(() => {
      window.connect = (name, action) => {
        const win = document.getElementById(name === "invalid" ? "frame-B" : "frame-A").contentWindow;
        const room = win.__taktenRoomView;
        const attempt = room.open(location.origin.replace("http:", "ws:") + "/rooms/" + name + "/ws");
        const socket = new win.WebSocket(attempt.url, "takten.v1");
        socket.onopen = () => {
          if (action === "settle") return socket.close();
          attempt.event({ type: "open", protocol: socket.protocol });
          attempt.phase("loading", 0);
          window.disconnect = () => socket.close();
        };
        socket.onclose = () => {
          attempt.event({ type: "close" });
          if (action === "settle") room.settled("held");
          if (action === "cancel") room.request("cancelled", "held", answer => window.cancelled = answer);
        };
      };
      connect("refused", "cancel");
    })()`);
    await expect.poll(() => view.evaluate("window.cancelled"), { timeout: 3000 }).toBe("ready");
    expect(room.status().peers.A.phase).toBe("authenticated");
    const disconnect = async () => {
      await view.evaluate('connect("held")');
      await expect.poll(() => room.status().peers.A.phase).toBe("loading");
      await view.evaluate("disconnect()");
      await expect.poll(() => room.status().peers.A.phase).toBe("reconnecting");
    };
    await view.evaluate("window.cancelled = null");
    await disconnect();
    await view.evaluate('connect("refused", "cancel")');
    await expect.poll(() => view.evaluate("window.cancelled"), { timeout: 3000 }).toBe("ready");
    expect(room.status().peers.A.phase).toBe("authenticated");
    await disconnect();
    await view.evaluate('connect("held", "settle")');
    await expect.poll(() => room.status().peers.A.phase).toBe("settled");
    expect(await canvases()).toBe(2);
    await view.evaluate('connect("invalid")');
    await expect.poll(() => room.lifecycle, { timeout: 3000 }).toBe("failed");
    expect(room.status().peers.B).toMatchObject({
      phase: "failed",
      reason: expect.stringContaining("protocol"),
    });
  } finally {
    await handle.close();
  }
});

test("a live socket reports admission once across resyncs and still forwards conflicting seats", async () => {
  const root = await createRoomProject("resync", { "src/server/main.ts": makeRouteServer() });
  const handle = await openPairedDev(root);
  const room = handle.dev.roomDev!;
  try {
    await using view = await openWebView({ width: 1100, height: 640 });
    await view.navigate(handle.dev.url);
    await expect
      .poll(
        () => view.evaluate('!!document.getElementById("frame-A")?.contentWindow.__taktenRoomView'),
        { timeout: 20000 },
      )
      .toBe(true);
    await view.evaluate(`(() => {
      const win = document.getElementById("frame-A").contentWindow;
      window.reports = [];
      window.addEventListener("message", ({ data }) => {
        if (data?.type === "takten:room-dev-peer-status" && data.seat !== undefined)
          window.reports.push([data.phase, data.seat]);
      });
      const attempt = win.__taktenRoomView.open(location.origin.replace("http:", "ws:") + "/rooms/held/ws");
      const socket = new win.WebSocket(attempt.url, "takten.v1");
      socket.onopen = () => {
        attempt.event({ type: "open", protocol: socket.protocol });
        attempt.phase("loading", 0);
        for (let i = 0; i < 4; i++) {
          attempt.phase("ready", 0);
          attempt.phase("playing", 0);
        }
        attempt.phase("ready", 1);
      };
    })()`);
    await expect
      .poll(() => room.status().peers.A, { timeout: 5000 })
      .toMatchObject({
        phase: "failed",
        reason: expect.stringContaining("session evidence mismatch"),
      });
    expect(await view.evaluate("window.reports")).toEqual([
      ["loading", 0],
      ["ready", 0],
      ["playing", 0],
      ["ready", 1],
    ]);
  } finally {
    await handle.close();
  }
});

test("the original owner page detaches during a slow replacement and unloads both canvases on scope close", async () => {
  const release = Promise.withResolvers<Response>();
  using startup = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => release.promise });
  // Switch entries with one config save and hold the new child before it reports readiness.
  const root = await createRoomProject("room-view", {
    "src/server/main.ts": makeRouteServer(),
    "src/server/matches.ts": `
      await fetch(${JSON.stringify(startup.url.href)});
      ${makeRouteServer({ wsPrefix: "/matches" })}
    `,
  });
  const handle = await openPairedDev(root, { hostname: " LOCALHOST " });
  const room = handle.dev.roomDev!;
  const origin = room.origin!;
  try {
    await using view = await openWebView({ width: 1100, height: 640 });
    await view.navigate(handle.dev.url);
    const snapshot = () =>
      view.evaluate(`({
      generation:document.querySelector(".shell")?.dataset.generation,
      original:window.original,
      count:document.querySelectorAll("iframe").length,
      canvases:Array.from(document.querySelectorAll("iframe")).filter(el=>el.contentWindow.engineHot && el.contentDocument.querySelector("canvas")).length,
      summary:document.getElementById("room-summary")?.textContent,
    })`);
    await view.evaluate("window.original=true");
    await expect
      .poll(snapshot, { timeout: 20000, interval: 40 })
      .toMatchObject({ original: true, canvases: 2, generation: room.generation });
    const focus = await view.evaluate(`(()=>{
      const [a,b]=Array.from(document.querySelectorAll("iframe"),f=>f.contentWindow);
      a.localStorage.setItem("test","A");b.localStorage.setItem("test","B");
      const events=[];
      for(const type of ["keydown","wheel","pointermove"])b.addEventListener(type,()=>events.push(type));
      for(const type of ["keydown","wheel","pointermove"])b.dispatchEvent(new b.Event(type));
      a.addEventListener("keyup",e=>events.push(e.code));
      a.dispatchEvent(new a.KeyboardEvent("keydown",{code:"KeyD"}));
      window.events=events;
      document.getElementById("focus-B").click();
      return [a.localStorage.getItem("test"),b.localStorage.getItem("test")];
    })()`);
    expect(focus).toEqual(["A", "B"]);
    await expect.poll(() => view.evaluate("window.events"), { timeout: 3000 }).toEqual(["KeyD"]);
    const lobbyKeys = await view.evaluate(`(() => {
      const win = document.getElementById("frame-B").contentWindow;
      const pending = win.__taktenRoomView.open(location.origin.replace("http:", "ws:") + "/rooms/pending/ws");
      const keys = [];
      win.addEventListener("keydown", event => keys.push(event.code));
      pending.event({ type: "open", protocol: "takten.v1" });
      win.dispatchEvent(new win.KeyboardEvent("keydown", { code: "Escape" }));
      pending.event({ type: "close" });
      win.dispatchEvent(new win.KeyboardEvent("keydown", { code: "Enter" }));
      return keys;
    })()`);
    expect(lobbyKeys).toEqual(["Escape", "Enter"]);
    const old = room.generation;
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({
        name: "room-view",
        server: {
          entry: "src/server/matches.ts",
          apiPrefix: "/api",
          wsPrefix: "/matches",
          watchDirs: ["src/server"],
        },
      }),
    );
    // A same-process save can outlive the macOS watcher's initial catch-up scans.
    catchUpAfterActivity();
    let replacement: string;
    try {
      await expect
        .poll(async () => ({ pending: startup.pendingRequests, page: await snapshot() }), {
          timeout: 10000,
          interval: 25,
        })
        .toMatchObject({
          pending: 1,
          page: { original: true, count: 0, summary: expect.stringContaining("restarting") },
        });
      replacement = room.generation;
      expect(room.lifecycle).toBe("restarting");
      expect(await snapshot()).toMatchObject({ generation: replacement });
    } finally {
      release.resolve(new Response(null));
    }
    await expect.poll(snapshot, { timeout: 20000, interval: 50 }).toMatchObject({
      generation: replacement,
      original: true,
      count: 2,
      canvases: 2,
      summary: expect.stringContaining("ready"),
    });
    expect(room.generation).not.toBe(old);
    expect(await snapshot()).toMatchObject({ generation: room.generation });
    const manifest = await (await fetch(origin + ROOM_DEV_ROUTE_BASE + "/manifest")).json();
    expect(manifest).toMatchObject({ generation: replacement, wsPrefix: "/matches" });
    expect((await fetch(origin + "/matches/duel/ws")).status).toBe(404);
    const handshake = {
      origin,
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
    };
    expect((await fetch(origin + "/matches/duel/ws", { headers: handshake })).status).toBe(404);
    expect(
      (await fetch(origin + "/api/info", { headers: { "x-takten-dev-generation": old } })).status,
    ).toBe(410);
    await handle.close();
    await expect
      .poll(snapshot, { timeout: 4000 })
      .toMatchObject({ original: true, count: 0, summary: "Run ended" });
  } finally {
    await handle.close();
  }
});

test("inline game view configuration cannot terminate the script element", () => {
  const head = pairedPeerFrameHead({
    peer: "A",
    round: 1,
    apiPrefix: "/api",
    rpcPrefix: "/rpc",
    generation: "</script>",
    wsPrefix: "/rooms</script><script>bad()",
  });
  expect(head.match(/<\/script>/g)).toHaveLength(1);
  expect(head).not.toContain("<script>bad()");
});
