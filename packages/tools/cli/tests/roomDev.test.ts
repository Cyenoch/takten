import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadAuthoring,
  ROOM_DEV_ROUTE_BASE,
  RoomDevStatusSchema,
  type RoomDevStatus,
} from "@takten/build";
import { Deferred, Effect, Exit, Fiber, Schema } from "effect";

import { openWebView } from "@takten/tools-host";
import { writeDuel } from "./roomDuel";
import { MAX_OPEN, ScopedRuns } from "../src/mcp/openRuns";
import { roomTools } from "../src/mcp/roomTools";
import {
  cliIn,
  configure,
  connectAgent,
  createLamp,
  eventually,
  openTestTools,
  serve,
  stopAll,
} from "./testbed";

setDefaultTimeout(90_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-room-dev-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, newProject } = cliIn(() => temp);

function makeMinimalRoomServer(extra?: {
  readonly pidFile?: string;
  readonly tag?: string;
}): string {
  const pidLine =
    extra?.pidFile !== undefined
      ? `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(extra.pidFile)}, String(process.pid));`
      : "";
  const tag = extra?.tag ?? "v1";
  return `
${pidLine}
let publicOrigin = undefined;
process.on("message", (msg) => {
  if (msg && typeof msg === "object" && msg.type === "takten:dev-origin" && typeof msg.origin === "string") {
    publicOrigin = msg.origin;
    process.send?.({...msg,type:"takten:dev-origin-ack"});
  }
});
const srv = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(Bun.env["PORT"] ?? 0),
  fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    if (url.pathname === "/api/tag") return Response.json({ tag: ${JSON.stringify(tag)}, publicOrigin });
    if (url.pathname === "/rooms/duel/ws") {
      if (server.upgrade(req, { data: {}, headers: { "Sec-WebSocket-Protocol": "takten.v1" } })) return undefined;
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    open(ws) { ws.send("ready"); },
    message() {},
  },
});
process.on("SIGTERM", () => void srv.stop(true).then(() => process.exit(0)));
process.send?.({ type: "takten:server-ready", url: "http://127.0.0.1:" + srv.port });
`;
}

async function createRoomCliProject(
  name: string,
  extraServer?: { readonly pidFile?: string; readonly tag?: string },
): Promise<string> {
  const project = await newProject(name);
  await configure(project, {
    server: { entry: "src/server/main.ts", apiPrefix: "/api", wsPrefix: "/rooms" },
  });
  await Bun.write(join(project, "src/server/main.ts"), makeMinimalRoomServer(extraServer));
  return project;
}

