import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildServiceKey, captureBuildInputs, savedBuildInputs } from "@takten/build";
import { defineComponent, i32, u32 } from "@takten/ecs";
import { builtinCommands, defineCommand } from "@takten/commands";
import { ComponentRegistry, type JsonObject } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect";

import { connectTcp, createHostEffect, sha256Hex, type ToolHost } from "@takten/tools-host";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";

import { ALIVE_PATH, findSession, publishSession } from "./address";
import * as addressModule from "./address";
import { describeCatalog } from "./catalog";
import { openWebSocket, SESSION_WS_PROTOCOL, SessionClient, SOCKET_PATH } from "./client";
import { openSession } from "./connect";
import { ProjectDocuments, SessionEndedError } from "./documents";
import { ProjectFiles } from "./files";
import { lockProject, lockProjectEffect } from "./lock";
import { serveSession, type LiveSession } from "./live";
import type { SessionError, SessionRequest, ServerMessage, SessionStatus } from "./protocol";

const ROOM = "scenes/room.scene";
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(defineComponent("Health", { max: i32(10) }))
  .register(defineComponent("Look", { texture: u32(0), size: i32(1) }), {
    fields: { texture: { asset: "texture", inSteps: false } },
  });

const scene = (entities: object) => `${JSON.stringify({ entities }, null, 2)}\n`;
const ORIGINAL = scene({ key: { Transform2D: { x: 5 } }, wall: { Transform2D: { x: 1, y: 2 } } });

let temp: string;
let root: string;
let documents: ProjectDocuments;
let server: LiveSession;

const onDisk = (file: string) => Bun.file(join(root, file)).text();

/** What somebody else does, without waiting for the watcher to notice. */
async function writeOutside(file: string, text: string) {
  await Bun.write(join(root, file), text);
  await documents.filesChanged([file]);
}

const socketTo = (origin: string, token = server.token) =>
  new WebSocket(new URL(SOCKET_PATH, server.url).href.replace("http", "ws"), {
    protocols: wsAuthProtocols(SESSION_WS_PROTOCOL, token),
    headers: { Origin: origin },
  } as never);

async function connect() {
  const replies = new Map<number, (error: SessionError | null) => void>();
  let status: SessionStatus | undefined;
  let nextId = 1;
  const socket = socketTo(new URL(server.url).origin);
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data as string) as ServerMessage;
    if (message.type === "reply") replies.get(message.id)?.(message.error);
    else if (message.type !== "assets") status = message.status;
  });
  await expect
    .poll(() => status, { interval: 5, timeout: 10_000, message: "initial session status" })
    .toBeDefined();
  return {
    close: () => socket.close(),
    get status() {
      return status as SessionStatus;
    },
    /** Returns the error code, or null. */
    async send(request: SessionRequest) {
      const id = nextId++;
      const reply = new Promise<SessionError | null>((resolve) => replies.set(id, resolve));
      socket.send(JSON.stringify({ id, request }));
      return (await reply)?.code ?? null;
    },
    /** Comes back once everything the service sent before has arrived: a bad message is answered as id 0. */
    async catchUp() {
      const reply = new Promise((resolve) => replies.set(0, resolve));
      socket.send("{}");
      await reply;
    },
    until(condition: (status: SessionStatus) => boolean) {
      return expect
        .poll(() => Boolean(status && condition(status)), {
          interval: 5,
          timeout: 10_000,
          message: "session status condition",
        })
        .toBe(true);
    },
  };
}

function waitForReconnect(client: SessionClient): Promise<void> {
  return new Promise<void>((resolve) => {
    let sawLost = client.state.connection === "lost";
    const stop = client.subscribe(() => {
      const state = client.state.connection;
      if (state === "lost") sawLost = true;
      else if (sawLost && state === "open") {
        stop();
        resolve();
      }
    });
  });
}

const move = (entity: string, x: number, file = ROOM) => ({
  name: "component.set",
  input: { file, entity, component: "Transform2D", fields: { x } },
});

let host: ToolHost;
let hostScope: Scope.Closeable;

async function openTestHost(projectRoot: string) {
  const scope = Effect.runSync(Scope.make());
  const next = await Effect.runPromise(createHostEffect().pipe(Scope.provide(scope)));
  await Effect.runPromise(next.project.open(projectRoot));
  return {
    host: next,
    dispose: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-session-test-"));
  root = join(temp, "game");
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "game" }));
  await Bun.write(join(root, "src/main.ts"), "");
  await Bun.write(join(root, ROOM), ORIGINAL);
  hostScope = Effect.runSync(Scope.make());
  host = await Effect.runPromise(createHostEffect().pipe(Scope.provide(hostScope)));
  await Effect.runPromise(host.project.open(root));
  server = await Effect.runPromise(serveSession(host, { port: 0, authoring: { registry } }));
  documents = server.documents;
});

afterEach(async () => {
  await Effect.runPromise(server.stop());
  await Effect.runPromise(Scope.close(hostScope, Exit.void));
  await rm(temp, { recursive: true, force: true });
});

test("release output stays outside the authoring view and disk revision, including watcher updates", async () => {
  const initial = await documents.snapshot();
  const output = "releases/web/room.scene";
  await Bun.write(join(root, output), ORIGINAL);
  const files = await ProjectFiles.open(root);
  expect(files.list()).not.toContain(output);
  await documents.filesChanged([output]);
  expect(documents.session.documents.has(output)).toBeFalse();
  expect((await documents.snapshot()).diskRevision).toBe(initial.diskRevision);
  expect(savedBuildInputs(server.project).receipt.revision).toBe(initial.diskRevision);
  const authored = "scenes/releases/room.scene";
  await writeOutside(authored, ORIGINAL);
  expect(files.list()).toContain(authored);
  expect(documents.session.documents.has(authored)).toBeTrue();
  const updated = (await documents.snapshot()).diskRevision;
  expect(updated).not.toBe(initial.diskRevision);
  expect(savedBuildInputs(server.project).receipt.revision).toBe(updated);
});

test("editor and build revisions agree on the console inputs used by the shared API", async () => {
  const revision = async () => {
    const { diskRevision } = await documents.snapshot();
    expect(diskRevision).toBe(savedBuildInputs(server.project).receipt.revision);
    return diskRevision;
  };
  await writeOutside("admin/api/src/contract.ts", "export const version = 1;");
  await writeOutside("admin/jsconfig.json", '{"extends":"./settings.json"}');
  await writeOutside("admin/settings.json", "{}");
  const inherited = await revision();
  await writeOutside("admin/web/main.tsx", "unfinished");
  expect(await revision()).toBe(inherited);
  await writeOutside("admin/settings.json", '{"compilerOptions":{"strict":true}}');
  expect(await revision()).not.toBe(inherited);

  await writeOutside("admin/api/tsconfig.json", "{}");
  const standalone = await revision();
  await writeOutside("admin/jsconfig.json", "unfinished");
  await writeOutside("admin/settings.json", "{}");
  expect(await revision()).toBe(standalone);
});

async function writeSharedApi() {
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "game", server: {} }));
  await Bun.write(
    join(root, "src/server/main.ts"),
    'import { realm } from "../../admin/api/contract"; console.log(realm);',
  );
  await Bun.write(join(root, "admin/api/contract.ts"), 'export { realm } from "@settings/target";');
  await Bun.write(join(root, "admin/api/east.ts"), 'export const realm = "realm-east";');
  await Bun.write(join(root, "admin/api/west.ts"), 'export const realm = "realm-west";');
  await Bun.write(join(root, "admin/api/tsconfig.json"), '{"extends":"../tsconfig.json"}');
  const settings = (realm: string) =>
    JSON.stringify({
      compilerOptions: { paths: { "@settings/target": ["./api/" + realm] } },
    });
  return settings;
}

test.each(["relative", "absolute"])(
  "a session pins the %s parent selected by an unsaved compiler configuration",
  async (kind) => {
    const settings = await writeSharedApi();
    const config = "admin/tsconfig.json";
    const disk = '{"extends":"./east.json"}';
    const target = join(root, "admin/west.json");
    await Bun.write(join(root, config), disk);
    await Bun.write(join(root, "admin/east.json"), settings("east"));
    await Bun.write(target, settings("west"));
    const buffer = {
      text: JSON.stringify({ extends: kind === "absolute" ? target : "./west.json" }),
      ownerSessionId: "code",
      version: 1,
      baseHash: sha256Hex(disk),
    };
    const editor = await ProjectDocuments.open(server.project, { registry }, () => undefined, {
      getLiveSourceBuffers: () => new Map([[config, buffer]]),
    });
    const selected = await editor.snapshot();
    const capture = () => captureBuildInputs(root, Effect.succeed(selected));
    const first = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const view = yield* capture();
          const build = yield* view.host.service(BuildServiceKey);
          yield* Effect.promise(() => Bun.write(target, settings("east")));
          const report = yield* build.runServer("server");
          const code = yield* Effect.promise(() =>
            Bun.file(join(report.outDir, "server.js")).text(),
          );
          expect(code).toContain("realm-west");
          return view.receipt;
        }),
      ),
    );
    const updated = await editor.snapshot();
    expect(updated.diskRevision).toBe(selected.diskRevision);
    expect(updated.revision).not.toBe(selected.revision);
    await expect(Effect.runPromise(Effect.scoped(capture()))).rejects.toThrow(/stale input/);
    const next = await Effect.runPromise(
      Effect.scoped(captureBuildInputs(root, Effect.succeed(updated))),
    );
    expect(next.receipt.codeHash).not.toBe(first.codeHash);
    expect(next.receipt.contentHash).toBe(first.contentHash);
  },
);

