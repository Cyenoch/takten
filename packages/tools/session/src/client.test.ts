import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandCall, DataKind } from "@takten/commands";
import { ComponentRegistry, DocumentError, entitiesOf } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { ProjectDocuments } from "./documents";
import { SessionHub } from "./hub";
import { SessionClient, type OpenWire } from "./client";

const ROOM = "room.scene";
const TILES = "cave.tiles.json";
const registry = new ComponentRegistry().register(Transform2D);

const tiles: DataKind = {
  suffix: ".tiles.json",
  normalize(raw, file) {
    const data = raw as { readonly rows: unknown };
    if (Array.isArray(data.rows)) return { rows: data.rows };
    throw new DocumentError({ issues: [{ file, path: "/rows", message: "expected a list" }] });
  },
  serialize: (data) => `rows ${(data as { rows: string[] }).rows.join("|")}\n`,
};

let root: string;
let documents: ProjectDocuments;
/** Every request that reached the service, by type. */
let received: string[];
let connection: SessionClient;
let cut: () => void;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "engine-session-test-"));
  await Bun.write(join(root, ROOM), JSON.stringify({ entities: { key: {}, wall: {} } }));
  await Bun.write(join(root, TILES), JSON.stringify({ rows: ["1", "2", "3"] }));
  const project = { root, assetsDir: join(root, "assets") };
  documents = await ProjectDocuments.open(
    project,
    { registry, dataKinds: [tiles] },
    () => undefined,
  );
  const key = { file: ROOM, entity: "key", component: "Transform2D" };
  documents.session.run("component.add", key, "file:disk");
  received = [];
  const hub = new SessionHub(documents, (error) => {
    throw error;
  });
  const open: OpenWire = (events, id) => {
    const later = (action: () => void) => void setTimeout(action, 0);
    const client = hub.connect(
      (message) => {
        const text = JSON.stringify(message);
        later(() => events.message(text));
      },
      { kind: "user", id },
    );
    cut = () => {
      client.close();
      events.closed();
    };
    return {
      send: (text) => {
        received.push(JSON.parse(text).request.type);
        later(() => void client.receive(text));
      },
      close: cut,
    };
  };
  connection = new SessionClient(open);
  await connection.ready();
});

afterEach(async () => {
  connection.dispose();
  await rm(root, { recursive: true, force: true });
});

const move = (x: number): CommandCall[] => [
  {
    name: "component.set",
    input: { file: ROOM, entity: "key", component: "Transform2D", fields: { x } },
  },
];
const key = () => entitiesOf(connection.state.documents.get(ROOM) ?? {})["key"];

test("a fast drag sends few updates, ends with the last one and is one undo step", async () => {
  const steps = connection.state.history.length;
  const drag = connection.drag("move");
  for (let x = 1; x <= 100; x++) drag.update(move(x));
  await drag.commit();
  expect(key()).toEqual({ Transform2D: { x: 100 } });
  expect(received.filter((type) => type === "update").length).toBeLessThan(5);
  expect(connection.state.history).toHaveLength(steps + 1);
  await connection.request({ type: "undo" });
  expect(key()).toEqual({ Transform2D: {} });
});

test("what follows a drag before the service has answered is not lost", async () => {
  const steps = connection.state.history.length;
  const first = connection.drag("move");
  first.update(move(1));
  const done = [first.commit()];
  const second = connection.drag("move");
  second.update(move(2));
  second.update(move(3));
  done.push(second.commit());
  const given = connection.drag("move");
  given.update(move(4));
  done.push(given.bail(), connection.run("entity.delete", { file: ROOM, entity: "wall" }));
  await Promise.all(done);
  expect(key()).toEqual({ Transform2D: { x: 3 } });
  expect(connection.state.history).toHaveLength(steps + 3);
});

test("a queued gesture sees its predecessor and a following save and undo see the gesture", async () => {
  const drag = connection.drag("move");
  drag.update(move(1));
  const previous = drag.commit();
  const gate = Promise.withResolvers<void>();
  const gesture = connection.requestOrdered(async () => {
    await gate.promise;
    expect(key()).toEqual({ Transform2D: { x: 1 } });
    return {
      type: "run" as const,
      name: "component.set",
      input: { file: ROOM, entity: "key", component: "Transform2D", fields: { x: 2 } },
    };
  });
  const saved = connection.request({ type: "save" });
  const undone = connection.request({ type: "undo" });
  await previous;
  expect(connection.isWaiting).toBeTrue();
  gate.resolve();
  await Promise.all([gesture, saved, undone]);
  expect((await Bun.file(join(root, ROOM)).json()).entities.key.Transform2D.x).toBe(2);
  expect(key()).toEqual({ Transform2D: { x: 1 } });
  expect(connection.isWaiting).toBeFalse();
});