describe("takten dev --room-peers 2 & MCP room_dev_*", () => {
  test("CLI help advertises --room-peers, rejects incompatible invocations, and launches paired single-URL dev", async () => {
    const help = await engine("dev", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--room-peers");

    const project = await createRoomCliProject("cli-validation");

    // Unsupported count
    const badCount = await engine("dev", project, "--room-peers", "3", "--port", "0");
    expect(badCount.code).toBe(2);
    expect(badCount.stderr).toContain("--room-peers");

    // Non-loopback host
    const badHost = await engine(
      "dev",
      project,
      "--room-peers",
      "2",
      "--host",
      "0.0.0.0",
      "--port",
      "0",
    );
    expect(badHost.code).toBe(2);
    expect(badHost.stderr).toContain("--host");

    // --no-server conflict
    const badNoServer = await engine(
      "dev",
      project,
      "--room-peers",
      "2",
      "--no-server",
      "--port",
      "0",
    );
    expect(badNoServer.code).toBe(2);
    expect(badNoServer.stderr).toContain("--no-server");

    // --scene conflict
    const badScene = await engine(
      "dev",
      project,
      "--room-peers",
      "2",
      "--scene",
      "scenes/main.scene",
      "--port",
      "0",
    );
    expect(badScene.code).toBe(2);
    expect(badScene.stderr).toContain("--scene");

    // Unavailable revision
    const badRev = await engine(
      "dev",
      project,
      "--room-peers",
      "2",
      "--source",
      "disk",
      "--expected-revision",
      "deadbeef",
      "--port",
      "0",
    );
    expect(badRev.code).toBe(1);
    expect(badRev.stderr).toContain("stale disk revision");

    // Missing server.entry in takten.json
    const plainProject = await newProject("cli-no-server-entry");
    const missingEntry = await engine("dev", plainProject, "--room-peers", "2", "--port", "0");
    expect(missingEntry.code).toBe(1);
    expect(missingEntry.stderr).toContain("server.entry");

    // Valid paired CLI launch prints single loopback URL with zero secrets.
    const servers: Bun.Subprocess[] = [];
    const cli = join(import.meta.dir, "../src/main.ts");
    try {
      const url = await serve(cli, servers, "dev", project, "--room-peers", "2", "--no-services");
      expect(url).toMatch(/^http:\/\/(?:localhost|127\.0\.0\.1):\d+/);
      const html = await (await fetch(url)).text();
      expect(html).toContain("Paired Room Dev");
      expect(html).toContain(ROOM_DEV_ROUTE_BASE);
      const tagRes = await fetch(new URL("/api/tag", url));
      expect(tagRes.status).toBe(200);
      const tagBody = (await tagRes.json()) as { tag: string; publicOrigin: string };
      expect(tagBody.tag).toBe("v1");
      expect(tagBody.publicOrigin).toBe(new URL(url).origin);
    } finally {
      await stopAll(servers);
    }
  });

  test("MCP room_dev_start, room_dev_status, and room_dev_close pin selected revision and release resources cleanly", async () => {
    const pidFile = join(temp, "mcp-room-dev-pid.txt");
    const project = await createRoomCliProject("mcp-paired-pinned", { pidFile, tag: "rev-1" });
    const { client, call, json } = await connectAgent(project);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name);
      expect(names).toContain("room_dev_start");
      expect(names).toContain("room_dev_status");
      expect(names).toContain("room_dev_close");

      // Invalid peer count rejected at schema boundary.
      const invalidCount = await call("room_dev_start", { roomPeers: 3 });
      expect(invalidCount.failed).toBe(true);

      // Start paired run on pinned disk revision.
      const started = (await json("room_dev_start", {
        roomPeers: 2,
        source: "disk",
        noServices: true,
      })) as RoomDevStatus & { url: string };
      expect(started.source).toBe("disk");
      expect(started.revision.length).toBeGreaterThan(0);
      expect(started.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
      expect(started.peers).toEqual({
        A: { phase: "connecting" },
        B: { phase: "connecting" },
      });
      // Ensure zero secret fields are exposed.
      const serialized = JSON.stringify(started);
      expect(serialized).not.toContain("controllerToken");
      expect(serialized).not.toContain("observerToken");
      expect(serialized).not.toContain("TICKET_SECRET");

      const childPid = Number((await Bun.file(pidFile).text()).trim());
      expect(Number.isInteger(childPid)).toBe(true);

      // Edit server file on disk AFTER pinned start -> pinned preview MUST still serve rev-1!
      await Bun.write(
        join(project, "src/server/main.ts"),
        makeMinimalRoomServer({ tag: "rev-2-edited-after-start" }),
      );
      await Bun.sleep(300);
      const pinnedTag = (await (await fetch(new URL("/api/tag", started.url))).json()) as {
        tag: string;
      };
      expect(pinnedTag.tag).toBe("rev-1");

      // room_dev_status agrees with started status and satisfies RoomDevStatusSchema.
      const status = (await json("room_dev_status", { run: started.run })) as RoomDevStatus;
      Schema.decodeUnknownSync(RoomDevStatusSchema)(status);
      expect(status).toEqual({
        run: started.run,
        source: started.source,
        revision: started.revision,
        generation: started.generation,
        round: 1,
        peers: { A: { phase: "connecting" }, B: { phase: "connecting" } },
      });

      // Close releases child process, listener, and handle.
      const closed = (await json("room_dev_close", { run: started.run })) as {
        run: string;
        closed: boolean;
      };
      expect(closed).toEqual({ run: started.run, closed: true });
      expect(() => process.kill(childPid, 0)).toThrow();
      await expect(fetch(started.url)).rejects.toThrow();

      // Expired handle cannot be read or revived.
      const staleStatus = await call("room_dev_status", { run: started.run });
      expect(staleStatus.failed).toBe(true);
      expect(staleStatus.text).toContain("unknown, closed or expired");
    } finally {
      await client.close();
    }

    // Pinned live Editor session revision: unsaved session edit is captured and remains pinned.
    const liveProject = await createRoomCliProject("mcp-paired-session", { tag: "session-v1" });
    const liveTools = await openTestTools(liveProject);
    const live = await liveTools.serveLive({
      port: 0,
      authoring: await loadAuthoring(liveTools.project),
    });
    const sessionAgent = await connectAgent(liveProject);
    try {
      const editResult = await sessionAgent.call("edit", {
        commands: [createLamp("unsaved-lamp")],
      });
      expect(editResult.failed).toBe(false);
      const listedSession = (await sessionAgent.json("list")) as { revision: string };
      const sessionStarted = (await sessionAgent.json("room_dev_start", {
        roomPeers: 2,
        source: "session",
        expectedRevision: listedSession.revision,
        noServices: true,
      })) as RoomDevStatus & { url: string };
      expect(sessionStarted.source).toBe("session");
      expect(sessionStarted.revision).toBe(listedSession.revision);
      const sessionClose = (await sessionAgent.json("room_dev_close", {
        run: sessionStarted.run,
      })) as { closed: boolean };
      expect(sessionClose.closed).toBe(true);
    } finally {
      await sessionAgent.client.close();
      await live.stop();
      await liveTools.dispose();
    }
  });

  test("enforces controller vs authorized observer vs foreign project, MAX_OPEN concurrency, idle expiry, and in-flight cancellation", async () => {
    const projectA = await createRoomCliProject("mcp-owner-a", { tag: "proj-a" });
    const projectB = await createRoomCliProject("mcp-foreign-b", { tag: "proj-b" });
    const toolsA = await openTestTools(projectA);
    const toolsB = await openTestTools(projectB);

    const controller = roomTools(toolsA.host, { role: "controller", idleMs: 60_000 });
    const observer = roomTools(toolsA.host, { role: "observer", idleMs: 60_000 });
    const foreignController = roomTools(toolsB.host, {
      role: "controller",
      idleMs: 60_000,
    });
    const foreignObserver = roomTools(toolsB.host, { role: "observer", idleMs: 60_000 });

    const runTool = async (
      handle: ReturnType<typeof roomTools>,
      name: string,
      input: Record<string, unknown>,
    ) => {
      const tool = handle.tools.find((t) => t.name === name)!;
      const result = tool.run(input);
      const blocks = await (Effect.isEffect(result) ? Effect.runPromise(result) : result);
      const first = blocks[0];
      if (!first || first.type !== "text") throw new Error("expected text block");
      return first.structuredContent ?? JSON.parse(first.text);
    };

    try {
      // Observer cannot start a run.
      await expect(
        runTool(observer, "room_dev_start", { roomPeers: 2, noServices: true }),
      ).rejects.toThrow(/read-only observer cannot start/i);

      // Controller starts a paired run.
      const started = (await runTool(controller, "room_dev_start", {
        roomPeers: 2,
        noServices: true,
      })) as RoomDevStatus & { url: string };

      // Controller and same-project observer agree on exact status.
      const ctrlStatus = (await runTool(controller, "room_dev_status", {
        run: started.run,
      })) as RoomDevStatus;
      const obsStatus = (await runTool(observer, "room_dev_status", {
        run: started.run,
      })) as RoomDevStatus;
      expect(obsStatus).toEqual(ctrlStatus);
      expect(obsStatus.peers.A.phase).toBe("connecting");
      // Observer attempting closure is denied!
      await expect(runTool(observer, "room_dev_close", { run: started.run })).rejects.toThrow(
        /read-only observer cannot close/i,
      );

      // Foreign project presenting the handle reveals ZERO peer details!
      for (const foreign of [foreignController, foreignObserver]) {
        const read = runTool(foreign, "room_dev_status", { run: started.run });
        await expect(read).rejects.toThrow(/unknown, closed or expired/);
        const error = await read.catch((reason: unknown) => String(reason));
        expect(error).not.toContain(started.generation);
        expect(error).not.toContain("takten.v1");
        await expect(runTool(foreign, "room_dev_close", { run: started.run })).rejects.toThrow(
          /foreign|unauthorized|observer/i,
        );
      }

      // Closing removes cross-process observation access.
      await runTool(controller, "room_dev_close", { run: started.run });

      // Concurrency limit (MAX_OPEN): starting MAX_OPEN succeeds, MAX_OPEN + 1 fails cleanly.
      const opened: string[] = [];
      for (let i = 0; i < MAX_OPEN; i++) {
        const res = (await runTool(controller, "room_dev_start", {
          roomPeers: 2,
          noServices: true,
        })) as { run: string };
        opened.push(res.run);
      }
      await expect(
        runTool(controller, "room_dev_start", { roomPeers: 2, noServices: true }),
      ).rejects.toThrow(/close one first/i);
      for (const id of opened) {
        await runTool(controller, "room_dev_close", { run: id });
      }

      // Idle expiry releases backend, listener and observer access.
      const shortIdle = roomTools(toolsA.host, { role: "controller", idleMs: 200 });
      try {
        const ephemeral = (await runTool(shortIdle, "room_dev_start", {
          roomPeers: 2,
          noServices: true,
        })) as { run: string; url: string };
        await expect
          .poll(
            () =>
              fetch(ephemeral.url).then(
                () => false,
                () => true,
              ),
            { timeout: 5000 },
          )
          .toBe(true);
        await expect(fetch(ephemeral.url)).rejects.toThrow();
        await expect(runTool(shortIdle, "room_dev_status", { run: ephemeral.run })).rejects.toThrow(
          /unknown, closed or expired/i,
        );
      } finally {
        await Effect.runPromise(shortIdle.close());
      }

      // Cancelling an in-flight start releases child process and leaves zero leaked entries.
      const slowPidFile = join(temp, "mcp-cancel-pid.txt");
      const slowProject = await newProject("mcp-cancel-inflight");
      await configure(slowProject, {
        server: { entry: "src/server/main.ts", apiPrefix: "/api", wsPrefix: "/rooms" },
      });
      await Bun.write(
        join(slowProject, "src/server/main.ts"),
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(slowPidFile)}, String(process.pid));
setInterval(() => {}, 1000);`,
      );
      const slowTools = await openTestTools(slowProject);
      const slowRoom = roomTools(slowTools.host, { role: "controller", idleMs: 60_000 });
      try {
        const startTool = slowRoom.tools.find((t) => t.name === "room_dev_start")!;
        const startEffect = startTool.run({ roomPeers: 2, noServices: true });
        if (!Effect.isEffect(startEffect)) throw new Error("expected Effect");
        const fiber = Effect.runFork(startEffect);
        await expect.poll(() => Bun.file(slowPidFile).exists(), { timeout: 15000 }).toBe(true);
        const pid = Number((await Bun.file(slowPidFile).text()).trim());
        const exit = await Effect.runPromise(
          Effect.gen(function* () {
            yield* Fiber.interrupt(fiber);
            return yield* Fiber.await(fiber);
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        await Effect.runPromise(slowRoom.close());
        await slowTools.dispose();
      }
    } finally {
      await Effect.runPromise(controller.close());
      await Effect.runPromise(observer.close());
      await Effect.runPromise(foreignController.close());
      await Effect.runPromise(foreignObserver.close());
      await toolsA.dispose();
      await toolsB.dispose();
    }
  });
});

test("closing handles retain quota until their finalizer completes", async () => {
  const runs = new ScopedRuns<void>(60000);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const closing = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const name = yield* runs.start(
          Effect.addFinalizer(() =>
            Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ),
        );
        for (let i = 1; i < MAX_OPEN; i++) yield* runs.start(Effect.void);
        const fiber = yield* Effect.forkScoped(runs.close(name));
        yield* Deferred.await(closing);
        const blocked = yield* Effect.exit(runs.start(Effect.void));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(fiber);
        expect(Exit.isFailure(blocked)).toBe(true);
        yield* runs.start(Effect.void);
      }).pipe(Effect.ensuring(runs.closeAll().pipe(Effect.orDie))),
    ),
  );
});

test("MCP startup errors discard backend stderr and require current origin acknowledgement", async () => {
  const project = await createRoomCliProject("room-denied");
  const file = join(project, "src/server/main.ts");
  await Bun.write(
    file,
    `process.stderr.write('Bearer SENTINEL ticket=SENTINEL TICKET_SECRET=SENTINEL {"token":"SENTINEL"}');process.exit(7)`,
  );
  const agent = await connectAgent(project);
  try {
    const failed = await agent.call("room_dev_start", { roomPeers: 2, noServices: true });
    expect(failed.failed).toBe(true);
    expect(failed.text).toContain("exited with code 7");
    expect(failed.text).not.toContain("SENTINEL");
    await Bun.write(
      file,
      makeMinimalRoomServer().replace(
        '...msg,type:"takten:dev-origin-ack"',
        '...msg,generation:"old",type:"takten:dev-origin-ack"',
      ),
    );
    const unsupported = await agent.call("room_dev_start", { roomPeers: 2, noServices: true });
    expect(unsupported.failed).toBe(true);
    expect(unsupported.text).toContain("acknowledge");
  } finally {
    await agent.client.close();
  }
});

test("two browser games play, transfer input and recover through the owner and read-only MCP sessions", async () => {
  const project = await createRoomCliProject("room-duel");
  await writeDuel(project);
  const owner = await connectAgent(project);
  const observer = await connectAgent(project, "--room-observer");
  const foreign = await connectAgent(await newProject("other-duel"), "--room-observer");
  try {
    const started = await owner.json("room_dev_start", { roomPeers: 2, noServices: true });
    const handle = { run: started.run };
    const current = async () => (await owner.json("room_dev_status", handle)) as RoomDevStatus;
    await using view = await openWebView({ width: 1100, height: 640 });
    await view.navigate(started.url);
    const read = () =>
      view.evaluate(`["A","B"].map(label=>{
      const win=document.getElementById("frame-"+label)?.contentWindow;
      return {status:document.getElementById("phase-"+label).textContent,detail:document.getElementById("detail-"+label).textContent,game:win?.duel?.(),error:win?.document.getElementById("engine-error")?.textContent?.slice(0,200),summary:document.getElementById("room-summary").textContent};
    })`) as Promise<
        Array<{
          status: string;
          detail: string;
          game?: { state: number[]; phase: string; seat: number; step: number };
        }>
      >;
    const pages = await eventually(read, (rows) =>
      rows.every((row) => row.status === "playing" && row.game?.phase === "playing"),
    );
    const status = await current();

    expect(await observer.json("room_dev_status", handle)).toEqual(status);
    expect((await observer.call("room_dev_status", { ...handle, action: "takeover" })).failed).toBe(
      true,
    );
    expect((await observer.call("room_dev_close", handle)).failed).toBe(true);
    expect((await observer.call("room_dev_start", { roomPeers: 2 })).failed).toBe(true);
    const foreignStatus = await foreign.call("room_dev_status", handle);
    expect(foreignStatus.failed).toBe(true);
    expect(foreignStatus.text).not.toContain("takten.v1");
    expect(foreignStatus.text).not.toContain(status.generation);
    expect((await observer.client.listTools()).tools.map((t) => t.name)).toEqual([
      "room_dev_start",
      "room_dev_status",
      "room_dev_close",
    ]);
    const a = pages[0]!.game!.seat,
      b = pages[1]!.game!.seat;
    expect(a).not.toBe(b);
    for (const [index, label] of (["A", "B"] as const).entries()) {
      const page = pages[index]!;
      expect(status.peers[label]).toEqual({
        phase: "playing",
        seat: page.game!.seat,
        roomId: "duel",
        protocol: "takten.v1",
      });
      expect(page.detail).toBe("seat " + page.game!.seat + " · duel · takten.v1");
    }
    expect(
      (await observer.call("room_dev_start", { roomPeers: 2, role: "controller" })).failed,
    ).toBe(true);
    expect(
      await view.evaluate(`(()=>{
      const [a,b]=Array.from(document.querySelectorAll("iframe"),frame=>frame.contentWindow);
      const reads=[];
      for(const [index,win] of [a,b].entries()){
        Object.defineProperty(win.navigator,"getGamepads",{configurable:true,value:()=>{reads.push(index);return [];}});
        win.samplePads();
        delete win.navigator.getGamepads;
      }
      return reads;
    })()`),
    ).toEqual([0]);
    await view.evaluate(
      `(()=>{window.oldReports=[];window.addEventListener("message",({data})=>{if(data?.type==="takten:room-dev-peer-status")window.oldReports.push(data);});})()`,
    );
    const host = async () =>
      (await (await fetch(new URL("/api/state", started.url))).json()) as {
        players: number;
        tickets: number;
        resumes: number;
        state: number[];
        step: number;
      };
    expect(await host()).toMatchObject({ players: 2, tickets: 2, resumes: 0 });
    const key = (label: string, code: string) =>
      view.evaluate(
        `(()=>{const w=document.getElementById("frame-${label}").contentWindow;w.dispatchEvent(new w.KeyboardEvent("keydown",{code:"${code}",bubbles:true}));})()`,
      );
    await key("A", "KeyD");
    await key("A", "Space");
    await view.evaluate(`new Promise((resolve,reject)=>{
      const win=document.getElementById("frame-A").contentWindow;
      const socket=new win.WebSocket(location.origin.replace("http:","ws:")+"/unrelated");
      const timer=setTimeout(()=>reject(new Error("unrelated socket remained open")),3000);
      socket.onclose=()=>{clearTimeout(timer);resolve(true)};
    })`);
    await key("B", "Space");
    const first = await eventually(host, (h) => h.state[2 * a]! > 2 && h.state[2 * a + 1] === 1);
    expect(first.state[2 * b + 1]).toBe(0);
    await view.evaluate('document.getElementById("focus-B").click()');
    await eventually(
      () =>
        view.evaluate('document.getElementById("frame-B").contentWindow.__taktenInputEnabled()'),
      Boolean,
    );
    await key("B", "KeyD");
    await key("B", "Space");
    const moved = await eventually(host, (h) => h.state[2 * b]! > 2 && h.state[2 * b + 1] === 1);
    const held = await eventually(host, (h) => h.step > moved.step + 5);
    expect(held.state[2 * a]).toBe(moved.state[2 * a]);
    await view.evaluate('document.getElementById("reconnect-B").click()');
    await eventually(
      current,
      (s) => s.peers.B.phase === "reconnecting" && s.peers.A.phase === "playing",
    );
    const before = await host();
    await eventually(current, (s) => s.peers.B.phase === "playing");
    const after = await host();
    expect(after.step).toBeGreaterThan(before.step);
    expect(after).toMatchObject({ players: 2, tickets: 3, resumes: 1 });
    expect(after.state[2 * b + 1]).toBe(1);
    const resumed = await eventually(read, (rows) =>
      rows.every(
        (row) =>
          row.game?.phase === "playing" &&
          row.game.step > after.step &&
          String(row.game.state) === String(after.state),
      ),
    );
    expect(resumed[1]!.game!.seat).toBe(b);
    expect(await observer.json("room_dev_status", handle)).toEqual(status);
    expect(await view.evaluate(`window.oldReports.map(r=>r.phase)`)).toContain("ready");
    await view.evaluate('document.getElementById("reconnect-B").click()');
    await eventually(current, (s) => s.peers.B.phase === "reconnecting");
    await eventually(current, (s) => s.peers.B.phase === "playing");
    await view.evaluate(`(()=>{
      const win=document.getElementById("frame-B").contentWindow;
      const old=window.oldReports.find(r=>r.phase==="playing");
      const originalFetch=window.fetch;
      window.rejected=[];
      window.fetch=async(...args)=>{
        const response=await originalFetch(...args);
        if(response.status===422)window.rejected.push((await response.clone().json()).reason);
        return response;
      };
      for(const phase of ["failed","ended","reconnecting"]){
        window.dispatchEvent(new MessageEvent("message",{source:win,origin:location.origin,data:{...old,phase}}));
      }
    })()`);
    await eventually(
      () => view.evaluate("window.rejected.join()"),
      (v) => v === "stale connection,stale connection,stale connection",
    );
    expect(await current()).toEqual(status);
    await view.evaluate('document.getElementById("reconnect-B").click()');
    await eventually(current, (s) => s.peers.B.phase === "reconnecting");
    await owner.json("room_dev_close", handle);
    await eventually(
      () => view.evaluate('document.querySelectorAll("iframe").length'),
      (count) => count === 0,
    );
    expect((await observer.call("room_dev_status", handle)).failed).toBe(true);
  } finally {
    await Promise.all([owner.client.close(), observer.client.close(), foreign.client.close()]);
  }
});

test("paired Web views can withdraw consent, play another room and recover without reloading", async () => {
  const project = await createRoomCliProject("room-rematch");
  await writeDuel(project);
  const servers: Bun.Subprocess[] = [];
  try {
    const cli = join(import.meta.dir, "../src/main.ts");
    const url = await serve(cli, servers, "dev", project, "--room-peers", "2", "--no-services");
    await using view = await openWebView({ width: 1100, height: 640 });
    await view.navigate(url);
    const phases = () =>
      view.evaluate(`["A", "B"].map(label => document.getElementById("phase-"+label).textContent)`);
    const host = async () =>
      (await (await fetch(new URL("/api/state", url))).json()) as {
        players: number;
        tickets: number;
        resumes: number;
        step: number;
      };
    const key = (peer: "A" | "B", code: "Enter" | "Escape") =>
      view.evaluate(`(() => {
        const win = document.getElementById("frame-${peer}").contentWindow;
        win.dispatchEvent(new win.KeyboardEvent("keydown", { code: "${code}" }));
        win.dispatchEvent(new win.KeyboardEvent("keyup", { code: "${code}" }));
      })()`);
    await expect.poll(phases, { timeout: 20000 }).toEqual(["playing", "playing"]);
    await view.evaluate(`(() => {
      window.games = ["A","B"].map(peer => document.getElementById("frame-"+peer).contentDocument);
      games[0].defaultView.settleDuel();
      games[0].defaultView.closeDuel();
    })()`);
    await expect.poll(phases).toEqual(["settled", "playing"]);
    const first = await host();
    await key("A", "Enter");
    await expect.poll(phases).toEqual(["waiting", "playing"]);
    await key("A", "Escape");
    await expect.poll(phases).toEqual(["settled", "playing"]);
    await eventually(host, (state) => state.step > first.step);
    await view.evaluate('document.getElementById("focus-B").click()');
    await eventually(() => view.evaluate("games[1].defaultView.__taktenInputEnabled()"), Boolean);
    await view.evaluate("games[1].defaultView.closeDuel()");
    await expect.poll(phases).toEqual(["settled", "reconnecting"]);
    await expect
      .poll(() => view.evaluate("games[1].defaultView.__taktenInputEnabled()"))
      .toBe(false);
    await view.evaluate("games[1].defaultView.settleDuel()");
    await expect.poll(phases).toEqual(["settled", "settled"]);
    await eventually(() => view.evaluate("games[1].defaultView.__taktenInputEnabled()"), Boolean);
    await key("A", "Enter");
    await key("B", "Enter");
    await expect.poll(phases).toEqual(["settled", "waiting"]);
    expect(await host()).toMatchObject({ tickets: 2, resumes: 0 });
    await view.evaluate('document.getElementById("focus-A").click()');
    await eventually(() => view.evaluate("games[0].defaultView.__taktenInputEnabled()"), Boolean);
    await view.evaluate('games[0].defaultView.duelPool = "different"');
    await key("A", "Enter");
    await expect
      .poll(() => view.evaluate("games.map(doc => doc.defaultView.duelDecision)"))
      .toEqual(["mismatch", "mismatch"]);
    expect(await phases()).toEqual(["settled", "settled"]);
    expect(await host()).toMatchObject({ tickets: 2, resumes: 0 });
    await view.evaluate('games[0].defaultView.duelPool = "duel"');
    await key("A", "Enter");
    await expect.poll(phases).toEqual(["waiting", "settled"]);
    await view.evaluate('document.getElementById("focus-B").click()');
    await eventually(() => view.evaluate("games[1].defaultView.__taktenInputEnabled()"), Boolean);
    // Block delivery of B's grant while A receives it and starts matchmaking.
    await view.evaluate(`(() => {
      const win = games[1].defaultView;
      const send = win.postMessage;
      const delayed = [];
      win.postMessage = (...args) => {
        const [message] = args;
        if (
          message?.type === "takten:room-dev-progress" &&
          message.decision?.result === "ready"
        ) {
          delayed.push(args);
          return;
        }
        return Reflect.apply(send, win, args);
      };
      window.deliverGrant = () => {
        win.postMessage = send;
        for (const args of delayed) win.postMessage(...args);
      };
    })()`);
    await key("B", "Enter");
    await eventually(host, (state) => state.tickets === 3);
    await key("B", "Escape");
    await expect.poll(() => view.evaluate("games[1].defaultView.duelDecision")).toBe("withdrawn");
    await view.evaluate('games[1].defaultView.duelPool = "different"');
    await key("B", "Enter");
    await view.evaluate("deliverGrant()");
    await expect.poll(() => view.evaluate("games[1].defaultView.duelDecision")).toBe("mismatch");
    expect(await host()).toMatchObject({ tickets: 3, resumes: 0 });
    await view.evaluate('games[1].defaultView.duelPool = "duel"');
    await key("B", "Enter");
    await expect.poll(phases, { timeout: 15000 }).toEqual(["playing", "playing"]);
    expect(
      await view.evaluate(`["A","B"].every((peer, i) =>
      games[i] === document.getElementById("frame-"+peer).contentDocument &&
      document.getElementById("detail-"+peer).textContent.includes("rematch"))`),
    ).toBe(true);
    expect(await host()).toMatchObject({ players: 2, tickets: 4 });
    await view.evaluate('document.getElementById("reconnect-A").click()');
    await expect.poll(phases, { timeout: 5000 }).toEqual(["reconnecting", "playing"]);
    await expect.poll(phases, { timeout: 15000 }).toEqual(["playing", "playing"]);
    expect(await host()).toMatchObject({ players: 2, tickets: 5, resumes: 1 });
  } finally {
    await stopAll(servers);
  }
});

test("CLI publishes live browser phases and a conflicting report tears down the entire pair", async () => {
  const project = await createRoomCliProject("paired-cli");
  await writeDuel(project);
  const cli = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../src/main.ts"),
      "dev",
      project,
      "--room-peers",
      "2",
      "--port",
      "0",
      "--no-services",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  let url: string | undefined;
  const statuses: string[] = [];
  const capture = (async () => {
    let partial = "";
    for await (const chunk of cli.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("paired-room ")) statuses.push(line);
        else url ??= /http:\/\/\S+/.exec(line)?.[0];
      }
    }
  })();
  try {
    await expect.poll(() => Boolean(url), { timeout: 15000 }).toBe(true);
    await using view = await openWebView({ width: 1100, height: 640 });
    await view.navigate(url!);
    await eventually(
      async () => statuses.at(-1) ?? "",
      (s) => s.includes("A=playing") && s.includes("B=playing"),
    );
    const output = statuses.join("\n");
    for (const stage of ["authenticated", "admitting", "loading", "ready", "playing"])
      expect(output).toContain("=" + stage);
    expect(output).toContain("room=duel protocol=takten.v1");
    expect(output).not.toMatch(/ticket\.|Bearer |TICKET_SECRET|controllerToken/);
    await view.evaluate(
      'window.firstGeneration=document.querySelector(".shell").dataset.generation',
    );
    await configure(project, {
      server: { entry: "src/server/main.ts", apiPrefix: "/api", wsPrefix: "/other-rooms" },
    });
    await expect
      .poll(
        () =>
          view.evaluate(
            `window.firstGeneration && window.firstGeneration!==document.querySelector(".shell").dataset.generation && ["A","B"].every(label=>document.getElementById("phase-"+label).textContent==="playing")`,
          ),
        { timeout: 20000 },
      )
      .toBe(true);

    await view.evaluate(`(()=>{
      const original=window.fetch;
      window.fetch=async(...args)=>{
        const response=await original(...args);
        if(response.status===409)window.conflict=response.status;
        return response;
      };
      window.addEventListener("message",({data,source})=>{
        if(data?.peer==="B" && data.phase==="playing"){
          window.dispatchEvent(new MessageEvent("message",{source,origin:location.origin,data:{...data,phase:"loading",seat:9}}));
        }
      });
      document.getElementById("reconnect-B").click();
    })()`);
    await expect
      .poll(
        () =>
          view.evaluate(
            `[window.conflict,document.querySelectorAll("iframe").length,document.getElementById("phase-A").textContent,document.getElementById("phase-B").textContent]`,
          ),
        { timeout: 12000 },
      )
      .toEqual([409, 0, "failed", "failed"]);
    expect(statuses.some((line) => line.includes("B=reconnecting"))).toBe(true);
    await expect
      .poll(() => statuses.at(-1), { timeout: 3000 })
      .toContain("session evidence mismatch");
  } finally {
    cli.kill();
    await cli.exited;
    await capture;
  }
});
