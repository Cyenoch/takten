import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Source } from "@takten/commands";
import { ComponentRegistry, entitiesOf } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { createHostEffect, type ToolHost } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { openWebSocket, RequestError, SessionClient, SOCKET_PATH } from "./client";
import { serveSession, type LiveSession } from "./live";

const ROOM = "scenes/room.scene";
const registry = new ComponentRegistry().register(Transform2D);
const ORIGINAL = `${JSON.stringify(
  {
    entities: {
      hero: { Transform2D: { x: 1, y: 2 } },
      wall: { Transform2D: { x: 10, y: 20 } },
    },
  },
  null,
  2,
)}\n`;

let root: string;
let hostScope: Scope.Closeable;
let host: ToolHost;
let server: LiveSession;
const activeClients: SessionClient[] = [];

function connectClient(target: LiveSession, previous: Source | null = null): SessionClient {
  const wsUrl = new URL(SOCKET_PATH, target.url);
  wsUrl.protocol = "ws:";
  const origin = new URL(target.url).origin;
  const client = new SessionClient(
    openWebSocket(
      wsUrl,
      target.token,
      (href, protocols) =>
        new WebSocket(href, {
          headers: { Origin: origin },
          protocols: [...protocols],
        } as never),
    ),
    previous,
  );
  activeClients.push(client);
  return client;
}

const heroX = (client: SessionClient): number | undefined => {
  const doc = client.state.documents.get(ROOM);
  if (!doc) return undefined;
  return (entitiesOf(doc)["hero"]?.["Transform2D"] as { readonly x?: number } | undefined)?.x;
};

const setHeroX = (x: number) => ({
  file: ROOM,
  entity: "hero",
  component: "Transform2D",
  fields: { x },
});

async function startServer(maxUndoDepth?: number): Promise<LiveSession> {
  return Effect.runPromise(
    serveSession(host, {
      port: 0,
      authoring: { registry },
      ...(maxUndoDepth !== undefined ? { maxUndoDepth } : {}),
    }),
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "takten-session-undo-"));
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "undo-test" }));
  await Bun.write(join(root, "src/main.ts"), "");
  await Bun.write(join(root, ROOM), ORIGINAL);
  hostScope = Effect.runSync(Scope.make());
  host = await Effect.runPromise(createHostEffect().pipe(Scope.provide(hostScope)));
  await Effect.runPromise(host.project.open(root));
  server = await startServer();
});

afterEach(async () => {
  while (activeClients.length > 0) {
    activeClients.pop()!.dispose();
  }
  await Effect.runPromise(server.stop());
  await Effect.runPromise(Scope.close(hostScope, Exit.void));
  await rm(root, { recursive: true, force: true });
});

test("records edits -> undo -> redo -> new edit clears redo stack and broadcasts metadata", async () => {
  const client = connectClient(server);
  await client.ready();
  expect(client.state.status).toMatchObject({
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    depth: 0,
    revision: 0,
  });

  await client.run("component.set", setHeroX(5));
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: false,
    undoLabel: "component.set",
    redoLabel: null,
    depth: 1,
    revision: 1,
  });

  const drag = client.drag("move hero");
  drag.update([{ name: "component.set", input: setHeroX(12) }]);
  await drag.commit();
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: false,
    undoLabel: "move hero",
    redoLabel: null,
    depth: 2,
    revision: 2,
  });

  await client.run("entity.create", { file: ROOM, entity: "crate" });
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: false,
    undoLabel: "entity.create",
    redoLabel: null,
    depth: 3,
    revision: 3,
  });

  // Undo twice: "entity.create" then "move hero".
  await client.request({ type: "undo" });
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: true,
    undoLabel: "move hero",
    redoLabel: "entity.create",
    depth: 2,
    revision: 4,
  });
  expect(heroX(client)).toBe(12);

  await client.request({ type: "undo" });
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: true,
    undoLabel: "component.set",
    redoLabel: "move hero",
    depth: 1,
    revision: 5,
  });
  expect(client.state.status.redoIds).toHaveLength(2);
  expect(heroX(client)).toBe(5);

  // Redo once: "move hero" comes back; "entity.create" remains on redo stack.
  await client.request({ type: "redo" });
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: true,
    undoLabel: "move hero",
    redoLabel: "entity.create",
    depth: 2,
    revision: 6,
  });
  expect(client.state.status.redoIds).toHaveLength(1);
  expect(heroX(client)).toBe(12);

  // New mutation clears the redo stack deterministically.
  await client.run("component.set", setHeroX(99));
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: false,
    undoLabel: "component.set",
    redoLabel: null,
    redoIds: [],
    depth: 3,
    revision: 7,
  });
  expect(heroX(client)).toBe(99);

  // Redo is now a clean no-op.
  await client.request({ type: "redo" });
  expect(heroX(client)).toBe(99);
  expect(client.state.status.canRedo).toBe(false);
});

