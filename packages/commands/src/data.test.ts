import { expect, test } from "bun:test";

import { defineComponent, u8 } from "@takten/ecs";
import { ComponentRegistry, DocumentError, parseDocument } from "@takten/scene";

import { Schema } from "effect";
import {
  CommandError,
  EditSession,
  applyDataOps,
  defineCommand,
  emptyInput,
  getData,
  parseData,
  projectCommands,
  replayLog,
  type DataKind,
  type DataRoot,
} from "./index";

const Sound = defineComponent("Sound", { bus: u8(0) });
const registry = new ComponentRegistry({ names: { bus: ["master", "effects"] } }).register(Sound, {
  fields: { bus: { names: "bus" } },
});

interface Grid {
  readonly bus?: string;
  /** At most this many cells may be set. */
  readonly limit: number;
  readonly chunks: Readonly<Record<string, readonly string[]>>;
}

/** Chunks the format had to check, because they were not the ones it had approved before. */
let checked: string[] = [];
const gridKind: DataKind = {
  suffix: ".grid.json",
  normalize(raw, file, previous) {
    if (typeof raw !== "object" || raw === null) {
      throw new DocumentError({ issues: [{ file, path: "", message: "expected an object" }] });
    }
    const { chunks, ...rest } = raw as Grid;
    const known = (previous as Grid | undefined)?.chunks;
    let cells = 0;
    const out: Record<string, readonly string[]> = {};
    for (const [key, rows] of Object.entries(chunks)) {
      if (rows !== known?.[key]) checked.push(key);
      const bad = rows.findIndex((row) => !/^[.#]*$/.test(row));
      if (bad >= 0) {
        const path = `/chunks/${key}/${bad}`;
        throw new DocumentError({ issues: [{ file, path, message: "expected only . and #" }] });
      }
      cells += rows.join("").replaceAll(".", "").length;
      out[key] = rows;
    }
    if (cells > rest.limit) {
      const message = `${cells} cells, but the limit is ${rest.limit}`;
      throw new DocumentError({ issues: [{ file, path: "/limit", message }] });
    }
    return { ...rest, chunks: out } as unknown as DataRoot;
  },
  serialize: (data) => `${JSON.stringify(data)}\n`,
  renameName: (data, names, from, to) =>
    names === "bus" && (data as unknown as Grid).bus === from ? { ...data, bus: to } : data,
};

const CAVE = "maps/cave.grid.json";
const ROOM = "room.scene";
const cave: Grid = { bus: "sfx", limit: 4, chunks: { "0,0": ["..", ".."], "1,0": ["#.", ".."] } };

const open = () =>
  new EditSession({
    registry,
    documents: new Map([
      [ROOM, parseDocument(`{"entities":{"a":{"Sound":{"bus":"sfx"}}}}`, ROOM, registry)],
    ]),
    kinds: [gridKind],
    data: new Map([[CAVE, parseData(gridKind, JSON.stringify(cave), CAVE)]]),
  });

const row = (key: string, index: number, value: string) => ({
  file: CAVE,
  path: ["chunks", key, String(index)],
  value,
});
const rows = (session: EditSession) => (session.data.get(CAVE) as unknown as Grid).chunks;
const failure = (fn: () => unknown): CommandError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error("expected a CommandError");
};

test("a data batch edits paths in order without mutating shared inputs or inserted values", () => {
  const samples = Object.freeze([1, 2, 3]);
  const file = "layers.grid.json";
  const original = Object.freeze({ left: samples, right: samples });
  const data = new Map<string, DataRoot>([[file, original]]);
  const inserted = Object.freeze({ top: samples });
  const patched = applyDataOps(data, [
    { file, path: ["left", "1"], after: 9 },
    { file, path: ["left", "2"], after: 4 },
    { file, path: ["left", "1"], after: 8 },
    { file, path: ["__proto__"], after: inserted },
    { file, path: ["__proto__", "top", "0"], after: 7 },
    { file: CAVE, path: [], after: samples },
    { file: CAVE, path: ["2"], after: 6 },
  ]);
  const layer = patched.get(file);
  expect(getData(layer, ["left"])).toEqual([1, 8, 4]);
  expect(getData(layer, ["right"])).toBe(samples);
  expect(getData(layer, ["__proto__", "top"])).toEqual([7, 2, 3]);
  expect(patched.get(CAVE)).toEqual([1, 2, 6]);
  expect(data.get(file)).toBe(original);
  expect(data.has(CAVE)).toBeFalse();
  expect(inserted.top).toEqual([1, 2, 3]);
  expect(() =>
    applyDataOps(patched, [
      { file, path: ["left", "0"], after: 11 },
      { file, path: ["left", "1"] },
    ]),
  ).toThrow("layers.grid.json has nothing at left > 1");
  expect(getData(layer, ["left"])).toEqual([1, 8, 4]);
});

test("two people edit different rows of one chunk, and undo takes back only their own", () => {
  const session = open();
  let client = session.data;
  session.subscribe((event) => (client = applyDataOps(client, event.ops)));
  const start = session.data;

  session.run("data.set", row("0,0", 0, "#."), "user:a");
  expect(session.history[0]?.ops).toEqual([
    { file: CAVE, path: ["chunks", "0,0", "0"], before: "..", after: "#." },
  ]);
  session.run("data.set", row("0,0", 1, ".#"), "user:b");
  session.undo("user:a");
  expect(rows(session)["0,0"]).toEqual(["..", ".#"]);
  // A client that only gets the changes of each event has the same files.
  expect([...client]).toEqual([...session.data]);
  // A list that changes its length is one value, so this undo would drop the new row.
  const path = ["chunks", "0,0"];
  session.run("data.set", { file: CAVE, path, value: ["..", ".#", ".."] }, "user:a");
  expect(failure(() => session.undo("user:b")).code).toBe("CONFLICT");

  const again = open();
  replayLog(again, session.log);
  expect([...again.data]).toEqual([...session.data]);

  session.undo("user:a");
  session.undo("user:b");
  expect([...session.data]).toEqual([...start]);
});

test("undo names the first later writer of the row or its containing list, even after restoration", () => {
  const session = open();
  const changeRows = (value: string[]) => ({ file: CAVE, path: ["chunks", "0,0"], value });
  const first = session.run("data.set", changeRows([".#", "#."]), "user:a")!;
  expect(first.ops).toHaveLength(2);
  session.run("data.set", row("0,0", 1, ".."), "user:b");
  session.run("data.set", changeRows([".#", "..", ".."]), "user:c");
  session.run("data.set", changeRows([".#", "#."]), "user:d");
  const current = session.data;
  const conflict = failure(() => session.undoStep(first.id, "user:a"));
  expect(conflict.code).toBe("CONFLICT");
  // The first conflicting row is row 0. Only the list edits overlap it.
  expect(conflict.issues[0]).toMatchObject({
    file: CAVE,
    path: "/chunks/0,0/0",
    message: expect.stringContaining("user:c"),
  });
  expect(session.data).toBe(current);
  session.undo("user:d");
  session.undo("user:c");
  expect(failure(() => session.undo("user:a")).message).toContain("user:b");
});

test("undo of a batch that added lists detects later changes inside them", () => {
  const session = open();
  const add = (key: string) => ({
    name: "data.set",
    input: { file: CAVE, path: ["chunks", key], value: ["..", ".."] },
  });
  session.runBatch([add("a/b"), add("a~1b")], "user:a");
  session.run("data.set", row("a~1b", 0, "#."), "user:b");
  const conflict = failure(() => session.undo("user:a"));
  expect(conflict.issues[0]).toMatchObject({ path: "/chunks/a~01b" });
  session.undo("user:b");
  session.undo("user:a");
  expect(rows(session)).toEqual(cave.chunks);
});

test("an edit in something that is gone again cannot be redone", () => {
  const session = open();
  const set = (path: readonly string[], value: object | string) => ({ file: CAVE, path, value });
  session.run("data.set", set(["notes"], [{}]), "user:b");
  session.run("data.set", set(["notes", "0", "text"], "dark"), "user:a");
  session.undo("user:a");
  session.undo("user:b");
  expect(failure(() => session.redo("user:a")).code).toBe("CONFLICT");
});

test("only what a drag touches is checked again, and a cancelled drag leaves nothing", () => {
  const session = open();
  const before = session.data.get(CAVE);
  const drag = session.begin("user:a", "Paint");
  const start = drag.mark();
  checked = [];
  for (const value of ["#.", "##"]) {
    drag.bailTo(start);
    drag.run("data.set", row("0,0", 0, value));
  }
  expect(checked).toEqual(["0,0", "0,0"]);
  expect(rows(session)["1,0"]).toBe((before as unknown as Grid).chunks["1,0"]!);
  drag.bail();
  expect(session.data.get(CAVE)).toBe(before!);
});

test("a data file is never left invalid, not even by an undo under a later edit", () => {
  const session = open();
  const before = session.data.get(CAVE);
  const error = failure(() => session.run("data.set", row("0,0", 1, "x"), "user:a"));
  expect(error.code).toBe("INVALID_DOCUMENT");
  expect(error.issues).toEqual([
    { file: CAVE, path: "/chunks/0,0/1", message: "expected only . and #" },
  ]);
  expect(failure(() => session.run("data.set", row("9,9", 0, "#"), "user:a")).code).toBe(
    "NOT_ALLOWED",
  );
  // Only null deletes a file.
  const replace = () => session.run("document.write", { file: CAVE, document: false }, "user:a");
  expect(failure(replace).code).toBe("INVALID_DOCUMENT");
  expect(session.data.get(CAVE)).toBe(before!);
  expect(session.history).toEqual([]);

  // The two edits touch different values, but the cells need the higher limit.
  session.run("data.set", { file: CAVE, path: ["limit"], value: 5 }, "user:a");
  session.run("data.set", { file: CAVE, path: ["chunks", "2,0"], value: ["####"] }, "user:b");
  expect(failure(() => session.undo("user:a")).code).toBe("CONFLICT");
  expect(session.data.get(CAVE)).toMatchObject({ limit: 5, chunks: { "2,0": ["####"] } });
});

test("files are created and deleted, and a renamed bus changes scenes and data in one step", () => {
  const session = open();
  const copy = "maps/copy.grid.json";
  session.run("document.write", { file: copy, document: { ...cave } }, "user:a");
  session.run("names.rename", { names: "bus", from: "sfx", to: "effects" }, "user:a");
  expect(session.history).toHaveLength(2);
  const buses = () => [CAVE, copy].map((file) => (session.data.get(file) as unknown as Grid).bus);
  expect(buses()).toEqual(["effects", "effects"]);
  expect(session.documents.get(ROOM)).toEqual({ entities: { a: { Sound: { bus: "effects" } } } });
  session.undo("user:a");
  expect(buses()).toEqual(["sfx", "sfx"]);
  expect(session.documents.get(ROOM)).toEqual({ entities: { a: { Sound: { bus: "sfx" } } } });

  session.run("document.write", { file: copy, document: null }, "user:a");
  expect(session.data.has(copy)).toBe(false);
  session.undo("user:a");
  expect(session.data.get(copy)).toEqual({ ...cave } as unknown as DataRoot);
});

test("a project's commands are those of its formats and its own, once each, and names do not clash", () => {
  const clear = defineCommand("grid.clear", "Clears a grid.", emptyInput, () => {});
  const clash = defineCommand("grid.clear", "Different command.", emptyInput, () => {});
  const withCommands: DataKind = { ...gridKind, commands: [clear] };

  expect(projectCommands({ registry, dataKinds: [withCommands] })).toEqual([clear]);
  expect(projectCommands({ registry, dataKinds: [withCommands], commands: [clear] })).toEqual([
    clear,
  ]);
  expect(() => projectCommands({ registry, dataKinds: [withCommands], commands: [clash] })).toThrow(
    'two commands are named "grid.clear"',
  );

  // A session runs what it is given, and does not collect commands of its formats again.
  const session = new EditSession({ registry, documents: new Map(), kinds: [withCommands] });
  expect(session.commands.has("grid.clear")).toBe(false);
});

test("commands that take no arguments use emptyInput and reject non-objects, excess keys, and bare Schema.Struct({})", () => {
  expect(() => defineCommand("grid.bad", "Bad empty struct.", Schema.Struct({}), () => {})).toThrow(
    /grid\.bad.*emptyInput/,
  );
  expect(
    () =>
      new EditSession({
        registry,
        documents: new Map(),
        commands: [{ name: "grid.raw", description: "Raw.", input: Schema.Struct({}), apply() {} }],
      }),
  ).toThrow(/grid\.raw.*emptyInput/);
  const checkedEmpty = Schema.Struct({}).check(
    Schema.makeFilter(
      (v) => typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0,
    ),
  );
  expect(() => defineCommand("grid.checked", "Checked.", checkedEmpty, () => {})).not.toThrow();

  let ran = 0;
  const clear = defineCommand("grid.clear", "Clears a grid.", emptyInput, () => {
    ran++;
  });
  const session = new EditSession({ registry, documents: new Map(), commands: [clear] });
  session.run("grid.clear", {}, "user:a");
  expect(ran).toBe(1);
  expect(() => session.run("grid.clear", "bad", "user:a")).toThrow(CommandError);
  expect(() => session.run("grid.clear", { force: true }, "user:a")).toThrow(CommandError);
  expect(ran).toBe(1);
});