test.each(["./Base.json", ".\\Base.json"])(
  "a session resolves %s using the disk spelling of the edited parent",
  async (parent) => {
    const settings = await writeSharedApi();
    const config = "admin/tsconfig.json";
    const base = "admin/base.json";
    const disk = '{"extends":"./base.json"}';
    await Bun.write(join(root, config), disk);
    await Bun.write(join(root, base), settings("east"));
    const upper = join(root, "admin/Base.json");
    const sameFile = await Bun.file(upper).exists();
    if (!sameFile) await Bun.write(upper, settings("east"));
    const draft = (original: string, text: string) => ({
      text,
      ownerSessionId: "code",
      version: 1,
      baseHash: sha256Hex(original),
    });
    const buffers = new Map([
      [config, draft(disk, JSON.stringify({ extends: parent }))],
      [base, draft(settings("east"), settings("west"))],
    ]);
    const editor = await ProjectDocuments.open(server.project, { registry }, () => undefined, {
      getLiveSourceBuffers: () => buffers,
    });
    const selected = await editor.snapshot();
    const receipt = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const view = yield* captureBuildInputs(root, Effect.succeed(selected));
          const build = yield* view.host.service(BuildServiceKey);
          const report = yield* build.runServer("server");
          const code = yield* Effect.promise(() =>
            Bun.file(join(report.outDir, "server.js")).text(),
          );
          expect(code).toContain(sameFile ? "realm-west" : "realm-east");
          expect(view.modified.includes(base)).toBe(sameFile);
          return view.receipt;
        }),
      ),
    );
    for (const [path, buffer] of buffers) await Bun.write(join(root, path), buffer.text);
    expect(savedBuildInputs(server.project).receipt.codeHash).toBe(receipt.codeHash);
  },
);