test("survives frontend client disconnect + reconnect with previous id AND fresh client hydration", async () => {
  // 1. Pre-reload client makes two edits (one saved to disk, one unsaved) and disconnects.
  const first = connectClient(server);
  await first.ready();
  const originalSource = first.state.source!;
  expect(originalSource).toStartWith("user:");

  const drag = first.drag("drag hero");
  drag.update([{ name: "component.set", input: setHeroX(25) }]);
  await drag.commit();
  await first.request({ type: "save" });
  expect(await Bun.file(join(root, ROOM)).text()).toContain('"x": 25');

  await first.run("component.set", setHeroX(40));
  expect(first.state.status).toMatchObject({
    canUndo: true,
    undoLabel: "component.set",
    depth: 2,
    revision: 2,
  });
  first.dispose();
  await Bun.sleep(10);

  // 2. Reloaded client reconnecting with the stored `previous` source hydrates immediately.
  const reloaded = connectClient(server, originalSource);
  await reloaded.ready();
  expect(reloaded.state.source).toBe(originalSource);
  expect(reloaded.state.status).toMatchObject({
    canUndo: true,
    canRedo: false,
    undoLabel: "component.set",
    redoLabel: null,
    depth: 2,
    revision: 2,
  });
  expect(heroX(reloaded)).toBe(40);

  await reloaded.request({ type: "undo" });
  expect(heroX(reloaded)).toBe(25);
  expect(reloaded.state.status).toMatchObject({
    canUndo: true,
    canRedo: true,
    undoLabel: "drag hero",
    redoLabel: "component.set",
    depth: 1,
    revision: 3,
  });
  reloaded.dispose();
  await Bun.sleep(10);

  // 3. Fresh client with NO previous id (`previous = null`, e.g., cleared sessionStorage or reopened window)
  //    hydrates the disconnected author's stack and can undo the pre-reload saved edit!
  const fresh = connectClient(server, null);
  await fresh.ready();
  expect(fresh.state.source).toBe(originalSource);
  expect(fresh.state.status).toMatchObject({
    canUndo: true,
    canRedo: true,
    undoLabel: "drag hero",
    redoLabel: "component.set",
    depth: 1,
    revision: 3,
  });

  await fresh.request({ type: "undo" });
  expect(heroX(fresh)).toBe(1);
  expect(fresh.state.status).toMatchObject({
    canUndo: false,
    canRedo: true,
    undoLabel: null,
    redoLabel: "drag hero",
    depth: 0,
    revision: 4,
  });

  // Saving after post-reload undo restores the original file on disk.
  await fresh.request({ type: "save" });
  expect(await Bun.file(join(root, ROOM)).text()).toBe(ORIGINAL);
});

test("enforces bounded maxUndoDepth eviction and rejects invalid maxUndoDepth", async () => {
  await expect(startServer(0)).rejects.toThrow("maxUndoDepth");

  await Effect.runPromise(server.stop());
  server = await startServer(3);

  const client = connectClient(server);
  await client.ready();

  for (const [step, x] of [
    ["step 1", 11],
    ["step 2", 22],
    ["step 3", 33],
    ["step 4", 44],
    ["step 5", 55],
  ] as const) {
    const drag = client.drag(step);
    drag.update([{ name: "component.set", input: setHeroX(x) }]);
    await drag.commit();
  }

  // Only the latest 3 steps remain on the undo stack (steps 1 and 2 were evicted).
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: false,
    undoLabel: "step 5",
    depth: 3,
  });

  await client.request({ type: "undo" });
  expect(heroX(client)).toBe(44);
  await client.request({ type: "undo" });
  expect(heroX(client)).toBe(33);
  await client.request({ type: "undo" });
  expect(heroX(client)).toBe(22);

  expect(client.state.status).toMatchObject({
    canUndo: false,
    canRedo: true,
    undoLabel: null,
    redoLabel: "step 3",
    depth: 0,
  });

  // Further undo must be a no-op and must not revert evicted steps 1 or 2.
  await client.request({ type: "undo" });
  expect(heroX(client)).toBe(22);
  expect(client.state.status.canUndo).toBe(false);

  // Redoing the 3 retained steps restores step 5 cleanly.
  await client.request({ type: "redo" });
  await client.request({ type: "redo" });
  await client.request({ type: "redo" });
  expect(heroX(client)).toBe(55);
  expect(client.state.status).toMatchObject({
    canUndo: true,
    canRedo: false,
    undoLabel: "step 5",
    depth: 3,
  });
});

