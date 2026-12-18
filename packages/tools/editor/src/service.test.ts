import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeServiceMessage,
  type ServiceMessage,
  type ShellMessage,
} from "@takten/session/desktop-protocol";
import { findSession } from "@takten/session";
import { openWebSocket, SessionClient, SOCKET_PATH } from "@takten/session/client";
import { Effect, Redacted, Result } from "effect";

import { codeWsProtocols } from "./authGuard";
import { openEditor } from "./run";
import { probeRepairCommit } from "./service";
import { createEditorTestHost } from "./testing";

setDefaultTimeout(60_000);

const SERVICE_ENTRY = join(import.meta.dir, "service.ts");

const PROJECT_FILES: Readonly<Record<string, string>> = {
  "takten.json": JSON.stringify({ name: "desktop-service-test" }),
  "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
  "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, sprite);
`,
  "scenes/main.scene": `{"entities":{}}`,
};

async function createProjectDir(
  parent: string,
  name: string,
  extra: Readonly<Record<string, string>> = {},
): Promise<string> {
  const dir = join(parent, name);
  for (const [rel, content] of Object.entries({ ...PROJECT_FILES, ...extra })) {
    await Bun.write(join(dir, rel), content);
  }
  return dir;
}

interface SpawnedService {
  readonly child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  readonly messages: ServiceMessage[];
  send(message: ShellMessage): void;
  nextMessage(
    predicate: (msg: ServiceMessage) => boolean,
    timeoutMs?: number,
  ): Promise<ServiceMessage>;
  stdoutText(): Promise<string>;
  disconnect(): Promise<number>;
}

function spawnService(projectDir: string): SpawnedService {
  const messages: ServiceMessage[] = [];
  const waiters: Array<{
    predicate: (msg: ServiceMessage) => boolean;
    resolve: (msg: ServiceMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const child = Bun.spawn(["bun", "--no-install", SERVICE_ENTRY, projectDir], {
    cwd: projectDir,
    stdio: ["ignore", "pipe", "pipe"],
    serialization: "json",
    ipc(raw) {
      const decoded = decodeServiceMessage(raw);
      if (Result.isFailure(decoded)) {
        throw new Error(`Service emitted invalid protocol frame: ${JSON.stringify(raw)}`);
      }
      const message = decoded.success;
      messages.push(message);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const waiter = waiters[i]!;
        if (waiter.predicate(message)) {
          waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    },
  });

  const stdoutPromise = new Response(child.stdout).text();
  const stderrPromise = new Response(child.stderr).text();

  const nextMessage = (
    predicate: (msg: ServiceMessage) => boolean,
    timeoutMs = 20_000,
  ): Promise<ServiceMessage> => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        const stderr = await Promise.race([
          stderrPromise,
          Bun.sleep(100).then(() => "<still running>"),
        ]);
        reject(new Error(`Timed out waiting for service IPC message. stderr:\n${stderr}`));
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  return {
    child,
    messages,
    send: (message) => child.send(message),
    nextMessage,
    stdoutText: () => stdoutPromise,
    async disconnect() {
      child.disconnect();
      return await child.exited;
    },
  };
}

async function connectClient(url: string, token: string): Promise<SessionClient> {
  const origin = new URL(url).origin;
  const wsUrl = new URL(SOCKET_PATH, origin);
  wsUrl.protocol = "ws:";
  wsUrl.search = new URLSearchParams({ kind: "agent" }).toString();
  const client = new SessionClient(
    openWebSocket(
      wsUrl,
      token,
      (href, protocols) =>
        new WebSocket(href, {
          headers: { Origin: origin },
          protocols: [...protocols],
        } as never),
    ),
  );
  await client.ready();
  return client;
}

let tmpRoot: string;
beforeAll(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "takten-editor-service-"));
});
afterAll(() => rm(tmpRoot, { recursive: true, force: true }));

test("owns session: emits Ready without printing token to stdout, tracks Unsaved, correlates Save requestId, and exits cleanly on IPC disconnect", async () => {
  const projectDir = await createProjectDir(tmpRoot, "own-session");
  const proc = spawnService(projectDir);
  let client: SessionClient | undefined;
  try {
    const ready = await proc.nextMessage((m) => m._tag === "Ready");
    expect(ready._tag).toBe("Ready");
    if (ready._tag !== "Ready") return;

    const token = Redacted.value(ready.token);
    expect(ready.url).not.toContain("#");
    expect(token.length).toBeGreaterThanOrEqual(16);

    client = await connectClient(ready.url, token);
    await client.run("entity.create", { file: "scenes/main.scene", entity: "hero" });

    const dirty1 = await proc.nextMessage((m) => m._tag === "Unsaved" && m.unsaved === true);
    expect(dirty1._tag).toBe("Unsaved");
    const rev1 = dirty1._tag === "Unsaved" ? (dirty1.revision ?? 0) : 0;
    expect(rev1).toBeGreaterThanOrEqual(1);

    // Second edit while already dirty MUST emit a new Unsaved with a strictly higher revision.
    await client.run("entity.create", { file: "scenes/main.scene", entity: "hero2" });
    const dirty2 = await proc.nextMessage(
      (m) => m._tag === "Unsaved" && m.unsaved === true && (m.revision ?? 0) > rev1,
    );
    expect(dirty2._tag).toBe("Unsaved");
    if (dirty2._tag === "Unsaved") {
      expect(dirty2.revision).toBeGreaterThan(rev1);
    }

    proc.send({ _tag: "Save", requestId: 7 });
    const saved = await proc.nextMessage((m) => m._tag === "Saved");
    expect(saved).toEqual({ _tag: "Saved", requestId: 7, complete: true });

    const clean = await proc.nextMessage((m) => m._tag === "Unsaved" && m.unsaved === false);
    expect(clean._tag).toBe("Unsaved");
    if (clean._tag === "Unsaved") expect(clean.unsaved).toBe(false);

    const sceneOnDisk = await Bun.file(join(projectDir, "scenes/main.scene")).text();
    expect(sceneOnDisk).toContain('"hero"');

    client.dispose();
    client = undefined;

    const exitCode = await proc.disconnect();
    expect(exitCode).toBe(0);

    const stdout = await proc.stdoutText();
    expect(stdout).not.toContain(token);
    expect(stdout).not.toContain("#");

    expect(await findSession(projectDir)).toBeNull();
  } finally {
    client?.dispose();
    if (proc.child.exitCode === null) {
      proc.child.kill("SIGKILL");
      await proc.child.exited;
    }
  }
});

test("attaches to external session via /_session/alive, forwards Save with requestId, and emits Lost immediately when external session stops", async () => {
  const projectDir = await createProjectDir(tmpRoot, "external-session");
  const env = await createEditorTestHost(projectDir);
  const external = await openEditor(env.host, 0);
  expect(external.stop).not.toBeNull();

  const proc = spawnService(projectDir);
  let client: SessionClient | undefined;
  try {
    const ready = await proc.nextMessage((m) => m._tag === "Ready");
    expect(ready._tag).toBe("Ready");
    if (ready._tag !== "Ready") return;

    expect(String(ready.url)).toBe(external.url);
    expect(Redacted.value(ready.token)).toBe(external.token);

    client = await connectClient(external.url, external.token);
    await client.run("entity.create", { file: "scenes/main.scene", entity: "npc" });

    const dirty = await proc.nextMessage((m) => m._tag === "Unsaved" && m.unsaved === true);
    expect(dirty._tag).toBe("Unsaved");
    if (dirty._tag === "Unsaved") {
      expect(dirty.unsaved).toBe(true);
      expect(dirty.revision).toBeGreaterThanOrEqual(1);
    }

    proc.send({ _tag: "Save", requestId: 3 });
    const saved = await proc.nextMessage((m) => m._tag === "Saved");
    expect(saved).toEqual({ _tag: "Saved", requestId: 3, complete: true });

    client.dispose();
    client = undefined;

    // Stopping the external session must trigger an immediate Lost message over /_session/alive.
    const startedStop = performance.now();
    await external.stop!();
    const lost = await proc.nextMessage((m) => m._tag === "Lost", 15_000);
    expect(lost).toEqual({ _tag: "Lost" });
    expect(performance.now() - startedStop).toBeLessThan(15_000);

    const exitCode = await proc.child.exited;
    expect(exitCode).toBe(0);

    const stdout = await proc.stdoutText();
    expect(stdout).not.toContain(external.token);
  } finally {
    client?.dispose();
    await external.stop?.();
    await env.dispose();
    if (proc.child.exitCode === null) {
      proc.child.kill("SIGKILL");
      await proc.child.exited;
    }
  }
});

test("cold-start data-repair recovery waits for committed recovery (never switches on rolled-back build) then emits SwitchSession", async () => {
  const brokenJson = "{ broken";
  const brokenMain = `import { nonexistent } from "./does-not-exist-anywhere";\nexport const x = nonexistent;\n`;
  const projectDir = await createProjectDir(tmpRoot, "repair-recovery", {
    "takten.json": JSON.stringify({
      name: "repair-service-test",
      i18n: { dir: "messages", source: "zh-CN", locales: [] },
    }),
    "messages/zh-CN.messages": brokenJson,
    "src/main.ts": brokenMain,
  });

  const proc = spawnService(projectDir);
  let client: SessionClient | undefined;
  try {
    const ready = await proc.nextMessage((m) => m._tag === "Ready");
    expect(ready._tag).toBe("Ready");
    if (ready._tag !== "Ready") return;

    const repairOrigin = new URL(ready.url).origin;
    const repairToken = Redacted.value(ready.token);

    // Save request during data-repair returns complete: false with matching requestId.
    proc.send({ _tag: "Save", requestId: 1 });
    const repairSave = await proc.nextMessage((m) => m._tag === "Saved" && m.requestId === 1);
    expect(repairSave).toEqual({ _tag: "Saved", requestId: 1, complete: false });

    // 1. First repair save fixes messages JSON, but `src/main.ts` fails initial workbench build -> rolls back!
    // Service MUST NOT emit SwitchSession or Lost for a rolled-back recovery attempt.
    const firstRes = await fetch(`${repairOrigin}/api/repair/save`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${repairToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        files: [
          {
            path: "messages/zh-CN.messages",
            text: JSON.stringify({ greeting: "你好" }),
            expectedText: brokenJson,
          },
        ],
      }),
    });
    expect(firstRes.status).toBe(500);
    const firstBody = (await firstRes.json()) as { recovered: boolean; saved?: boolean };
    expect(firstBody.recovered).toBe(false);
    expect(firstBody.saved).toBe(true);

    await Bun.sleep(350);
    expect(proc.messages.some((m) => m._tag === "SwitchSession" || m._tag === "Lost")).toBe(false);

    // 2. Fix `src/main.ts` and retry repair save -> commits recovery and emits SwitchSession strictly after Ready.
    await Bun.write(join(projectDir, "src/main.ts"), PROJECT_FILES["src/main.ts"]!);
    const retryRes = await fetch(`${repairOrigin}/api/repair/save`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${repairToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        files: [
          {
            path: "messages/zh-CN.messages",
            text: JSON.stringify({ greeting: "你好！" }),
            expectedText: JSON.stringify({ greeting: "你好" }),
          },
        ],
      }),
    });
    expect(retryRes.status).toBe(200);
    const body = (await retryRes.json()) as { recovered: boolean };
    expect(body.recovered).toBe(true);

    const switched = await proc.nextMessage((m) => m._tag === "SwitchSession", 20_000);
    expect(switched._tag).toBe("SwitchSession");
    if (switched._tag !== "SwitchSession") return;
    expect(proc.messages[0]?._tag).toBe("Ready");
    expect(proc.messages.some((m) => m._tag === "Lost")).toBe(false);

    const nextOrigin = new URL(switched.url).origin;
    const nextToken = Redacted.value(switched.token);
    expect(nextOrigin).not.toBe(repairOrigin);
    expect(nextToken).not.toBe(repairToken);

    // Recovered workbench now tracks Unsaved and responds to Save with matching requestId.
    client = await connectClient(switched.url, nextToken);
    await client.run("entity.create", { file: "scenes/main.scene", entity: "recoveredHero" });

    const dirty = await proc.nextMessage((m) => m._tag === "Unsaved" && m.unsaved === true);
    expect(dirty._tag).toBe("Unsaved");
    if (dirty._tag === "Unsaved") {
      expect(dirty.unsaved).toBe(true);
      expect(dirty.revision).toBeGreaterThanOrEqual(1);
    }

    proc.send({ _tag: "Save", requestId: 2 });
    const saved = await proc.nextMessage((m) => m._tag === "Saved" && m.requestId === 2);
    expect(saved).toEqual({ _tag: "Saved", requestId: 2, complete: true });

    client.dispose();
    client = undefined;

    const exitCode = await proc.disconnect();
    expect(exitCode).toBe(0);
    expect(await findSession(projectDir)).toBeNull();
  } finally {
    client?.dispose();
    if (proc.child.exitCode === null) {
      proc.child.kill("SIGKILL");
      await proc.child.exited;
    }
  }
});

test("probeRepairCommit never treats HTTP 503, non-200, active repair, or network errors as committed recovery", async () => {
  const token = "token-repair-probe-0123456789";
  let mode: "503" | "500" | "403" | "active" | "recovered" = "503";
  const server = Bun.serve({
    hostname: "localhost",
    port: 0,
    fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return new Response("Forbidden", { status: 403 });
      }
      if (mode === "503") return new Response("Stopped", { status: 503 });
      if (mode === "500") return new Response("Error", { status: 500 });
      if (mode === "403") return new Response("Expired", { status: 403 });
      if (mode === "active") {
        return Response.json({ active: true, reason: "broken", files: [] });
      }
      return Response.json({
        active: false,
        alreadyRecovered: true,
        redirectUrl: "http://localhost:4399/#token-workbench-abcdef0123456789",
        reason: "",
        files: [],
      });
    },
  });

  const origin = new URL(server.url.href).origin;
  try {
    for (const nextMode of ["503", "500", "403", "active"] as const) {
      mode = nextMode;
      expect(await Effect.runPromise(probeRepairCommit(origin, token))).toBeNull();
    }

    mode = "recovered";
    const committed = await Effect.runPromise(probeRepairCommit(origin, token));
    expect(committed).toEqual({
      url: "http://localhost:4399/" as never,
      token: "token-workbench-abcdef0123456789",
    });
  } finally {
    await server.stop(true);
  }

  // Network error after server closed must also return null (never treated as committed).
  expect(await Effect.runPromise(probeRepairCommit(origin, token))).toBeNull();
});

test("forwards ShellMessage.MenuClicked to /_editor/code WS and relays POST /_editor/desktop/action over IPC", async () => {
  const projectDir = await createProjectDir(tmpRoot, "desktop-bridge-ipc");
  const proc = spawnService(projectDir);
  let ws: WebSocket | undefined;
  try {
    const ready = await proc.nextMessage((m) => m._tag === "Ready");
    expect(ready._tag).toBe("Ready");
    if (ready._tag !== "Ready") return;

    const origin = new URL(ready.url).origin;
    const token = Redacted.value(ready.token);
    const received: unknown[] = [];
    let opened = false;
    ws = new WebSocket(`${origin.replace("http", "ws")}/_editor/code`, {
      protocols: [...codeWsProtocols(token)],
      headers: { origin },
    } as never);
    ws.onopen = () => {
      opened = true;
    };
    ws.onmessage = ({ data }) => {
      received.push(JSON.parse(data as string));
    };

    const deadline = Date.now() + 10_000;
    while (
      (!opened || !received.some((m) => typeof m === "object" && m !== null && "buildId" in m)) &&
      Date.now() < deadline
    ) {
      await Bun.sleep(15);
    }

    expect(received[0]).toMatchObject({ desktop: true });

    proc.send({ _tag: "MenuClicked", command: "navigate.back" });
    const menuDeadline = Date.now() + 15_000;
    while (
      !received.some(
        (m) =>
          typeof m === "object" && m !== null && (m as { type?: string }).type === "desktopMenu",
      ) &&
      Date.now() < menuDeadline
    ) {
      await Bun.sleep(15);
    }
    expect(received).toContainEqual({ type: "desktopMenu", command: "navigate.back" });

    const actionRes = await fetch(`${origin}/_editor/desktop/action`, {
      method: "POST",
      headers: {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        _tag: "SetMenu",
        items: [{ command: "save", enabled: true }],
      }),
    });
    expect(actionRes.status).toBe(200);

    const forwarded = await proc.nextMessage((m) => m._tag === "Action");
    expect(forwarded).toEqual({
      _tag: "Action",
      action: { _tag: "SetMenu", items: [{ command: "save", enabled: true }] },
    });

    const exitCode = await proc.disconnect();
    expect(exitCode).toBe(0);
  } finally {
    ws?.close();
    if (proc.child.exitCode === null) {
      proc.child.kill("SIGKILL");
      await proc.child.exited;
    }
  }
});