test("one revision binds accepted files, history, external inputs and the authenticated owner", async () => {
  const agent = await Effect.runPromise(openSession(host, { source: "session" }));
  const snapshot = () => agent.client.request({ type: "snapshot" });
  try {
    const initial = await snapshot();
    expect(initial.revision).toBeString();
    expect(initial.diskRevision).toBe((await ProjectFiles.open(root)).revision());
    await documents.run("component.set", move("key", 128).input, "user:artist");
    const edited = await snapshot();
    expect(JSON.parse(edited.files[ROOM]!).entities.key.Transform2D.x).toBe(128);
    expect(edited.diskRevision).toBe(initial.diskRevision);
    expect((await agent.client.read(ROOM)).revision).toBe(edited.revision);
    await documents.undo("user:artist");
    const undone = await snapshot();
    await documents.redo("user:artist");
    const redone = await snapshot();
    await Bun.write(join(root, "src/main.ts"), "export const x=1");
    const code = await snapshot();
    await Bun.write(join(root, "src/main.ts"), "export const x=2");
    const codeAgain = await snapshot();
    await writeOutside("other.scene", scene({ door: {} }));
    const external = await snapshot();
    const seen = [initial, edited, undone, redone, code, codeAgain, external];
    expect(new Set(seen.map((s) => s.revision)).size).toBe(seen.length);
    for (const previous of seen.slice(0, -1)) {
      await expect(
        agent.client.request({
          type: "edit",
          label: "stale",
          commands: [move("key", 42)],
          expectedRevision: previous.revision,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT", currentRevision: external.revision });
    }
    await documents.save();
    const saved = await snapshot();
    agent.close();
    await Effect.runPromise(server.restart({ registry }));
    const replacement = await Effect.runPromise(openSession(host, { source: "session" }));
    try {
      await expect(
        replacement.client.request({
          type: "edit",
          label: "old owner",
          commands: [move("key", 42)],
          expectedRevision: saved.revision,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      replacement.close();
    }
  } finally {
    agent.close();
  }
});

test("a disk view has a stable content revision and a copied live address cannot select a different project", async () => {
  await writeOutside(ROOM, scene({ key: {} }));
  await documents.run("entity.create", { file: ROOM, entity: "local" }, "user:artist");
  const disk = await Effect.runPromise(openSession(host, { source: "disk" }));
  try {
    const { revision, source } = await disk.client.request({ type: "snapshot" });
    expect(source).toBe("disk");
    expect(revision).toBe((await ProjectFiles.open(root)).revision());
    await expect(
      disk.client.request({
        type: "edit",
        label: "bypass",
        commands: [move("key", 123)],
        expectedRevision: revision,
      }),
    ).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await onDisk(ROOM)).toBe(scene({ key: {} }));
  } finally {
    disk.close();
  }
  const other = join(temp, "another");
  await Bun.write(join(other, "takten.json"), JSON.stringify({ name: "another" }));
  await Bun.write(join(other, "src/main.ts"), "");
  const second = await openTestHost(other);
  try {
    await expect(
      Effect.runPromise(openSession(second.host, { source: "session" })),
    ).rejects.toThrow("no live session");
    await Bun.write(join(other, ".takten/session.json"), await onDisk(".takten/session.json"));
    await expect(Effect.runPromise(openSession(second.host))).rejects.toThrow("different project");
  } finally {
    await second.dispose();
  }
});

test("lost replies replay the original conditional receipt across clients and reject altered requests", async () => {
  const first = await Effect.runPromise(openSession(host));
  const other = await Effect.runPromise(openSession(host));
  try {
    const { revision } = await first.client.request({ type: "snapshot" });
    const batch = {
      label: "move",
      idempotencyKey: "once",
      expectedRevision: revision,
      commands: [move("key", 128)],
    };
    const request = { type: "edit", ...batch } as const;
    await expect(
      first.client.request({ ...batch, type: "preview", commands: [move("missing", 128)] }),
    ).rejects.toThrow("missing");
    const plan = await first.client.request({ ...batch, type: "preview" });
    // Drop the transport on the committed change broadcast, before the matching reply arrives.
    const stop = first.client.subscribe(() => {
      if (first.client.state.history.length === 0) return;
      stop();
      first.close();
    });
    await expect(first.client.request(request)).rejects.toMatchObject({ code: "CONNECTION_LOST" });
    const retry = await other.client.request(request);
    expect(retry).toMatchObject({
      operation: plan.operation,
      baseRevision: revision,
      changed: [ROOM],
      replay: true,
    });
    expect(await other.client.request(request)).toEqual(retry);
    expect(retry.revision).not.toBe(revision);
    for (const change of [
      { commands: [move("key", 64)] },
      { expectedRevision: retry.revision },
      { label: "another operation" },
    ]) {
      await expect(other.client.request({ ...request, ...change })).rejects.toMatchObject({
        code: "CONFLICT",
      });
    }
    expect(other.client.state.history).toHaveLength(1);
    expect(await other.client.read(ROOM)).toMatchObject({
      content: { entities: { key: { Transform2D: { x: 128 } } } },
    });
    await other.client.request({ type: "undoStep", step: other.client.state.history[0]!.id });
    expect(await other.client.read(ROOM)).toMatchObject({
      content: { entities: { key: { Transform2D: { x: 5 } } } },
    });
  } finally {
    first.close();
    other.close();
  }
});

test("reviewed saves preserve other authors' pending files and undo, and require shared contributor consent", async () => {
  const prefab = "prefabs/key.prefab";
  await writeOutside(prefab, '{"root":"key","entities":{"key":{"Transform2D":{"x":1}}}}');
  const editor = await connect();
  const agent = await Effect.runPromise(openSession(host));
  const { client } = agent;
  try {
    await editor.send({ type: "run", ...move("key", 9) });
    const initial = await client.request({ type: "list" });
    await client.request({
      type: "edit",
      expectedRevision: initial.revision,
      label: "edit prefab",
      commands: [move("key", 20, prefab)],
    });
    const both = await client.request({ type: "list" });
    expect(both.unsaved).toEqual([prefab, ROOM]);
    expect(both.contributors[prefab]).toEqual([client.state.source!]);
    const saved = await client.request({
      type: "save",
      expectedRevision: both.revision,
      files: [prefab],
    });
    expect(saved.unsaved).toEqual([ROOM]);
    expect(JSON.parse(await onDisk(prefab)).entities.key.Transform2D.x).toBe(20);
    expect(await onDisk(ROOM)).toBe(ORIGINAL);
    const reconnect = await Effect.runPromise(openSession(host));
    try {
      expect(reconnect.client.state.status.unsaved).toEqual([ROOM]);
      expect(reconnect.client.state.history.at(-1)?.label).toBe("edit prefab");
      expect((await reconnect.client.request({ type: "list" })).revision).toBe(saved.revision);
    } finally {
      reconnect.close();
    }
    await client.request({
      type: "edit",
      expectedRevision: saved.revision,
      label: "edit wall",
      commands: [move("wall", 7)],
    });
    const shared = await client.request({ type: "list" });
    expect(shared.contributors[ROOM]).toHaveLength(2);
    await expect(
      client.request({ type: "save", files: [ROOM], expectedRevision: saved.revision }),
    ).rejects.toThrow(ROOM);
    await expect(
      client.request({ type: "save", files: [ROOM], expectedRevision: shared.revision }),
    ).rejects.toThrow("contributors");
    expect(await onDisk(ROOM)).toBe(ORIGINAL);
    await client.request({
      type: "save",
      files: [ROOM],
      expectedRevision: shared.revision,
      contributors: shared.contributors,
    });
    expect(JSON.parse(await onDisk(ROOM)).entities.wall.Transform2D.x).toBe(7);
    await editor.send({ type: "undo" });
    const undone = await client.request({ type: "list" });
    expect(undone.contributors[ROOM]).toEqual(both.contributors[ROOM]!);
    await writeOutside(
      ROOM,
      scene({ key: { Transform2D: { x: 90 } }, wall: { Transform2D: { x: 7, y: 2 } } }),
    );
    await expect(
      client.request({ type: "save", files: [ROOM], expectedRevision: undone.revision }),
    ).rejects.toThrow(ROOM);
    expect(JSON.parse(await onDisk(ROOM)).entities.key.Transform2D.x).toBe(90);
  } finally {
    editor.close();
    agent.close();
  }
});

test("a reviewed save cannot split a prefab extraction or leave the first write published on failure", async () => {
  const { client, close } = await Effect.runPromise(openSession(host));
  const prefab = "prefabs/key.prefab";
  try {
    await documents.run(
      "prefab.extract",
      { file: ROOM, entity: "key", prefab: "prefabs/key" },
      "user:editor",
    );
    const { revision } = await client.request({ type: "list" });
    await expect(
      client.request({ type: "save", files: [ROOM], expectedRevision: revision }),
    ).rejects.toThrow(prefab);
    expect(await onDisk(ROOM)).toBe(ORIGINAL);
    const originalWrite = ProjectFiles.prototype.write;
    const write = spyOn(ProjectFiles.prototype, "write").mockImplementation(async function (
      this: ProjectFiles,
      path,
      text,
      expected,
      options,
    ) {
      if (path === ROOM) throw new Error("disk full");
      return originalWrite.call(this, path, text, expected, options);
    });
    try {
      await expect(
        client.request({ type: "save", files: [ROOM, prefab], expectedRevision: revision }),
      ).rejects.toThrow("disk full");
    } finally {
      write.mockRestore();
    }
    expect(await onDisk(ROOM)).toBe(ORIGINAL);
    expect(await Bun.file(join(root, prefab)).exists()).toBeFalse();
    const retry = await client.request({ type: "list" });
    expect(retry.unsaved).toEqual([prefab, ROOM]);
    await client.request({ type: "save", files: [ROOM, prefab], expectedRevision: retry.revision });
    expect(JSON.parse(await onDisk(ROOM)).entities.key.prefab).toBe("prefabs/key");
    expect(JSON.parse(await onDisk(prefab)).root).toBe("key");
    expect(client.state.history.at(-1)?.label).toBe("prefab.extract");
  } finally {
    close();
  }
});

test("a writer racing a failed save keeps its bytes and the recovery conflict names the affected path", async () => {
  const second = "scenes/second.scene";
  await writeOutside(second, ORIGINAL);
  await documents.run("component.set", move("key", 8).input, "user:artist");
  await documents.run("component.set", move("key", 3, second).input, "user:artist");
  const { client, close } = await Effect.runPromise(openSession(host));
  const external = scene({
    key: { Transform2D: { x: 92 } },
    wall: { Transform2D: { x: 1, y: 2 } },
  });
  try {
    const { revision } = await client.request({ type: "list" });
    const original = ProjectFiles.prototype.write;
    using _ = spyOn(ProjectFiles.prototype, "write").mockImplementation(async function (
      this: ProjectFiles,
      path,
      text,
      expected,
      options,
    ) {
      if (path === second) {
        await Bun.write(join(root, ROOM), external);
        throw new Error("write interrupted");
      }
      return original.call(this, path, text, expected, options);
    });
    await expect(
      client.request({ type: "save", files: [ROOM, second], expectedRevision: revision }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("recovery conflict"),
      issues: [{ file: ROOM }],
    });
    expect(await onDisk(ROOM)).toBe(external);
    expect(await onDisk(second)).toBe(ORIGINAL);
    expect(client.state.status.conflicts.map(({ file }) => file)).toContain(ROOM);
  } finally {
    close();
  }
});

test("only the editor's own page can connect", async () => {
  for (const origin of ["http://evil.example", `${new URL(server.url).origin}.evil.example`]) {
    const refused = new Promise((resolve) => (socketTo(origin).onerror = () => resolve(true)));
    expect(await refused).toBe(true);
  }
  expect((await fetch(new URL(SOCKET_PATH, server.url))).status).toBe(403);
});

test("without this run's token a client learns nothing and can change nothing", async () => {
  const origin = new URL(server.url).origin;
  const received: unknown[] = [];
  let openedWrong = false;
  const socket = socketTo(origin, "guess");
  socket.onmessage = ({ data }) => received.push(data);
  socket.onopen = () => {
    openedWrong = true;
    socket.send(JSON.stringify({ id: 1, request: { type: "run", ...move("key", 99) } }));
  };
  await new Promise<void>((resolve) => {
    socket.onclose = () => resolve();
    socket.onerror = () => {};
  });
  expect(openedWrong).toBe(false);
  expect(received).toEqual([]);
  expect(documents.state.unsaved).toEqual([]);

  // A token passed only in the URL query string is rejected before upgrade.
  let openedQuery = false;
  const queryOnly = new WebSocket(
    `${new URL(SOCKET_PATH, server.url).href.replace("http", "ws")}?token=${server.token}`,
    { headers: { Origin: origin } } as never,
  );
  queryOnly.onopen = () => {
    openedQuery = true;
  };
  await new Promise<void>((resolve) => {
    queryOnly.onclose = () => resolve();
    queryOnly.onerror = () => {};
  });
  expect(openedQuery).toBe(false);

  // SessionClient using openWebSocket detects the 403 refusal and enters terminal `refused` state.
  const wsUrl = new URL(SOCKET_PATH, server.url);
  wsUrl.protocol = "ws:";
  const wrongClient = new SessionClient(
    openWebSocket(
      wsUrl,
      "guess",
      (href, protocols) =>
        new WebSocket(href, {
          headers: { Origin: origin },
          protocols: [...protocols],
        } as never),
    ),
  );
  await expect(wrongClient.ready()).rejects.toThrow();
  expect(wrongClient.state.connection).toBe("refused");
  wrongClient.dispose();

  // A valid subprotocol echoes only the protocol name.
  const valid = socketTo(origin);
  const echoedProtocol = await new Promise<string>((resolve) => {
    valid.onopen = () => {
      const proto = valid.protocol;
      valid.close();
      resolve(proto);
    };
  });
  expect(echoedProtocol).toBe(SESSION_WS_PROTOCOL);
});

test("reversed subprotocol order is refused before upgrade without echoing the credential", async () => {
  const url = new URL(SOCKET_PATH, server.url);
  const sock = await connectTcp({ host: url.hostname, port: Number(url.port) });
  const rawUpgrade = await new Promise<string>((resolve, reject) => {
    let head = "";
    sock.on("data", (chunk) => {
      head += chunk.toString("utf8");
      if (head.includes("\r\n\r\n")) {
        sock.destroy();
        resolve(head.slice(0, head.indexOf("\r\n\r\n")));
      }
    });
    sock.on("error", reject);
    sock.write(
      [
        `GET ${url.pathname} HTTP/1.1`,
        `Host: ${url.host}`,
        `Origin: ${url.origin}`,
        `Upgrade: websocket`,
        `Connection: Upgrade`,
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
        `Sec-WebSocket-Version: 13`,
        `Sec-WebSocket-Protocol: token.${server.token}, ${SESSION_WS_PROTOCOL}`,
        ``,
        ``,
      ].join("\r\n"),
    );
  });

  expect(rawUpgrade.split("\r\n")[0]).toContain("403");
  expect(rawUpgrade.toLowerCase()).not.toContain("sec-websocket-protocol");
  expect(rawUpgrade).not.toContain(server.token);
});

test("an agent joins the session that is already live, and a record left by a crash does not stop it", async () => {
  expect(((await stat(join(root, ".takten/session.json"))).mode & 0o777).toString(8)).toBe("600");
  const agent = await Effect.runPromise(openSession(host));
  expect(agent.live).toBe(true);
  await agent.client.run("component.set", move("key", 6).input);
  expect(documents.session.history.at(-1)?.source).toStartWith("agent:");
  agent.close();
  const second = await openTestHost(root);
  await expect(
    Effect.runPromise(serveSession(second.host, { port: 0, authoring: { registry } })),
  ).rejects.toThrow("already open");
  await second.dispose();

  const record = await onDisk(".takten/session.json");
  await Effect.runPromise(server.stop());
  await Bun.write(join(root, ".takten/session.json"), record);
  expect(await findSession(root)).toBeNull();
  expect(await readdir(join(root, ".takten"))).toEqual([".gitignore", "session.lock"]);
});

test("a restart with a changed registry keeps unsaved edits from being lost, and clients come back", async () => {
  const more = new ComponentRegistry()
    .register(Transform2D)
    .register(defineComponent("Health", { max: i32(10) }))
    .register(defineComponent("Armor", { value: i32(1) }));
  const agent = await Effect.runPromise(openSession(host));
  const armor = { file: ROOM, entity: "key", component: "Armor" };
  await agent.client.run("component.set", move("key", 6).input);
  await expect(Effect.runPromise(server.restart({ registry: more }))).rejects.toThrow(ROOM);
  await expect(agent.client.request({ type: "save" })).rejects.toMatchObject({
    code: "NOT_ALLOWED",
  });
  const { revision } = await agent.client.request({ type: "list" });
  await agent.client.request({ type: "save", files: [ROOM], expectedRevision: revision });
  const reconnected = waitForReconnect(agent.client);
  await Effect.runPromise(server.restart({ registry: more }));
  await reconnected;
  await agent.client.run("component.add", armor);
  expect(server.documents.state.unsaved).toEqual([ROOM]);
  agent.close();
});

test("/_session/alive WebSocket survives session.restart(), closes on session.stop(), and refuses bad origin/token before upgrade", async () => {
  const origin = new URL(server.url).origin;

  // Existing HTTP GET Bearer probe continues to return 204 / 403.
  expect(
    (
      await fetch(new URL(ALIVE_PATH, server.url), {
        headers: { Authorization: `Bearer ${server.token}` },
      })
    ).status,
  ).toBe(204);
  expect((await fetch(new URL(ALIVE_PATH, server.url))).status).toBe(403);

  // Wrong Origin and wrong/reordered subprotocol are rejected before upgrade without echoing the token.
  for (const [hdrOrigin, subprotocol] of [
    ["http://evil.example", `${SESSION_WS_PROTOCOL}, token.${server.token}`],
    [origin, `${SESSION_WS_PROTOCOL}, token.wrong`],
    [origin, `token.${server.token}, ${SESSION_WS_PROTOCOL}`],
  ] as const) {
    const url = new URL(ALIVE_PATH, server.url);
    const sock = await connectTcp({ host: url.hostname, port: Number(url.port) });
    const rawUpgrade = await new Promise<string>((resolve, reject) => {
      let head = "";
      sock.on("data", (chunk) => {
        head += chunk.toString("utf8");
        if (head.includes("\r\n\r\n")) {
          sock.destroy();
          resolve(head.slice(0, head.indexOf("\r\n\r\n")));
        }
      });
      sock.on("error", reject);
      sock.write(
        [
          `GET ${url.pathname} HTTP/1.1`,
          `Host: ${url.host}`,
          `Origin: ${hdrOrigin}`,
          `Upgrade: websocket`,
          `Connection: Upgrade`,
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==`,
          `Sec-WebSocket-Version: 13`,
          `Sec-WebSocket-Protocol: ${subprotocol}`,
          ``,
          ``,
        ].join("\r\n"),
      );
    });
    expect(rawUpgrade.split("\r\n")[0]).toContain("403");
    expect(rawUpgrade.toLowerCase()).not.toContain("sec-websocket-protocol");
    expect(rawUpgrade).not.toContain(server.token);
  }

  // Valid alive WebSocket echoes only SESSION_WS_PROTOCOL.
  const aliveWs = new WebSocket(new URL(ALIVE_PATH, server.url).href.replace("http", "ws"), {
    protocols: wsAuthProtocols(SESSION_WS_PROTOCOL, server.token),
    headers: { Origin: origin },
  } as never);
  let aliveClosed = false;
  const closedPromise = new Promise<void>((resolve) => {
    aliveWs.addEventListener("close", () => {
      aliveClosed = true;
      resolve();
    });
  });
  const echoedProtocol = await new Promise<string>((resolve, reject) => {
    aliveWs.addEventListener("open", () => resolve(aliveWs.protocol));
    aliveWs.addEventListener("error", (event) => reject(event));
  });
  expect(echoedProtocol).toBe(SESSION_WS_PROTOCOL);

  // Restarting the session drops normal session sockets, while `/_session/alive` stays connected.
  const agent = await Effect.runPromise(openSession(host));
  const reconnected = waitForReconnect(agent.client);
  await Effect.runPromise(server.restart({ registry }));
  await reconnected;
  expect(aliveClosed).toBe(false);
  expect(aliveWs.readyState).toBe(WebSocket.OPEN);
  agent.close();

  // Stopping the session closes `/_session/alive` immediately.
  await Effect.runPromise(server.stop());
  await closedPromise;
  expect(aliveClosed).toBe(true);
});

test("stop() still closes the server and /_session/alive WebSocket when .takten/session.json is corrupted or has a bad URL", async () => {
  for (const corrupted of [
    "{not-json",
    JSON.stringify({ url: "https://evil.test/", token: "x", pid: 1 }),
  ]) {
    const otherRoot = join(temp, `corrupt-${corrupted.length}`);
    await Bun.write(join(otherRoot, "takten.json"), JSON.stringify({ name: "other" }));
    await Bun.write(join(otherRoot, "src/main.ts"), "");
    const otherHost = await openTestHost(otherRoot);
    const live = await Effect.runPromise(
      serveSession(otherHost.host, { port: 0, authoring: { registry } }),
    );
    const origin = new URL(live.url).origin;
    const port = Number(new URL(live.url).port);

    const aliveWs = new WebSocket(new URL(ALIVE_PATH, live.url).href.replace("http", "ws"), {
      protocols: wsAuthProtocols(SESSION_WS_PROTOCOL, live.token),
      headers: { Origin: origin },
    } as never);
    let aliveClosed = false;
    const closedPromise = new Promise<void>((resolve) => {
      aliveWs.addEventListener("close", () => {
        aliveClosed = true;
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      aliveWs.addEventListener("open", () => resolve());
      aliveWs.addEventListener("error", (event) => reject(event));
    });

    // Corrupt `.takten/session.json` while the session is running.
    await Bun.write(join(otherRoot, ".takten/session.json"), corrupted);

    await Effect.runPromise(live.stop());
    await closedPromise;
    expect(aliveClosed).toBe(true);

    // Port must be released.
    const refused = await connectTcp({ host: "localhost", port }).then(
      (sock) => {
        sock.destroy();
        return false;
      },
      () => true,
    );
    expect(refused).toBe(true);
    await otherHost.dispose();
  }
});

test("serveSession cleans up its listener and routes if LoopbackUrl decoding fails after listen()", async () => {
  const otherRoot = join(temp, "bad-listen-url");
  await Bun.write(join(otherRoot, "takten.json"), JSON.stringify({ name: "bad-listen" }));
  await Bun.write(join(otherRoot, "src/main.ts"), "");
  const otherHost = await openTestHost(otherRoot);

  try {
    const originalListen = otherHost.host.server.listen;
    let realPort = 0;
    let stopped = false;
    using spy = spyOn(otherHost.host.server, "listen").mockImplementation((options) =>
      Effect.gen(function* () {
        const real = yield* originalListen(options);
        realPort = real.port;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stopped = true;
          }),
        );
        return { ...real, url: "http://localhost:80/" };
      }),
    );

    await expect(
      Effect.runPromise(serveSession(otherHost.host, { port: 0, authoring: { registry } })),
    ).rejects.toThrow();
    spy.mockRestore();
    expect(stopped).toBe(true);
    expect(realPort).toBeGreaterThan(0);

    // Underlying port is closed and no routes leaked, so starting a valid session on the same host succeeds.
    const closed = await connectTcp({ host: "localhost", port: realPort }).then(
      (sock) => {
        sock.destroy();
        return false;
      },
      () => true,
    );
    expect(closed).toBe(true);

    const recovered = await Effect.runPromise(
      serveSession(otherHost.host, { port: 0, authoring: { registry } }),
    );
    await Effect.runPromise(recovered.stop());
  } finally {
    await otherHost.dispose();
  }
});

test("interrupting serveSession while listen() hangs releases the port, /_session/alive, and commands plugin (#1)", async () => {
  const otherRoot = join(temp, "interrupt-serve-session");
  await Bun.write(join(otherRoot, "takten.json"), JSON.stringify({ name: "interrupt-serve" }));
  await Bun.write(join(otherRoot, "src/main.ts"), "");
  const otherHost = await openTestHost(otherRoot);

  try {
    const originalListen = otherHost.host.server.listen;
    const bound = Effect.runSync(Deferred.make<number>());
    const hang = Effect.runSync(Deferred.make<never>());

    using spy = spyOn(otherHost.host.server, "listen").mockImplementation((options) =>
      Effect.gen(function* () {
        const real = yield* originalListen(options);
        yield* Deferred.succeed(bound, real.port);
        return yield* Deferred.await(hang);
      }),
    );

    const startupFiber = Effect.runFork(
      serveSession(otherHost.host, { port: 0, authoring: { registry } }),
    );
    const boundPort = await Effect.runPromise(
      Deferred.await(bound).pipe(Effect.timeout("2 seconds")),
    );
    expect(boundPort).toBeGreaterThan(0);

    // Interrupting mid-startup must close the bound listener, remove `/_session/alive`, and unload `commands`.
    await Effect.runPromise(Fiber.interrupt(startupFiber));
    spy.mockRestore();

    const closed = await connectTcp({ host: "localhost", port: boundPort }).then(
      (sock) => {
        sock.destroy();
        return false;
      },
      () => true,
    );
    expect(closed).toBe(true);
    expect(await Effect.runPromise(otherHost.host.host.loaded())).not.toContain("commands");

    // Same host can immediately start a new session with no leftover routes or plugins.
    const recovered = await Effect.runPromise(
      serveSession(otherHost.host, { port: 0, authoring: { registry } }),
    );
    await Effect.runPromise(recovered.stop());
  } finally {
    await otherHost.dispose();
  }
});

test("interrupting openSession while waiting on the project lock leaves no leaked SQLite exclusive lock (#2)", async () => {
  const otherRoot = join(temp, "interrupt-open-session-lock");
  await Bun.write(join(otherRoot, "takten.json"), JSON.stringify({ name: "interrupt-lock" }));
  await Bun.write(join(otherRoot, "src/main.ts"), "");
  const otherHost = await openTestHost(otherRoot);

  try {
    const releaseFirst = await lockProject(otherRoot);
    const waiter = Effect.runFork(openSession(otherHost.host));
    // Let the waiter enter SQLite lock polling, then interrupt it.
    await Bun.sleep(80);
    await Effect.runPromise(Fiber.interrupt(waiter));

    // Releasing the original lock must make the lock immediately available (no leaked orphan lock).
    releaseFirst();
    await Bun.sleep(60);
    const releaseThird = await Effect.runPromise(lockProjectEffect(otherRoot, 500));
    releaseThird();
  } finally {
    await otherHost.dispose();
  }
});

test("interrupting serveSession during a slow publishSession waits and removes late .takten/session.json (#367-1)", async () => {
  const otherRoot = join(temp, "interrupt-late-publish");
  await Bun.write(join(otherRoot, "takten.json"), JSON.stringify({ name: "late-publish" }));
  await Bun.write(join(otherRoot, "src/main.ts"), "");
  const otherHost = await openTestHost(otherRoot);

  try {
    const originalPublish = addressModule.publishSession;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using spy = spyOn(addressModule, "publishSession").mockImplementation(async (dir, addr) => {
      entered.resolve();
      await release.promise;
      return originalPublish(dir, addr);
    });

    const startupFiber = Effect.runFork(
      serveSession(otherHost.host, { port: 0, authoring: { registry } }),
    );
    await entered.promise;

    // Interrupt while publishSession is suspended before writing `.takten/session.json`.
    const interruptDone = Effect.runPromise(Fiber.interrupt(startupFiber));
    // Release the in-flight publish so it completes its write/link; shutdown must drain it and delete the record.
    release.resolve();
    await interruptDone;
    spy.mockRestore();

    expect(await Bun.file(join(otherRoot, ".takten/session.json")).exists()).toBe(false);

    // A fresh serveSession on the same host succeeds immediately.
    const recovered = await Effect.runPromise(
      serveSession(otherHost.host, { port: 0, authoring: { registry } }),
    );
    await Effect.runPromise(recovered.stop());
  } finally {
    await otherHost.dispose();
  }
});

test("a failed second serveSession on the same host never unloads the active session's commands plugin (#367-2)", async () => {
  const activePort = Number(new URL(server.url).port);
  expect(await Effect.runPromise(host.host.loaded())).toContain("commands");

  // Fails at assertPortFreeEffect (before loading commands) -> active session's commands plugin stays intact.
  await expect(
    Effect.runPromise(serveSession(host, { port: activePort, authoring: { registry } })),
  ).rejects.toThrow();
  expect(await Effect.runPromise(host.host.loaded())).toContain("commands");

  // Fails on duplicate `commands` plugin load -> must NOT unload the active session's `commands` plugin.
  await expect(
    Effect.runPromise(serveSession(host, { port: 0, authoring: { registry } })),
  ).rejects.toThrow();
  expect(await Effect.runPromise(host.host.loaded())).toContain("commands");

  // Verify the original session's commands plugin still reacts to disk edits.
  const client = await connect();
  await Bun.write(join(root, "scenes/extra.scene"), ORIGINAL);
  await documents.filesChanged(["scenes/extra.scene"]);
  expect(documents.session.documents.has("scenes/extra.scene")).toBe(true);
  client.close();
});

test("commands with Schema.Json keep their enclosing schema and describe only the JSON part as unconstrained JSON", () => {
  const catalog = describeCatalog(registry, builtinCommands);
  const componentSet = catalog.commands.find(({ name }) => name === "component.set");
  expect(componentSet?.input).toEqual({
    type: "object",
    properties: {
      file: { type: "string", description: expect.any(String) },
      entity: { type: "string", description: expect.any(String) },
      component: { type: "string" },
      domain: { type: "string", enum: ["game", "presentation"] },
      fields: { type: "object", description: expect.any(String) },
    },
    required: ["file", "entity", "component", "fields"],
    additionalProperties: false,
  });
  const docWrite = catalog.commands.find(({ name }) => name === "document.write");
  expect(docWrite?.input).toEqual({
    type: "object",
    properties: {
      file: { type: "string", description: expect.any(String) },
      document: {},
    },
    required: ["file", "document"],
    additionalProperties: false,
  });

  const protoId = Schema.String.annotate({ identifier: "__proto__" });
  const withProto = describeCatalog(registry, [
    defineCommand(
      "test.proto",
      "Uses a __proto__ definition.",
      Schema.Struct({ id: protoId }),
      () => {},
    ),
  ]);
  expect(Object.hasOwn(withProto.definitions, "__proto__")).toBe(true);
  expect(withProto.definitions["__proto__"]).toEqual({ type: "string" });
});

test("a command with an unrepresentable leaf keeps its enclosing JSON Schema and notes only the leaf, while other exporter errors fail by command name", async () => {
  const untold = defineCommand(
    "test.untold",
    "Takes what JSON Schema cannot say.",
    Schema.Struct({
      x: Schema.Finite,
      when: Schema.optionalKey(Schema.Date),
    }),
    (draft, { x }) => {
      draft.set(ROOM, ["entities", "key", "Transform2D", "x"], x);
    },
  );
  const broken = defineCommand(
    "test.broken",
    "Throws an unexpected exporter error.",
    Schema.Struct({
      x: Schema.String.check(
        Schema.makeFilter(() => true, {
          toJsonSchema: () => {
            throw new Error("Duplicate schema id");
          },
        }),
      ),
    }),
    () => {},
  );
  const agent = await Effect.runPromise(openSession(host));
  await expect(Effect.runPromise(server.restart({ registry, commands: [broken] }))).rejects.toThrow(
    /"test\.broken".*Duplicate schema id/,
  );
  const reconnected = waitForReconnect(agent.client);
  await Effect.runPromise(server.restart({ registry, commands: [untold] }));
  await reconnected;
  const info = agent.client.state.catalog.commands.find(({ name }) => name === "test.untold");
  expect(info).toEqual({
    name: "test.untold",
    description: "Takes what JSON Schema cannot say.",
    input: {
      type: "object",
      properties: {
        x: { type: "number" },
        when: {
          description: expect.stringContaining("a valid Date cannot be represented in JSON Schema"),
        },
      },
      required: ["x"],
      additionalProperties: false,
    },
  });
  await expect(agent.client.run("test.untold", { x: "bad" })).rejects.toThrow("Expected number");
  await agent.client.run("test.untold", { x: 42 });
  expect(
    server.documents.session.resolve(ROOM).entities.get("key")?.components.Transform2D,
  ).toEqual({ x: 42 });
  agent.close();
});

test("a drag is saved as the one value it ended with; undo and save restore the file byte for byte", async () => {
  const client = await connect();
  await client.send({ type: "begin", label: "move" });
  for (const x of [6, 7, 8]) await client.send({ type: "update", commands: [move("key", x)] });
  expect(await client.send({ type: "save" })).toBe("TRANSACTION_OPEN");
  await client.send({ type: "commit" });
  expect(client.status.unsaved).toEqual([ROOM]);
  expect(await onDisk(ROOM)).toBe(ORIGINAL);

  expect(await client.send({ type: "save" })).toBeNull();
  expect(await onDisk(ROOM)).toBe(ORIGINAL.replace(`"x": 5`, `"x": 8`));
  expect(client.status.unsaved).toEqual([]);

  await client.send({ type: "undo" });
  expect(client.status).toMatchObject({ unsaved: [ROOM], canUndo: false, canRedo: true });
  await client.send({ type: "save" });
  expect(await onDisk(ROOM)).toBe(ORIGINAL);
});

test("a save has all that was sent before it, and nothing of what comes after", async () => {
  const client = await connect();
  const x = async () => JSON.parse(await onDisk(ROOM)).entities.key.Transform2D.x;
  const drag = (value: number): SessionRequest[] => [
    { type: "begin", label: "move" },
    { type: "update", commands: [move("key", value)] },
    { type: "commit" },
  ];
  // Nobody waits for an answer: the second save comes while the first one writes, with a drag right after each.
  const requests: SessionRequest[] = [
    ...drag(6),
    { type: "save" },
    ...drag(7),
    { type: "save" },
    // This one goes on.
    ...drag(8).slice(0, 2),
  ];
  const codes = await Promise.all(requests.map((request) => client.send(request)));
  expect(codes.filter((code) => code !== null)).toEqual([]);
  expect(await x()).toBe(7);
  // Its own write comes back from the watcher.
  await documents.filesChanged([ROOM]);
  await client.send({ type: "commit" });
  expect(documents.state).toEqual({ unsaved: [ROOM], conflicts: [], diskProblems: [] });
  expect(await client.send({ type: "save" })).toBeNull();
  expect([await x(), documents.state]).toEqual([
    8,
    { unsaved: [], conflicts: [], diskProblems: [] },
  ]);
});

test("a file that is edited while others are saved is not written over what somebody else wrote", async () => {
  const other = "scenes/other.scene";
  await writeOutside(other, ORIGINAL);
  const { session } = documents;
  const edit = (x: number, file: string) => {
    const { name, input } = move("key", x, file);
    session.run(name, input, "agent:1");
  };
  edit(6, ROOM);
  // The watcher has not told about it yet.
  const theirs = ORIGINAL.replace(`"x": 5`, `"x": 9`);
  await Bun.write(join(root, other), theirs);
  const saving = documents.save();
  // It has begun by now, and is not done.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  edit(7, other);
  await saving;
  expect(await onDisk(other)).toBe(theirs);
  await documents.filesChanged([other]);
  expect(documents.state.conflicts).toMatchObject([{ file: other }]);
});

test("a client that disconnects in the middle of a drag leaves no change and does not block the others", async () => {
  const [gone, other] = [await connect(), await connect()];
  await gone.send({ type: "begin", label: "move" });
  await gone.send({ type: "update", commands: [move("key", 99)] });
  expect(await other.send({ type: "run", ...move("wall", 3) })).toBe("TRANSACTION_OPEN");
  expect(await other.send({ type: "commit" })).toBe("TRANSACTION_CLOSED");
  gone.close();
  await other.until((status) => status.busy === null);
  expect(other.status).toMatchObject({ unsaved: [], canUndo: false, busy: null });
  expect(await other.send({ type: "run", ...move("wall", 3) })).toBeNull();
  await other.send({ type: "save" });
  expect(await onDisk(ROOM)).toBe(ORIGINAL.replace(`"x": 1`, `"x": 3`));
});

test("a client that disconnects while its drag waits for a save does not block the others either", async () => {
  const [gone, other] = [await connect(), await connect()];
  await gone.send({ type: "run", ...move("key", 6) });
  void gone.send({ type: "save" });
  void gone.send({ type: "begin", label: "move" });
  void gone.send({ type: "update", commands: [move("key", 99)] });
  gone.close();
  await other.until((status) => status.unsaved.length === 0);
  await documents.filesChanged([ROOM]);
  await other.catchUp();
  expect(await other.send({ type: "run", ...move("wall", 3) })).toBeNull();
  await other.send({ type: "save" });
  expect(await onDisk(ROOM)).toBe(ORIGINAL.replace(`"x": 5`, `"x": 6`).replace(`"x": 1`, `"x": 3`));
});

test("each client undoes its own steps", async () => {
  const [one, two] = [await connect(), await connect()];
  await one.send({ type: "run", ...move("key", 6) });
  await two.send({ type: "run", ...move("wall", 3) });
  await one.send({ type: "undo" });
  expect(one.status.canUndo).toBe(false);
  await two.send({ type: "save" });
  expect(await onDisk(ROOM)).toBe(ORIGINAL.replace(`"x": 1`, `"x": 3`));
});

test("one step can be taken back on its own, unless a later one changed the same value", async () => {
  const user = await connect();
  const steps = () => documents.session.history;
  const x = (entity: string) =>
    documents.session.resolve(ROOM).entities.get(entity)?.components["Transform2D"];
  await user.send({ type: "run", ...move("key", 7) });
  await user.send({ type: "run", ...move("wall", 3) });
  const first = steps()[0]?.id as number;
  expect(await user.send({ type: "undoStep", step: first })).toBeNull();
  expect([x("key"), x("wall")]).toEqual([{ x: 5 }, { x: 3, y: 2 }]);
  // Like any other step it can be undone.
  await user.send({ type: "undo" });
  expect(x("key")).toEqual({ x: 7 });

  await user.send({ type: "run", ...move("key", 9) });
  expect(await user.send({ type: "undoStep", step: first })).toBe("CONFLICT");
  expect(x("key")).toEqual({ x: 9 });
});

test("a step that made a prefab together with a scene that uses it can be taken back", async () => {
  const user = await connect();
  const [prefab, level] = ["prefabs/foe.prefab", "scenes/level.scene"];
  const write = (file: string, document: JsonObject) => ({
    name: "document.write",
    input: { file, document },
  });
  await user.send({ type: "begin", label: "new level" });
  const commands = [
    write(prefab, { root: "body", entities: { body: { Health: {} } } }),
    write(level, { entities: { foe: { prefab: "prefabs/foe" } } }),
  ];
  expect(await user.send({ type: "update", commands })).toBeNull();
  await user.send({ type: "commit" });
  const has = () => [prefab, level].map((file) => documents.session.documents.has(file));
  expect(has()).toEqual([true, true]);
  const step = documents.session.history[0]?.id as number;
  expect(await user.send({ type: "undoStep", step })).toBeNull();
  expect(has()).toEqual([false, false]);
});

test("a step that made a prefab is not taken back after its instance was changed", async () => {
  const user = await connect();
  const prefab = "prefabs/key.prefab";
  const run = (name: string, input: object) =>
    user.send({ type: "run", name, input: { file: ROOM, entity: "key", ...input } });
  expect(await run("prefab.extract", { prefab: "prefabs/key" })).toBeNull();
  const step = documents.session.history.at(-1)?.id as number;
  const change = { component: "Transform2D", fields: { x: 7 } };
  expect(await run("component.set", change)).toBeNull();
  const before = documents.session.documents;
  expect(await user.send({ type: "undoStep", step })).toBe("CONFLICT");
  expect(documents.session.documents).toBe(before);
  expect(before.has(prefab)).toBe(true);
});

test("nothing outside the project is written, not even through a link", async () => {
  const client = await connect();
  const write = (file: string) =>
    client.send({
      type: "run",
      name: "document.write",
      input: { file, document: { entities: {} } },
    });
  for (const file of ["../a.scene", join(temp, "a.scene"), "scenes/../../a.scene"]) {
    expect(await write(file)).toBe("OUTSIDE_PROJECT");
  }
  await mkdir(join(temp, "elsewhere"));
  expect(await write("link/a.scene")).toBeNull();
  await symlink(join(temp, "elsewhere"), join(root, "link"));
  expect(await write("link/b.scene")).toBe("OUTSIDE_PROJECT");
  expect(await client.send({ type: "save" })).toBe("NOT_SAVED");
  expect((await readdir(temp)).sort()).toEqual(["elsewhere", "game"]);
  expect(await readdir(join(temp, "elsewhere"))).toEqual([]);
});

test("a linked .takten folder does not take the token or temporary files out of the project", async () => {
  const elsewhere = join(temp, "elsewhere");
  const other = join(temp, "other");
  await mkdir(elsewhere);
  await Bun.write(join(other, "takten.json"), JSON.stringify({ name: "other" }));
  await symlink(elsewhere, join(other, ".takten"));
  await expect(publishSession(other, server)).rejects.toThrow("outside the project");
  const files = await ProjectFiles.open(other);
  await expect(files.write("a.scene", "{}", null)).rejects.toThrow("outside the project");
  expect(await readdir(elsewhere)).toEqual([]);
});

test("a file changed outside is taken over, as a step that the user's undo does not touch", async () => {
  const client = await connect();
  await client.send({ type: "run", ...move("wall", 3) });
  await client.send({ type: "save" });
  const outside = (await onDisk(ROOM)).replace(`"x": 5`, `"x": 50`);
  await writeOutside(ROOM, outside);
  await client.catchUp();
  expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
  await client.send({ type: "undo" });
  await client.send({ type: "save" });
  expect(await onDisk(ROOM)).toBe(ORIGINAL.replace(`"x": 5`, `"x": 50`));
});

test("an outside change to a file with unsaved edits is a conflict, also when only the save notices it", async () => {
  const outside = ORIGINAL.replace(`"x": 5`, `"x": 50`);
  const client = await connect();
  await client.send({ type: "run", ...move("key", 6) });
  // Not reported by the watcher yet.
  await Bun.write(join(root, ROOM), outside);
  expect(await client.send({ type: "save" })).toBe("NOT_SAVED");
  expect(await onDisk(ROOM)).toBe(outside);
  expect(client.status).toMatchObject({
    unsaved: [ROOM],
    conflicts: [{ file: ROOM, reason: "changed" }],
  });

  const decide = (keep: "editor" | "disk") =>
    client.send({
      type: "resolveConflict",
      file: ROOM,
      keep,
      seen: client.status.conflicts[0]?.version ?? "none",
    });
  await decide("editor");
  expect(client.status.conflicts).toEqual([]);
  await client.send({ type: "save" });
  expect(await onDisk(ROOM)).toBe(ORIGINAL.replace(`"x": 5`, `"x": 6`));

  await client.send({ type: "run", ...move("key", 7) });
  await writeOutside(ROOM, outside);
  await client.catchUp();
  await decide("disk");
  expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
  const keyX = () => documents.session.resolve(ROOM).entities.get("key")?.components.Transform2D;
  expect(keyX()).toEqual({ x: 50 });

  // Taking the disk version is a step like any other, so what it dropped can come back.
  expect(await client.send({ type: "undo" })).toBeNull();
  expect(keyX()).toEqual({ x: 7 });
  expect(client.status.unsaved).toEqual([ROOM]);
  expect(await client.send({ type: "undo" })).toBeNull();
  expect(keyX()).toEqual({ x: 6 });
});

describe("an outside change to a file with unsaved edits", () => {
  const placed = (x: number, y: number, wall: number) =>
    scene({ key: { Transform2D: { x, y } }, wall: { Transform2D: { x: wall, y: 2 } } });
  const conflict = (editor: number, disk: number) => ({
    path: ["entities", "key", "Transform2D", "x"],
    editor,
    disk,
  });

  test("to another field is merged without a question, reaches the disk, and survives undo", async () => {
    const client = await connect();
    await client.send({ type: "run", ...move("key", 6) });
    await Bun.write(join(root, ROOM), placed(5, 9, 30));
    expect(await client.send({ type: "save" })).toBeNull();
    expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
    expect(await onDisk(ROOM)).toBe(placed(6, 9, 30));
    expect(documents.session.history.map(({ source }) => source.split(":")[0])).toEqual([
      "user",
      "file",
    ]);

    await client.send({ type: "undo" });
    await client.send({ type: "save" });
    expect(await onDisk(ROOM)).toBe(placed(5, 9, 30));
  });

  test("to the same field asks, and until then nothing of either side is lost or written", async () => {
    const client = await connect();
    await client.send({ type: "run", ...move("key", 6) });
    await client.send({ type: "run", ...move("wall", 3) });
    await writeOutside(ROOM, placed(50, 9, 1));
    expect(await client.send({ type: "save" })).toBe("NOT_SAVED");
    expect(await onDisk(ROOM)).toBe(placed(50, 9, 1));
    expect(client.status.conflicts).toMatchObject([
      { file: ROOM, reason: "changed", places: [conflict(6, 50)], steps: 2 },
    ]);

    // The watcher reports the same file again, then somebody changes something else and breaks it in between.
    await documents.filesChanged([ROOM]);
    await writeOutside(ROOM, "{");
    await writeOutside(ROOM, placed(50, 10, 1));
    await client.catchUp();
    expect(client.status.conflicts).toMatchObject([{ places: [conflict(6, 50)] }]);

    const decide = { type: "resolveConflict", file: ROOM, keep: "editor" } as const;
    expect(await client.send({ ...decide, seen: [conflict(6, 50)] })).toBeNull();
    expect(client.status.conflicts).toEqual([]);
    expect(await client.send({ type: "save" })).toBeNull();
    expect(await onDisk(ROOM)).toBe(placed(6, 10, 3));
  });

  test("can be decided for the disk as a step that can be undone, while other places stay open", async () => {
    const client = await connect();
    await client.send({ type: "run", ...move("key", 6) });
    await client.send({ type: "run", ...move("wall", 3) });
    await writeOutside(ROOM, placed(50, 0, 30));
    await client.catchUp();
    const wall = { path: ["entities", "wall", "Transform2D", "x"], editor: 3, disk: 30 };
    expect(client.status.conflicts).toMatchObject([{ places: [conflict(6, 50), wall] }]);
    const decide = { type: "resolveConflict", file: ROOM, keep: "disk" } as const;
    await client.send({ ...decide, seen: [conflict(6, 50)] });
    expect(client.status.conflicts).toMatchObject([{ places: [wall] }]);
    const x = (entity: string) =>
      documents.session.resolve(ROOM).entities.get(entity)?.components.Transform2D?.["x"];
    expect([x("key"), x("wall")]).toEqual([50, 3]);
    expect(await client.send({ type: "undo" })).toBeNull();
    expect(x("key")).toBe(6);
  });

  test("is not decided by a choice between values that are not the current ones any more", async () => {
    const client = await connect();
    await client.send({ type: "run", ...move("key", 6) });
    await writeOutside(ROOM, placed(50, 2, 1));
    // Not reported by the watcher yet.
    await Bun.write(join(root, ROOM), placed(51, 2, 1));
    for (const keep of ["editor", "disk"] as const) {
      const seen = [conflict(6, 50)];
      const answer = await client.send({ type: "resolveConflict", file: ROOM, keep, seen });
      expect(answer).toBe("OUTDATED");
    }
    expect(client.status.conflicts).toMatchObject([{ places: [conflict(6, 51)] }]);
    expect(await onDisk(ROOM)).toBe(placed(51, 2, 1));
  });

  test("is answered before what the same client sends after that, also if the answer is refused", async () => {
    const [client, other] = [await connect(), await connect()];
    await writeOutside("scenes/other.scene", ORIGINAL);
    await other.send({ type: "run", ...move("key", 1, "scenes/other.scene") });
    await client.send({ type: "run", ...move("key", 6) });
    await writeOutside(ROOM, placed(50, 2, 1));
    await client.catchUp();
    const decide = { type: "resolveConflict", file: ROOM, keep: "disk" } as const;
    const { version = "" } = client.status.conflicts[0] ?? {};
    const edit = (x: number) => client.send({ type: "run", ...move("key", x) });
    const { write } = ProjectFiles.prototype;
    const held = Promise.withResolvers<void>();
    using _ = spyOn(ProjectFiles.prototype, "write").mockImplementation(async function (
      this: ProjectFiles,
      ...args
    ) {
      await held.promise;
      await write.apply(this, args);
    });
    const saving = other.send({ type: "save" });
    const codes = [client.send({ ...decide, seen: version }), edit(7)];
    codes.push(client.send({ ...decide, seen: version }), edit(8));
    // All of it has arrived while the save writes.
    const third = await connect();
    await third.catchUp();
    held.resolve();
    expect(await saving).toBe("NOT_SAVED");
    expect(await Promise.all(codes)).toEqual([null, null, "OUTDATED", null]);
    const steps = documents.session.history.map(({ label }) => label);
    expect(steps.slice(-3)).toEqual(["document.write", "component.set", "component.set"]);
    const { components } = documents.session.resolve(ROOM).entities.get("key") ?? {};
    expect(components?.Transform2D).toMatchObject({ x: 8 });
  });

  test("that only fits without them is a choice between the whole files", async () => {
    const client = await connect();
    await client.send({
      type: "run",
      name: "entity.create",
      input: { file: ROOM, entity: "lamp", parent: "wall", components: {} },
    });
    const outside = scene({ key: { Transform2D: { x: 5 } } });
    await writeOutside(ROOM, outside);
    expect(await client.send({ type: "save" })).toBe("NOT_SAVED");
    expect(client.status.conflicts).toMatchObject([{ file: ROOM, places: [] }]);
    expect(await onDisk(ROOM)).toBe(outside);
    expect(documents.session.resolve(ROOM).entities.has("lamp")).toBe(true);
  });
});

test("an outside change during a drag waits for its end, and is no conflict if the drag is cancelled", async () => {
  const outside = ORIGINAL.replace(`"x": 1`, `"x": 10`);
  const client = await connect();
  await client.send({ type: "begin", label: "move" });
  await client.send({ type: "update", commands: [move("key", 6)] });
  await writeOutside(ROOM, outside);
  await client.catchUp();
  expect(client.status.conflicts).toEqual([]);
  await client.send({ type: "bail" });
  // Joins the queue behind the takeover that the end of the drag started.
  await documents.filesChanged([ROOM]);
  await client.catchUp();
  expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
  expect(documents.session.resolve(ROOM).entities.get("wall")?.components).toEqual({
    Transform2D: { x: 10, y: 2 },
  });
});

test("a file that becomes invalid keeps the last good document and is never overwritten by a save", async () => {
  const client = await connect();
  const broken = ORIGINAL.replace(`"Transform2D"`, `"Transfrom2D"`);
  await writeOutside(ROOM, broken);
  await client.catchUp();
  expect(client.status.conflicts).toMatchObject([
    { file: ROOM, reason: "invalid", issues: [{ path: "/entities/key/Transfrom2D" }] },
  ]);
  await client.send({ type: "run", ...move("key", 6) });
  await client.send({ type: "save" });
  expect(await onDisk(ROOM)).toBe(broken);

  await client.send({ type: "undo" });
  await writeOutside(ROOM, ORIGINAL);
  await client.catchUp();
  expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
});

test("the watcher brings in a new scene, and a folder that is deleted takes its scenes along", async () => {
  await Bun.write(join(root, "levels/one.scene"), scene({ door: {} }));
  while (!documents.session.documents.has("levels/one.scene")) await Bun.sleep(5);
  await rm(join(root, "levels"), { recursive: true });
  while (documents.session.documents.has("levels/one.scene")) await Bun.sleep(5);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
});

test("a scene and the prefab it needs can arrive together, in any order", async () => {
  const client = await connect();
  const prefab = "prefabs/slime.prefab";
  await Bun.write(join(root, prefab), JSON.stringify({ root: "body", entities: { body: {} } }));
  await Bun.write(join(root, ROOM), scene({ a: { prefab: "prefabs/slime" } }));
  await documents.filesChanged([ROOM, prefab]);
  await client.catchUp();
  expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
  expect([...documents.session.resolve(ROOM).entities.keys()]).toEqual(["a/body"]);
});

describe("renaming files", () => {
  const PICTURE = "assets/foes/slime.png";
  const PREFAB = "prefabs/slime.prefab";
  /** Not formatted as the engine would. */
  const SLIME = `{"root":"body","entities":{"body":{"Look":{"texture":"foes/slime.png"}}}}`;

  beforeEach(async () => {
    await Bun.write(join(root, PICTURE), "the picture");
    await Bun.write(join(root, PREFAB), SLIME);
    await documents.filesChanged([PREFAB]);
  });

  const rename = (from: string, to: string): SessionRequest => ({
    type: "run",
    name: "asset.rename",
    input: { from, to },
  });
  const exists = (file: string) => Bun.file(join(root, file)).exists();
  test("preview and commit share authority for prefab conflicts, exclusive moves and rejected batches", async () => {
    const agent = await Effect.runPromise(openSession(host));
    const editor = await connect();
    try {
      const { client } = agent;
      const edit = (size: number) => ({
        name: "component.set",
        input: { file: PREFAB, entity: "body", component: "Look", fields: { size } },
      });
      const batch = { label: "resize", commands: [edit(2)] };
      const plan = await client.request({ type: "preview", ...batch });
      expect(plan.affectedFiles).toContain(PREFAB);
      expect(plan.operation).toBeString();
      const before = client.state.history.length;
      expect(await editor.send({ type: "run", ...edit(3) })).toBeNull();
      const { revision } = await client.request({ type: "snapshot" });
      for (const type of ["preview", "edit"] as const) {
        await expect(
          client.request({ type, ...batch, expectedRevision: plan.revision }),
        ).rejects.toMatchObject({ code: "CONFLICT", currentRevision: revision });
        await expect(
          client.request({
            type,
            label: "mixed",
            commands: [
              edit(4),
              { name: "asset.rename", input: { from: PICTURE, to: "assets/new.png" } },
            ],
            expectedRevision: revision,
          }),
        ).rejects.toThrow(/asset.rename.*only command/);
        await expect(
          client.request({
            type,
            label: "refused",
            commands: [edit(4), move("missing", 1)],
            expectedRevision: revision,
          }),
        ).rejects.toThrow("missing");
      }
      expect(await exists(PICTURE)).toBeTrue();
      expect(client.state.history).toHaveLength(before + 1);
      expect(client.state.status.depth).toBe(0);
      expect(await client.read(PREFAB)).toMatchObject({
        content: { entities: { body: { Look: { size: 3 } } } },
      });
      expect(await onDisk(PREFAB)).toBe(SLIME);
      const updated = await client.request({
        type: "preview",
        ...batch,
        expectedRevision: revision,
      });
      const receipt = await client.request({ type: "edit", ...batch, expectedRevision: revision });
      expect(receipt.operation).toBe(updated.operation);
      expect(client.state.status.undoLabel).toBe("resize");
      await client.request({ type: "undo" });
      expect(await client.read(PREFAB)).toMatchObject({
        content: { entities: { body: { Look: { size: 3 } } } },
      });
    } finally {
      editor.close();
      agent.close();
    }
  });
  /** Once the watcher has reported what happened. */
  const settle = async () => {
    await Bun.sleep(300);
    await documents.filesChanged([""]);
  };
  test("moves the file, saves what names it, and reaches every client; undo brings back the same bytes", async () => {
    const client = await connect();
    const other = await Effect.runPromise(openSession(host));
    expect(await client.send(rename("assets/foes", "assets/enemies/wet"))).toBe(null);
    expect(await onDisk("assets/enemies/wet/slime.png")).toBe("the picture");
    expect(await exists("assets/foes")).toBe(false);
    expect(await onDisk(PREFAB)).toContain("enemies/wet/slime.png");

    expect(await client.send(rename(PREFAB, "prefabs/blob.prefab"))).toBe(null);
    await settle();
    await client.catchUp();
    expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
    // Answered after everything that was sent before.
    await other.client.request({ type: "list" });
    const { documents: seen, history } = other.client.state;
    expect([...seen.keys()].sort()).toEqual(["prefabs/blob.prefab", ROOM]);
    expect(history.at(-1)?.moves).toEqual([{ from: PREFAB, to: "prefabs/blob.prefab" }]);

    await client.send({ type: "undo" });
    await client.send({ type: "undo" });
    expect(await onDisk(PICTURE)).toBe("the picture");
    expect(await onDisk(PREFAB)).toBe(SLIME);
    expect(await exists("assets/enemies")).toBe(false);
    await settle();
    await client.catchUp();
    expect(client.status).toMatchObject({ unsaved: [], conflicts: [] });
    other.close();
  });

  test("writes the new name into a document with unsaved edits but not those, and refuses to move one", async () => {
    const client = await connect();
    const bigger = {
      name: "component.set",
      input: { file: PREFAB, entity: "body", component: "Look", fields: { size: 2 } },
    };
    await client.send({ type: "run", ...bigger });
    expect(await client.send(rename(PREFAB, "prefabs/blob.prefab"))).toBe("UNSAVED_FILE");
    await client.send(rename(PICTURE, "assets/blob.png"));
    const look = { Look: { texture: "blob.png" } };
    expect(JSON.parse(await onDisk(PREFAB)).entities).toEqual({ body: look });
    expect(client.status.unsaved).toEqual([PREFAB]);
  });

  test("an edit sent right after it, and a save that is still writing, do not bring back the old name", async () => {
    const client = await connect();
    await client.send({ type: "run", ...move("wall", 3) });
    const replies = [
      client.send({ type: "save" }),
      client.send(rename(ROOM, "scenes/hall.scene")),
      client.send({ type: "run", ...move("wall", 4, "scenes/hall.scene") }),
      client.send({ type: "save" }),
    ];
    expect(await Promise.all(replies)).toEqual([null, null, null, null]);
    expect(await readdir(join(root, "scenes"))).toEqual(["hall.scene"]);
    expect(await onDisk("scenes/hall.scene")).toContain(`"x": 4`);
  });

  test("changes only the case of a name, and does not replace another file", async () => {
    const client = await connect();
    expect(await client.send(rename("assets/foes", "assets/Foes"))).toBe(null);
    expect(await client.send(rename("assets/Foes/slime.png", "assets/Foes/Slime.png"))).toBe(null);
    expect(await readdir(join(root, "assets"))).toEqual(["Foes"]);
    expect(await readdir(join(root, "assets/Foes"))).toEqual(["Slime.png"]);
    await Bun.write(join(root, "assets/other.png"), "another picture");
    expect(await client.send(rename("assets/Foes/Slime.png", "assets/other.png"))).toBe(
      "TARGET_EXISTS",
    );
    expect(await onDisk("assets/other.png")).toBe("another picture");
  });

  test("does not leave the project, neither by its path nor through a link", async () => {
    const client = await connect();
    await mkdir(join(temp, "elsewhere"));
    await symlink(join(temp, "elsewhere"), join(root, "assets/link"));
    expect(await client.send(rename(PICTURE, "../elsewhere/a.png"))).toBe("OUTSIDE_PROJECT");
    expect(await client.send(rename(PICTURE, "assets/link/a.png"))).not.toBe(null);
    expect(await readdir(join(temp, "elsewhere"))).toEqual([]);
    expect(await onDisk(PICTURE)).toBe("the picture");
    expect(await onDisk(PREFAB)).toBe(SLIME);
  });

  test("a restart waits for a rename that is writing, and what was sent to the old session after it is not done", async () => {
    const [begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const { write } = Bun;
    using _write = spyOn(Bun, "write").mockImplementation((async (
      ...args: Parameters<typeof write>
    ) => {
      const dest = args[0];
      const isStagedPart =
        typeof dest === "string"
          ? dest.includes("/.takten/.takten-")
          : dest instanceof Blob && (!("name" in dest) || dest.name === undefined);
      if (isStagedPart) {
        begun.resolve();
        await go.promise;
      }
      return write(...args);
    }) as typeof write);
    const client = await connect();
    void client.send(rename(PICTURE, "assets/foes/blob.png"));
    await begun.promise;
    // The picture has its new name, and what names it has not.
    expect([await exists("assets/foes/blob.png"), await onDisk(PREFAB)]).toEqual([true, SLIME]);
    const restarting = Effect.runPromise(server.restart({ registry }));
    const late = await connect();
    void late.send(rename(ROOM, "scenes/late.scene"));
    await Bun.sleep(50);
    go.resolve();
    await restarting;
    await Bun.sleep(300);
    await server.documents.filesChanged([""]);

    expect(await onDisk(PREFAB)).toContain("foes/blob.png");
    expect(await readdir(join(root, "scenes"))).toEqual(["room.scene"]);
    const { session, state } = server.documents;
    expect(JSON.stringify(session.documents.get(PREFAB))).toContain("foes/blob.png");
    expect(session.history).toEqual([]);
    expect(state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  });

  test("a session that is replaced does nothing more, also if the one after it cannot start", async () => {
    const failing = documents.replace(
      () => Promise.resolve(),
      () => Promise.reject(new Error("cannot start")),
    );
    const late = documents.run("asset.rename", { from: PICTURE, to: "assets/late.png" }, "user:a");
    await expect(failing).rejects.toThrow("cannot start");
    await expect(late).rejects.toBeInstanceOf(SessionEndedError);
    expect([await exists(PICTURE), await exists("assets/late.png")]).toEqual([true, false]);
  });
});