test("guards against external file modification and deletion with explicit CONFLICT without silent overwrite", async () => {
  const client = connectClient(server);
  await client.ready();

  // Case A: Saved edit followed by external file edit (even before watcher notifies session).
  await client.run("component.set", setHeroX(50));
  await client.request({ type: "save" });

  const externalSaved = ORIGINAL.replace('"x": 1', '"x": 777');
  await Bun.write(join(root, ROOM), externalSaved);

  const savedConflict = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(savedConflict).toBeInstanceOf(RequestError);
  expect((savedConflict as RequestError).code).toBe("CONFLICT");
  expect(await Bun.file(join(root, ROOM)).text()).toBe(externalSaved);
  expect(heroX(client)).toBe(777);

  // Case B: Unsaved edit on a field followed by external modification to the same field.
  await client.run("component.set", setHeroX(888));
  const externalUnsaved = ORIGINAL.replace('"x": 1', '"x": 999');
  await Bun.write(join(root, ROOM), externalUnsaved);

  const unsavedConflict = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(unsavedConflict).toBeInstanceOf(RequestError);
  expect((unsavedConflict as RequestError).code).toBe("CONFLICT");
  expect(await Bun.file(join(root, ROOM)).text()).toBe(externalUnsaved);
  expect(heroX(client)).toBe(888);
  expect(client.state.status.conflicts).toMatchObject([{ file: ROOM, reason: "changed" }]);

  // Retrying undo a second time after CONFLICT must STILL fail with CONFLICT without mutating session state.
  const retryConflict = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(retryConflict).toBeInstanceOf(RequestError);
  expect((retryConflict as RequestError).code).toBe("CONFLICT");
  expect(heroX(client)).toBe(888);

  // Case C: External file deletion before undo.
  await rm(join(root, ROOM));
  const deletedConflict = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(deletedConflict).toBeInstanceOf(RequestError);
  expect((deletedConflict as RequestError).code).toBe("CONFLICT");
  expect(await Bun.file(join(root, ROOM)).exists()).toBe(false);
});

test("watcher-first external edit and invalid-JSON corruption reject undo (and retries) with CONFLICT", async () => {
  const client = connectClient(server);
  await client.ready();

  // Watcher-first external edit on an unsaved field before undo.
  await client.run("component.set", setHeroX(321));
  const watcherEdit = ORIGINAL.replace('"x": 1', '"x": 654');
  await Bun.write(join(root, ROOM), watcherEdit);
  await server.documents.filesChanged([ROOM]);

  const watcherErr1 = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(watcherErr1).toBeInstanceOf(RequestError);
  expect((watcherErr1 as RequestError).code).toBe("CONFLICT");
  expect(heroX(client)).toBe(321);

  const watcherErr2 = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(watcherErr2).toBeInstanceOf(RequestError);
  expect((watcherErr2 as RequestError).code).toBe("CONFLICT");
  expect(heroX(client)).toBe(321);

  // External invalid-JSON corruption on disk (observed by watcher) also blocks undo + retry with CONFLICT.
  await Bun.write(join(root, ROOM), "{ broken");
  await server.documents.filesChanged([ROOM]);
  await client.read(ROOM);
  expect(client.state.status.conflicts).toMatchObject([{ file: ROOM, reason: "invalid" }]);

  const invalidErr1 = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(invalidErr1).toBeInstanceOf(RequestError);
  expect((invalidErr1 as RequestError).code).toBe("CONFLICT");
  expect(heroX(client)).toBe(321);

  const invalidErr2 = await client.request({ type: "undo" }).catch((err: unknown) => err);
  expect(invalidErr2).toBeInstanceOf(RequestError);
  expect((invalidErr2 as RequestError).code).toBe("CONFLICT");
  expect(heroX(client)).toBe(321);
});

test("discardUndo during an open transaction fails with TRANSACTION_OPEN and keeps stacks synchronized", async () => {
  const client = connectClient(server);
  await client.ready();
  const source = client.state.source!;

  await client.run("component.set", setHeroX(77));
  expect(client.state.status).toMatchObject({
    canUndo: true,
    depth: 1,
    undoLabel: "component.set",
  });

  await client.request({ type: "begin", label: "open drag" });
  const err = await client.request({ type: "discardUndo" }).catch((cause: unknown) => cause);
  expect(err).toBeInstanceOf(RequestError);
  expect((err as RequestError).code).toBe("TRANSACTION_OPEN");

  // Finish transaction cleanly and verify both server undoStacks and EditSession remain synchronized.
  await client.request({ type: "bail" });
  expect(server.documents.session.canUndo(source)).toBe(true);
  expect(server.documents.undoStatus(source)).toMatchObject({
    canUndo: true,
    depth: 1,
    undoLabel: "component.set",
  });

  await client.request({ type: "undo" });
  expect(heroX(client)).toBe(1);
});