test("a rejected edit preparation releases later commands", async () => {
  const failed = connection.requestOrdered(async () => {
    throw new Error("stale edit");
  });
  const edit = connection.run("entity.delete", { file: ROOM, entity: "wall" });
  await expect(failed).rejects.toThrow("stale edit");
  await edit;
  expect(received).toEqual(["run"]);
  expect(connection.isWaiting).toBeFalse();
});

test("everything asked for is in the state once it has settled", async () => {
  const before = key();
  const drag = connection.drag("move");
  drag.update(move(5));
  void drag.commit();
  void connection.request({ type: "undo" });
  expect(connection.isWaiting).toBe(true);
  await connection.settled();
  expect(key()).toEqual(before);
  expect(connection.isWaiting).toBe(false);
  expect(connection.state.status.canRedo).toBe(true);
});

test("nobody sees the state between two updates of a drag", async () => {
  const seen: unknown[] = [];
  const drag = connection.drag("move");
  drag.update(move(1));
  await expect
    .poll(() => key(), { interval: 5, timeout: 5_000, message: "drag update applied" })
    .toEqual({ Transform2D: { x: 1 } });
  connection.subscribe(() => seen.push(key()));
  drag.update(move(2));
  await drag.commit();
  expect(seen).not.toContainEqual({ Transform2D: {} });
  expect(key()).toEqual({ Transform2D: { x: 2 } });
});

test("a data file is edited, undone and saved like a scene, in its own format", async () => {
  const set = (value: unknown) => ({
    name: "data.set",
    input: { file: TILES, path: ["rows", "1"], value },
  });
  const before = connection.state.data.get(TILES);
  const drag = connection.drag("paint");
  for (const value of ["7", "8", "9"]) {
    drag.update([set(value)]);
    await Bun.sleep(5);
  }
  await drag.commit();
  expect(connection.state.data.get(TILES)).toEqual({ rows: ["1", "9", "3"] });
  expect(connection.state.status.unsaved).toEqual([TILES, ROOM]);
  const broken = { file: TILES, path: ["rows"], value: "x" };
  await expect(connection.run("data.set", broken)).rejects.toMatchObject({
    code: "INVALID_DOCUMENT",
    issues: [{ path: "/rows" }],
  });
  await connection.request({ type: "save" });
  expect(await Bun.file(join(root, TILES)).text()).toBe("rows 1|9|3\n");
  await connection.request({ type: "undo" });
  expect(connection.state.data.get(TILES)).toEqual(before);
});

test("a drag with an edit that is refused changes nothing and reports why", async () => {
  const drag = connection.drag("move");
  drag.update(move(1));
  await Promise.resolve();
  drag.update(
    move(Number.MAX_VALUE).concat({ name: "entity.delete", input: { file: ROOM, entity: "?" } }),
  );
  await expect(drag.commit()).rejects.toMatchObject({ code: "ENTITY_NOT_FOUND" });
  expect(key()).toEqual({ Transform2D: {} });
  expect(connection.state.status.busy).toBeNull();
});

test("a lost connection fails what was on its way, and the client catches up when it is back", async () => {
  const [step] = move(5);
  await connection.run("component.set", step?.input);
  const drag = connection.drag("move");
  drag.update(move(1));
  cut();
  await expect(drag.commit()).rejects.toMatchObject({ code: "CONNECTION_LOST" });
  expect(connection.state.connection).toBe("lost");
  documents.session.run("entity.delete", { file: ROOM, entity: "wall" }, "agent:test");
  await expect
    .poll(() => connection.state.connection, {
      interval: 10,
      timeout: 5_000,
      message: "client reconnect",
    })
    .toBe("open");
  expect(entitiesOf(connection.state.documents.get(ROOM) ?? {})).toEqual({
    key: { Transform2D: { x: 5 } },
  });
  // It is still the same client, so it can undo what it did before.
  await connection.request({ type: "undo" });
  expect(key()).toEqual({ Transform2D: {} });
});
