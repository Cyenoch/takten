import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineComponent, eid, i32 } from "@takten/ecs";
import { EditSession, getData, type DataKind, type DataRoot } from "@takten/commands";
import {
  ComponentRegistry,
  DocumentError,
  parseDocument,
  resolveDocument,
  serializeDocument,
  type DocumentSet,
  type JsonObject,
  type SourceDocument,
} from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { NotSavedError, OutdatedError, ProjectDocuments, type ConflictPlace } from "./documents";
import { ProjectFiles } from "./files";

const ROOM = "scenes/room.scene";
const OTHER = "scenes/other.scene";
const MAP = "assets/a.map.json";
const ME = "user:1";
const AGENT = "agent:1";

const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(defineComponent("Health", { max: i32(10), armor: i32(0) }))
  .register(defineComponent("Link", { target: eid() }));

const mapKind: DataKind = {
  suffix: ".map.json",
  normalize(raw, file) {
    const { first, tiles } = raw as { first?: string; tiles?: readonly string[] };
    if (first !== undefined && !tiles?.includes(first)) {
      throw new DocumentError({ issues: [{ file, path: "first", message: `no tile "${first}"` }] });
    }
    return raw as DataRoot;
  },
  serialize: (data) => `${JSON.stringify(data, null, 2)}\n`,
};

const PREFABS: Readonly<Record<string, JsonObject>> = {
  "prefabs/lamp.prefab": {
    root: "post",
    entities: { post: { Health: { max: 3 } }, glass: { parent: "post", Transform2D: { y: 1 } } },
  },
  "prefabs/unit.prefab": {
    root: "body",
    entities: {
      body: { Transform2D: { x: 10, y: 20 }, Health: {} },
      arm: { parent: "body", Transform2D: { x: 5 }, Health: { max: 2 } },
      hand: { parent: "arm", Transform2D: { x: 6 } },
      light: { parent: "arm", prefab: "prefabs/lamp" },
    },
  },
};

const write = (entities: JsonObject, file = ROOM) =>
  serializeDocument(parseDocument(JSON.stringify({ entities }), file, registry), file, registry);
const UNIT = { prefab: "prefabs/unit" };
const START = write({
  a: { Transform2D: { x: 1, y: 2 }, Health: { max: 5 } },
  b: { parent: "a", Transform2D: { x: 3 } },
  unit: { ...UNIT, overrides: { body: { Transform2D: { x: 100 } } } },
});
/** The scene with some entities replaced; null removes one. */
const startWith = (entities: Readonly<Record<string, JsonObject | null>>) => {
  const all = { ...(JSON.parse(START) as { entities: JsonObject }).entities, ...entities };
  return write(
    Object.fromEntries(Object.entries(all).filter((e): e is [string, JsonObject] => e[1] !== null)),
  );
};

let root: string;
let documents: ProjectDocuments;

const onDisk = (file = ROOM) => Bun.file(join(root, file)).text();

async function open(files: Readonly<Record<string, string>>): Promise<void> {
  for (const [file, text] of Object.entries(files)) await Bun.write(join(root, file), text);
  const project = { root, assetsDir: join(root, "assets") };
  const authoring = { registry, dataKinds: [mapKind] };
  documents = await ProjectDocuments.open(project, authoring, () => undefined);
}

async function writeOutside(text: string, file = ROOM): Promise<void> {
  await Bun.write(join(root, file), text);
  await documents.filesChanged([file]);
}

const run = (name: string, input: object, source: "user:1" | "agent:1" = ME) =>
  documents.session.run(name, { file: ROOM, ...input }, source);
const set = (entity: string, fields: JsonObject, component = "Transform2D") =>
  run("component.set", { entity, component, fields });

const conflict = (file = ROOM) => documents.state.conflicts.find((c) => c.file === file);
const places = (file = ROOM): readonly ConflictPlace[] => conflict(file)?.places ?? [];
const choose = (keep: "editor" | "disk", seen = places()) =>
  documents.resolvePlaces(ROOM, keep, seen, ME);
const valuesOf = (entity: string) =>
  documents.session.resolve(ROOM).entities.get(entity)?.components;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "engine-conflicts-"));
});
beforeEach(async () => {
  await rm(join(root, "prefabs"), { recursive: true, force: true });
  const prefabs = Object.entries(PREFABS).map(([file, json]) => [file, JSON.stringify(json)]);
  await open({ ...Object.fromEntries(prefabs), [ROOM]: START, [OTHER]: write({}, OTHER) });
});
afterAll(() => rm(root, { recursive: true, force: true }));

const unitWith = (layer: JsonObject) => startWith({ unit: { ...UNIT, ...layer } });
const body = { body: { Transform2D: { x: 100 } } };

for (const [what, remove, removed, change, changed] of [
  [
    "an entity of a prefab",
    () => run("entity.delete", { entity: "unit/arm" }),
    unitWith({ overrides: body, removed: { arm: true } }),
    () => set("unit/arm", { x: 99 }),
    unitWith({ overrides: { ...body, arm: { Transform2D: { x: 99 } } } }),
  ],
  [
    "a component of a prefab",
    () => run("component.remove", { entity: "unit/arm", component: "Health" }),
    unitWith({ overrides: body, removed: { arm: { Health: true } } }),
    () => set("unit/arm", { max: 99 }, "Health"),
    unitWith({ overrides: { ...body, arm: { Health: { max: 99 } } } }),
  ],
  [
    "an entity of a prefab that got a component",
    () => run("entity.delete", { entity: "unit/hand" }),
    unitWith({ overrides: body, removed: { hand: true } }),
    () => run("component.add", { entity: "unit/hand", component: "Health", fields: { max: 99 } }),
    unitWith({ overrides: body, added: { hand: { Health: { max: 99 } } } }),
  ],
] as const) {
  for (const [side, edit, outside] of [
    ["the editor", remove, changed],
    ["the disk", change, removed],
  ] as const) {
    test(`${what} that ${side} removed and the other side changed has to be decided`, async () => {
      const mine = () => JSON.stringify(documents.session.documents.get(ROOM));
      edit();
      const before = mine();
      await writeOutside(outside);
      expect(places()).toHaveLength(1);
      expect(mine()).toBe(before);
      await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
      await choose("disk");
      await documents.save();
      expect(await onDisk()).toBe(outside);

      await open({ [ROOM]: START });
      edit();
      await writeOutside(outside);
      await choose("editor");
      await documents.save();
      expect(await onDisk()).toBe(side === "the editor" ? removed : changed);
    });
  }
}

test("a part below one that the other side removed is not lost without a question", async () => {
  set("unit/hand", { x: 99 });
  const outside = unitWith({ overrides: body, removed: { arm: true } });
  await writeOutside(outside);
  expect(conflict()).toMatchObject({ reason: "changed", places: [] });
  expect(valuesOf("unit/hand")).toEqual({ Transform2D: { x: 99 } });
});

test("a removal and a change of something else in the same instance are merged", async () => {
  run("entity.delete", { entity: "unit/hand" });
  await writeOutside(unitWith({ overrides: { body: { Transform2D: { x: 7 } } } }));
  expect(conflict()).toBeUndefined();
  await documents.save();
  expect(await onDisk()).toBe(
    unitWith({ overrides: { body: { Transform2D: { x: 7 } } }, removed: { hand: true } }),
  );
});

test("what hangs below a part that the other side removed is not lost either", async () => {
  run("entity.reparent", { entity: "a", parent: "unit/arm" });
  await writeOutside(unitWith({ overrides: body, removed: { arm: true } }));
  expect(conflict()).toMatchObject({ reason: "changed", places: [] });
  expect(valuesOf("a")).toBeDefined();
});

test("an entity that became an instance on disk and was changed here is one decision", async () => {
  set("a", { x: 55 });
  const mine = documents.session.documents.get(ROOM) as { entities: JsonObject };
  const outside = startWith({ a: UNIT });
  await Bun.write(join(root, ROOM), outside);
  await Bun.write(join(root, OTHER), write({ key: { Health: {} } }, OTHER));
  await documents.filesChanged([ROOM, OTHER]);
  expect(documents.session.resolve(OTHER).entities.has("key")).toBe(true);
  expect(valuesOf("a")).toMatchObject({ Transform2D: { x: 55 } });
  expect(places()).toEqual([
    { path: ["entities", "a"], editor: mine.entities.a as JsonObject, disk: UNIT },
  ]);
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  await documents.save().catch(() => {});
  expect(await onDisk()).toBe(outside);
  await choose("disk");
  await documents.save();
  expect(await onDisk()).toBe(outside);
});

test("what the other side removed from a part that was deleted here belongs to the choice", async () => {
  const without = (...components: string[]) =>
    unitWith({
      overrides: body,
      removed: { arm: Object.fromEntries(components.map((name) => [name, true])) },
    });
  run("entity.delete", { entity: "unit/arm" });
  await writeOutside(without("Health"));
  const seen = places();
  expect(seen).toHaveLength(1);
  const now = without("Health", "Transform2D");
  await writeOutside(now);
  const late = choose("disk", seen);
  await expect(late).rejects.toBeInstanceOf(OutdatedError);
  await late.catch(() => {});
  expect(valuesOf("unit/arm")).toBeUndefined();
  await choose("disk");
  await documents.save();
  expect(await onDisk()).toBe(now);
});

const UNIT_FILE = "prefabs/unit.prefab";
const { root: top, entities: parts } = PREFABS[UNIT_FILE] as { root: string; entities: JsonObject };
const EYE = { parent: "arm", Transform2D: { x: 1 } };
for (const [what, theirs] of [
  ["removes", { removed: { eye: true } }],
  ["removes a component of", { removed: { eye: { Transform2D: true } } }],
  ["changes", { overrides: { eye: { Transform2D: { x: 9 } } } }],
] as const) {
  test(`a new part with the same id as one that the other side adds to the prefab and ${what} in the instance is one decision`, async () => {
    const mine = () => documents.session.documents.get(ROOM);
    run("entity.create", { entity: "unit/eye", parent: "unit/arm", components: { Health: {} } });
    const prefab = { root: top, entities: { ...parts, eye: EYE } };
    await Bun.write(join(root, UNIT_FILE), JSON.stringify(prefab));
    const outside = unitWith({ ...theirs, overrides: { ...body, ...theirs.overrides } });
    await Bun.write(join(root, ROOM), outside);
    await documents.filesChanged([UNIT_FILE, ROOM]);
    expect(places()).toHaveLength(1);
    await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
    await documents.save().catch(() => {});
    expect(await onDisk()).toBe(outside);
    const [before, old] = [mine(), places()];
    // The same question with something else on disk.
    await writeOutside(unitWith({ overrides: { ...body, eye: { Transform2D: { x: 5 } } } }));
    const late = choose("disk", old);
    await expect(late).rejects.toBeInstanceOf(OutdatedError);
    await late.catch(() => {});
    await writeOutside(outside);
    const open = places();
    await choose("disk");
    expect(conflict()).toBeUndefined();
    documents.session.undo(ME);
    expect([mine(), places()]).toEqual([before, open]);
    documents.session.redo(ME);
    await documents.save();
    expect(await onDisk()).toBe(outside);
  });
}

for (const [what, layer, nested] of [
  ["changes", { overrides: { "sub/body": { Health: { max: 77 } } } }, 77],
  ["removes a component of", { removed: { "sub/body": { Health: true } } }, undefined],
] as const) {
  test(`an instance that is added here and what the other side ${what} in the one of the prefab with the same id are one decision`, async () => {
    const [file, holder] = ["prefabs/part.prefab", "prefabs/holder.prefab"];
    const part = { root: "body", entities: { body: { Health: { max: 10 } } } };
    const bare = { root: "root", entities: { root: { Transform2D: { x: 0 } } } };
    const added = (max: number) => ({
      sub: {
        parent: "root",
        prefab: "prefabs/part",
        overrides: { body: { Health: { max } } },
      },
    });
    const unit = (changes: JsonObject) =>
      startWith({ unit: { prefab: "prefabs/holder", ...changes } });
    const outside = unit(layer);
    const start = async () => {
      await open({
        [file]: JSON.stringify(part),
        [holder]: JSON.stringify(bare),
        [ROOM]: unit({ added: added(20) }),
      });
      set("unit/sub/body", { max: 55 }, "Health");
      const sub = { parent: "root", prefab: "prefabs/part" };
      const entities = { ...bare.entities, sub };
      await Bun.write(join(root, holder), JSON.stringify({ ...bare, entities }));
      await Bun.write(join(root, ROOM), outside);
      await documents.filesChanged([holder, ROOM]);
    };
    const layers = () => getData(documents.session.documents.get(ROOM), ["entities", "unit"]);
    await start();
    expect(layers()).toEqual({ prefab: "prefabs/holder", added: added(55) });
    expect(places()).toHaveLength(1);
    const seen = places();
    await choose("disk");
    expect(layers()).toEqual({ prefab: "prefabs/holder", ...layer });
    expect(valuesOf("unit/sub/body")?.Health).toEqual(
      nested === undefined ? undefined : { max: nested },
    );
    documents.session.undo(ME);
    expect(places()).toEqual(seen);
    await choose("editor");
    await documents.save();
    expect(await onDisk()).toBe(unit({ added: added(55) }));

    // An answer is only good for all that it is about.
    await start();
    const old = places();
    await writeOutside(unit({ overrides: { "sub/body": { Health: { max: 78 } } } }));
    await expect(choose("disk", old)).rejects.toBeInstanceOf(OutdatedError);
  });
}

test("an answer about a component of a part changes nothing about the instance that is in its place by now", async () => {
  set("unit/arm", { x: 2 });
  await writeOutside(unitWith({ overrides: body, removed: { arm: { Transform2D: true } } }));
  run("prefab.extract", { file: UNIT_FILE, entity: "arm", prefab: "prefabs/part" });
  set("unit/arm/arm", { x: 7 });
  expect(places()).toHaveLength(1);
  await choose("disk");
  expect(conflict()).toBeUndefined();
  expect(valuesOf("unit/arm/arm")?.Transform2D).toEqual({ x: 7 });
});

test("what cannot be merged into a valid file is a choice between both, and keeps no other file back", async () => {
  const map = (content: DataRoot) => mapKind.serialize(content);
  await open({ [MAP]: map({ tiles: ["grass", "sand"], size: 1 }) });
  run("data.set", { file: MAP, path: ["first"], value: "sand" });
  const outside = map({ tiles: ["grass", "rock"], size: 1 });
  await Bun.write(join(root, MAP), outside);
  await Bun.write(join(root, OTHER), write({ key: { Health: {} } }, OTHER));
  await documents.filesChanged([MAP, OTHER]);
  expect(documents.state.conflicts).toMatchObject([{ file: MAP, reason: "changed", places: [] }]);
  expect(documents.session.resolve(OTHER).entities.has("key")).toBe(true);
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  expect(await onDisk(MAP)).toBe(outside);
  await documents.resolveConflict(MAP, "disk", conflict(MAP)?.version ?? "", ME);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  await rm(join(root, MAP));
});

test("a file with errors cannot be chosen, also if there are unsaved edits", async () => {
  set("a", { x: 11 });
  const broken = startWith({ unit: { prefab: "prefabs/gone" } });
  await writeOutside(broken);
  expect(conflict()).toMatchObject({
    reason: "invalid",
    issues: [{ path: "/entities/unit/prefab" }],
  });
  expect(valuesOf("a")).toMatchObject({ Transform2D: { x: 11 } });
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  await documents.save().catch(() => {});
  expect(await onDisk()).toBe(broken);
});

test("the same where the error is in something that was changed here", async () => {
  set("unit/arm", { x: 99 });
  await writeOutside(startWith({ unit: { prefab: "prefabs/gone" } }));
  expect(conflict()).toMatchObject({ reason: "invalid", places: [] });
});

test("a prefab that comes together with the scene that uses it is no error", async () => {
  set("a", { x: 11 });
  const prefab = "prefabs/new.prefab";
  await Bun.write(join(root, prefab), JSON.stringify({ root: "a", entities: { a: {} } }));
  await Bun.write(join(root, ROOM), startWith({ late: { prefab: "prefabs/new" } }));
  await documents.filesChanged([ROOM, prefab]);
  expect(conflict()).toBeUndefined();
  expect(valuesOf("late/a")).toEqual({});
  expect(valuesOf("a")).toMatchObject({ Transform2D: { x: 11 } });
  await rm(join(root, prefab));
});

test("prefabs that contain each other on disk keep no other file back", async () => {
  const lamp = "prefabs/lamp.prefab";
  const good = PREFABS[lamp] as { root: string; entities: JsonObject };
  const input = { file: lamp, entity: "post", component: "Health", fields: { max: 4 } };
  documents.session.run("component.set", input, ME);
  set("a", { x: 11 });
  const entities = { ...good.entities, unit: { ...UNIT, parent: "post" } };
  await Bun.write(join(root, lamp), JSON.stringify({ ...good, entities }));
  await Bun.write(join(root, ROOM), startWith({ late: {} }));
  await documents.filesChanged([lamp, ROOM]);
  expect(documents.state.conflicts).toMatchObject([{ file: lamp, reason: "invalid" }]);
  expect(valuesOf("late")).toEqual({});
  expect(valuesOf("a")).toMatchObject({ Transform2D: { x: 11 } });
  await Bun.write(join(root, lamp), JSON.stringify(good));
});

test("a place whose value on disk would have no effect any more is about the whole files", async () => {
  run("entity.delete", { entity: "unit/hand" });
  const outside = unitWith({ overrides: { ...body, hand: { Transform2D: { x: 99 } } } });
  await writeOutside(outside);
  const seen = places();
  expect(seen).toHaveLength(1);
  run("entity.delete", { entity: "unit/arm" });
  expect(places()).toEqual([]);
  await expect(choose("disk", seen)).rejects.toBeInstanceOf(OutdatedError);
  await documents.resolveConflict(ROOM, "disk", conflict()?.version ?? "", ME);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  expect(valuesOf("unit/hand")).toEqual({ Transform2D: { x: 99 } });
});

for (const reported of [true, false]) {
  test(`a choice between whole files is only good for the version that was seen, ${reported ? "with" : "without"} the watcher`, async () => {
    run("entity.create", { entity: "c", parent: "b", components: {} });
    await writeOutside(startWith({ b: null }));
    const seen = conflict()?.version ?? "";
    const now = startWith({ b: null, late: { Health: { max: 77 } } });
    await Bun.write(join(root, ROOM), now);
    if (reported) await documents.filesChanged([ROOM]);
    for (const keep of ["editor", "disk"] as const) {
      const choice = documents.resolveConflict(ROOM, keep, seen, ME);
      await expect(choice).rejects.toBeInstanceOf(OutdatedError);
      await choice.catch(() => {});
    }
    expect(valuesOf("c")).toEqual({});
    expect(valuesOf("late")).toBeUndefined();
    await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
    expect(await onDisk()).toBe(now);
  });
}

test("an open place whose entity or component has been deleted is about that, and can be decided", async () => {
  const outside = startWith({
    a: { Transform2D: { x: 1, y: 2 }, Health: { max: 50 } },
    b: { parent: "a", Transform2D: { x: 33, y: 4 } },
  });
  set("a", { max: 6 }, "Health");
  set("b", { x: 11 });
  await writeOutside(outside);
  const old = places();
  run("component.remove", { entity: "a", component: "Health" });
  run("entity.delete", { entity: "b" });
  await expect(choose("disk", old)).rejects.toBeInstanceOf(OutdatedError);
  expect(places()).toEqual([
    { path: ["entities", "a", "Health"], editor: undefined, disk: { max: 50 } },
    {
      path: ["entities", "b"],
      editor: undefined,
      disk: { parent: "a", Transform2D: { x: 33, y: 4 } },
    },
  ]);
  await choose("disk");
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  expect(await onDisk()).toBe(outside);
});

test("the same for a part of a data file that is gone", async () => {
  const map = (first: string) => mapKind.serialize({ chunks: { "0,0": [first, "b"] } });
  await open({ [MAP]: map("a") });
  const setMap = (path: readonly string[], value?: string) =>
    run("data.set", { file: MAP, path, ...(value !== undefined && { value }) });
  setMap(["chunks", "0,0", "0"], "mine");
  await writeOutside(map("theirs"), MAP);
  setMap(["chunks", "0,0"]);
  expect(places(MAP)).toMatchObject([{ path: ["chunks", "0,0"], disk: ["theirs", "b"] }]);
  await documents.resolvePlaces(MAP, "disk", places(MAP), ME);
  expect(getData(documents.session.data.get(MAP), ["chunks", "0,0", "0"])).toBe("theirs");
  await rm(join(root, MAP));
});

const X = ["entities", "a", "Transform2D", "x"];
const bothMoved = startWith({ a: { Transform2D: { x: 33, y: 44 }, Health: { max: 5 } } });

test("a choice for the disk that is undone has to be made again, also after more edits", async () => {
  set("a", { x: 11, y: 22 });
  await writeOutside(bothMoved);
  const [x, y] = places() as [ConflictPlace, ConflictPlace];
  await choose("disk", [x]);
  await choose("editor", [y]);
  expect(conflict()).toBeUndefined();
  documents.session.undo(ME);
  expect(places()).toEqual([{ path: X, editor: 11, disk: 33 }]);
  set("a", { x: 12 });
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  await documents.save().catch(() => {});
  expect(await onDisk()).toBe(bothMoved);
});

test("the same if it is taken back on its own, until that is undone", async () => {
  set("a", { x: 11 });
  await writeOutside(bothMoved);
  await choose("disk");
  documents.session.undoStep(documents.session.history.at(-1)?.id ?? 0, AGENT);
  expect(places()).toEqual([{ path: X, editor: 11, disk: 33 }]);
  documents.session.undo(AGENT);
  expect(conflict()).toBeUndefined();
});

for (const [who, other] of [
  ["the same person", ME],
  ["somebody else", AGENT],
] as const) {
  test(`an answer after a step was taken back on its own by ${who} goes with that, and not with the step`, async () => {
    const theirs = startWith({ a: { Transform2D: { x: 99, y: 2 }, Health: { max: 5 } } });
    const asked = (editor: number) =>
      expect(places()).toEqual([{ path: ["entities", "a", "Transform2D", "x"], editor, disk: 99 }]);
    const first = set("a", { x: 10 })?.id as number;
    await writeOutside(theirs);
    const back = documents.session.undoStep(first, other)?.id as number;
    asked(1);
    await choose("editor");
    expect(conflict()).toBeUndefined();
    documents.session.undo(other);
    asked(10);
    documents.session.undo(ME);
    asked(1);
    await documents.save();
    expect(await onDisk()).toBe(theirs);
    asked(1);

    // Redo leads back to the answer, and the step that takes it back to no answer again.
    documents.session.redo(ME);
    asked(10);
    documents.session.redo(other);
    expect(conflict()).toBeUndefined();
    const again = documents.session.undoStep(back, other)?.id as number;
    asked(10);
    documents.session.undoStep(again, ME);
    expect(conflict()).toBeUndefined();
    documents.session.undo(ME);
    asked(10);
    expect(await onDisk()).toBe(theirs);
  });
}

test("an answer about a step is taken back and given again with it, also by steps on their own", async () => {
  const theirs = startWith({ a: { Transform2D: { x: 99, y: 2 }, Health: { max: 5 } } });
  const step = set("a", { x: 10 })?.id as number;
  await writeOutside(theirs);
  await choose("editor");
  const back = documents.session.undoStep(step, ME)?.id as number;
  expect(places()).toMatchObject([{ editor: 1, disk: 99 }]);
  const again = documents.session.undoStep(back, AGENT)?.id as number;
  expect(conflict()).toBeUndefined();
  documents.session.undoStep(again, ME);
  expect(places()).toMatchObject([{ editor: 1, disk: 99 }]);
  documents.session.undo(ME);
  expect(conflict()).toBeUndefined();
  await documents.save();
  expect(await onDisk()).toContain('"x": 10');
});

test("a step that is brought back does not bring back that both sides had the same, if they have not any more", async () => {
  const map = (content: DataRoot) => mapKind.serialize(content);
  await open({ [MAP]: map({ tiles: ["grass", "sand"], name: "cave" }) });
  const change = (path: string, value: string | undefined, source: "user:1" | "agent:1") =>
    run("data.set", { file: MAP, path: [path], value }, source);
  change("first", "sand", ME);
  change("name", "den", AGENT);
  await writeOutside(map({ tiles: ["grass"], name: "den" }), MAP);
  // Only the whole files can be chosen as long as something names the tile that is gone.
  expect([conflict(MAP)?.reason, places(MAP)]).toEqual(["changed", []]);
  change("first", undefined, ME);
  expect(places(MAP).map(({ path }) => path)).toEqual([["tiles"]]);
  documents.session.undo(ME);
  documents.session.undo(AGENT);
  documents.session.redo(ME);
  expect(places(MAP)).toContainEqual({ path: ["name"], editor: "cave", disk: "den" });
});

test("an edit after a choice for the disk is none that has to be decided", async () => {
  set("a", { x: 11 });
  await writeOutside(bothMoved);
  await choose("disk");
  set("a", { x: 11 });
  expect(conflict()).toBeUndefined();
  await documents.save();
  expect(await onDisk()).toBe(bothMoved.replace("33", "11"));
});

test("a whole file that was taken from the disk is in conflict again when that is undone", async () => {
  run("entity.create", { entity: "c", parent: "b", components: {} });
  const outside = startWith({ b: null });
  await writeOutside(outside);
  await documents.resolveConflict(ROOM, "disk", conflict()?.version ?? "", ME);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  documents.session.undo(ME);
  set("a", { x: 11 });
  expect(conflict()).toMatchObject({ reason: "changed", places: [] });
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  await documents.save().catch(() => {});
  expect(await onDisk()).toBe(outside);
});

test("steps that a file from the disk would drop are counted until they are saved", async () => {
  run("entity.create", { entity: "c", parent: "b", components: {} });
  await writeOutside(startWith({ b: null }));
  await documents.resolveConflict(ROOM, "editor", conflict()?.version ?? "", ME);
  await Bun.write(join(root, ROOM), "{");
  await documents.filesChanged([ROOM]);
  expect(conflict()).toMatchObject({ reason: "invalid", steps: 1 });
});

const whole = (keep: "editor" | "disk", seen = conflict()?.version ?? "") =>
  documents.resolveConflict(ROOM, keep, seen, ME);
const refuseSave = async (text: string | null) => {
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  await documents.save().catch(() => {});
  expect(await Bun.file(join(root, ROOM)).exists()).toBe(text !== null);
  if (text !== null) expect(await onDisk()).toBe(text);
};

for (const [what, outside] of [
  ["deleted", null],
  ["changed in a way that asks about the whole file", startWith({ b: null })],
] as const) {
  test(`the editor's version of a file that was ${what} stays when it is chosen, also if the edit was undone`, async () => {
    run("entity.create", { entity: "c", parent: "b", components: {} });
    if (outside === null) await rm(join(root, ROOM));
    else await Bun.write(join(root, ROOM), outside);
    await documents.filesChanged([ROOM]);
    documents.session.undo(ME);
    const mine = documents.session.documents.get(ROOM);
    await whole("editor");
    expect(documents.session.documents.get(ROOM)).toBe(mine as SourceDocument);
    expect(conflict()).toBeUndefined();
    await documents.save();
    expect(await onDisk()).toBe(START);
  });
}

test("an answer that comes too late changes nothing, also if there are no edits left", async () => {
  run("entity.create", { entity: "c", parent: "b", components: {} });
  await writeOutside(startWith({ b: null }));
  const seen = conflict()?.version;
  documents.session.undo(ME);
  await rm(join(root, ROOM));
  const [mine, steps] = [documents.session.documents.get(ROOM), documents.session.history.length];
  for (const keep of ["editor", "disk"] as const) {
    const answer = whole(keep, seen);
    await expect(answer).rejects.toBeInstanceOf(OutdatedError);
    await answer.catch(() => {});
  }
  expect(documents.session.documents.get(ROOM)).toBe(mine as SourceDocument);
  expect(documents.session.history).toHaveLength(steps);
  expect(conflict()).toMatchObject({ reason: "deleted" });
});

for (const [what, next] of [
  ["something else", bothMoved.replace('"max": 5', '"max": 6')],
  ["only the formatting", JSON.stringify(JSON.parse(bothMoved))],
] as const) {
  test(`a choice for the disk that is undone is open again after ${what} changed on disk`, async () => {
    set("a", { x: 11 });
    await writeOutside(bothMoved);
    await choose("disk");
    await writeOutside(next);
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    documents.session.undo(ME);
    expect(places()).toEqual([{ path: X, editor: 11, disk: 33 }]);
    await refuseSave(next);
    documents.session.redo(ME);
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  });
}

test("a place where the disk's value was typed is open again when that is undone, whatever was saved", async () => {
  const typed = async () => {
    await open({ [ROOM]: START });
    set("a", { x: 11, y: 22 });
    await writeOutside(bothMoved);
    set("a", { x: 33 });
    expect(places()).toHaveLength(1);
  };
  await typed();
  await refuseSave(bothMoved);
  documents.session.undo(ME);
  expect(places()).toHaveLength(2);

  await typed();
  await choose("editor");
  await documents.save();
  documents.session.undo(ME);
  expect(places()).toEqual([{ path: X, editor: 11, disk: 33 }]);
  await refuseSave(bothMoved.replace("44", "22"));
});

test("the disk's change stays when the same one is undone here, or the one that was chosen instead", async () => {
  set("a", { x: 33 });
  await writeOutside(bothMoved);
  expect(conflict()).toBeUndefined();
  run("component.set", { entity: "b", component: "Transform2D", fields: { x: 4 } }, AGENT);
  await documents.save();
  documents.session.undo(ME);
  expect(places()).toEqual([{ path: X, editor: 1, disk: 33 }]);

  await open({ [ROOM]: START });
  set("a", { x: 11 });
  await writeOutside(bothMoved);
  await choose("editor");
  documents.session.undo(ME);
  expect(places()).toEqual([{ path: X, editor: 1, disk: 33 }]);
  documents.session.redo(ME);
  expect(conflict()).toBeUndefined();
});

test("what a save has overwritten is no question any more", async () => {
  set("a", { x: 11 });
  await writeOutside(bothMoved);
  await choose("disk");
  set("a", { x: 12 });
  await documents.save();
  documents.session.undo(ME);
  documents.session.undo(ME);
  expect(valuesOf("a")).toMatchObject({ Transform2D: { x: 11 } });
  expect(conflict()).toBeUndefined();
});

for (const [side, edit, outside] of [
  [
    "the editor",
    () => run("entity.delete", { entity: "b" }),
    startWith({ a: { Link: { target: "b" } } }),
  ],
  [
    "the disk",
    () => run("component.add", { entity: "a", component: "Link", fields: { target: "b" } }),
    startWith({ b: null }),
  ],
] as const) {
  test(`a reference to an entity that ${side} deleted is not merged without a question`, async () => {
    edit();
    const mine = documents.session.documents.get(ROOM);
    await writeOutside(outside);
    expect(conflict()).toMatchObject({ reason: "changed" });
    expect(documents.session.documents.get(ROOM)).toBe(mine as SourceDocument);
    await refuseSave(outside);
  });
}

test("renaming a prefab is refused while a referencing file has an unanswered conflict, and succeeds once answered", async () => {
  const [lamp, lantern] = ["prefabs/lamp.prefab", "prefabs/lantern.prefab"];
  const light = (max: number, prefab = "prefabs/lamp") =>
    startWith({ light: { prefab, overrides: { post: { Health: { max } } } } });
  await open({ [ROOM]: light(1) });
  set("light/post", { max: 2 }, "Health");
  await writeOutside(light(3));
  const place = {
    path: ["entities", "light", "overrides", "post", "Health", "max"],
    editor: 2,
    disk: 3,
  };
  expect(places()).toEqual([place]);
  await expect(
    documents.run("asset.rename", { from: lamp, to: lantern }, ME),
  ).rejects.toMatchObject({ code: "NOT_ALLOWED", issues: [{ file: ROOM }] });
  expect(await onDisk()).toBe(light(3));

  // Once answered, the rename succeeds atomically on disk and in the editor.
  await choose("disk");
  await documents.run("asset.rename", { from: lamp, to: lantern }, ME);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  expect(await onDisk()).toBe(light(3, "prefabs/lantern"));

  await documents.undo(ME);
  expect(await onDisk()).toBe(light(3));
  documents.session.undo(ME);
  expect(places()).toEqual([place]);
  await choose("editor");
  await documents.save();
  expect(await onDisk()).toBe(light(2));
});

/** Every value of every entity, with its prefab, as `id`, `id parent`, `id Component` or `id Component field`. */
function factsOf(document: SourceDocument, prefabs: DocumentSet): Map<string, unknown> {
  const all = new Map(prefabs).set(ROOM, document);
  const facts = new Map<string, unknown>();
  // The root of an instance, which keeps its name when it becomes an entity of its own.
  const nameOf = (id: string) => id.replace(/\/body$/, "");
  for (const entity of resolveDocument(all, registry, ROOM).entities.values()) {
    const { parent, components } = entity;
    const id = nameOf(entity.id);
    facts.set(id, true).set(`${id} parent`, parent && nameOf(parent));
    for (const [name, values] of Object.entries(components)) {
      facts.set(`${id} ${name}`, true);
      for (const [field, { default: standard }] of registry.get(name)?.fields ?? []) {
        facts.set(`${id} ${name} ${field}`, values[field] ?? standard);
      }
    }
  }
  return facts;
}

/** What holds a fact: the component of a field, the entity of a component. */
const holderOf = (fact: string) => fact.slice(0, fact.lastIndexOf(" "));

type Facts = ReadonlyMap<string, unknown>;

/** What has to come of both sides, and why they cannot both have what they want. */
function together(base: Facts, mine: Facts, theirs: Facts) {
  const wanted = new Map<string, unknown>();
  const disputed: string[] = [];
  for (const fact of new Set([...base.keys(), ...mine.keys(), ...theirs.keys()])) {
    const [was, a, b] = [base.get(fact), mine.get(fact), theirs.get(fact)];
    if (a !== was && b !== was && a !== b) disputed.push(fact);
    const value = a === was ? b : a;
    if (value !== undefined) wanted.set(fact, value);
  }
  for (const [fact, value] of wanted) {
    const isHeld = !fact.includes(" ") || wanted.has(holderOf(fact));
    const isBelow = fact.endsWith(" parent") && value !== null;
    if (!isHeld || (isBelow && !wanted.has(value as string))) disputed.push(fact);
  }
  return { wanted, disputed };
}

const sorted = (facts: Facts) => Object.fromEntries([...facts].sort());

/** What `from` changed is as it wanted it. */
function expectKept(now: Facts, base: Facts, from: Facts): void {
  const changed = [...new Set([...base.keys(), ...from.keys()])].filter(
    (fact) => base.get(fact) !== from.get(fact),
  );
  const pick = (facts: Facts) => Object.fromEntries(changed.map((fact) => [fact, facts.get(fact)]));
  expect(pick(now)).toEqual(pick(from));
}

function randomEdits(session: EditSession, random: (below: number) => number): void {
  const one = <T>(list: readonly T[]) => list[random(list.length)] as T;
  for (let left = 1 + random(3); left > 0; left--) {
    const entity = one([...session.resolve(ROOM).entities.keys()]);
    const component = one(["Transform2D", "Health"]);
    const fields =
      component === "Health"
        ? { [one(["max", "armor"])]: random(50) }
        : { [one(["x", "y"])]: random(50) };
    const at = { file: ROOM, entity, component };
    const top = { file: ROOM, entity: entity.split("/")[0] };
    const document = session.documents.get(ROOM) as { entities: JsonObject };
    const [name, input] = one<readonly [string, object]>([
      ["component.set", { ...at, fields }],
      ["component.set", { ...at, fields }],
      ["component.add", { ...at, fields }],
      ["component.remove", at],
      ["override.revert", at],
      ["entity.delete", { file: ROOM, entity }],
      ["entity.reparent", { file: ROOM, entity, parent: one(["a", "unit", "unit/arm", null]) }],
      ["entity.rename", { ...top, to: `r${random(3)}` }],
      [
        "entity.create",
        {
          file: ROOM,
          entity: `unit/n${random(2)}`,
          parent: one(["unit/arm", "unit/hand"]),
          components: { [component]: fields },
        },
      ],
      [
        "entity.create",
        { file: ROOM, entity: `n${random(2)}`, parent: one(["a", "unit"]), components: {} },
      ],
      ["prefab.makeLocal", { file: ROOM, entity: "unit" }],
      ["document.write", { file: ROOM, document: { entities: { ...document.entities, a: UNIT } } }],
    ]);
    try {
      session.run(name, input, ME);
    } catch {
      // Not possible for this entity.
      left++;
    }
  }
}

test("an answer is taken back by undo also after a save that could not write", async () => {
  set("a", { x: 2 });
  const outside = startWith({ a: { Transform2D: { x: 3, y: 2 }, Health: { max: 5 } } });
  await writeOutside(outside);
  await choose("editor");
  await chmod(join(root, ROOM), 0o444);
  try {
    await expect(documents.save()).rejects.toThrow("read-only");
  } finally {
    await chmod(join(root, ROOM), 0o644);
  }
  expect(documents.state).toMatchObject({ unsaved: [ROOM], conflicts: [] });
  documents.session.undo(ME);
  expect(places()).toMatchObject([{ editor: 1, disk: 3 }]);
  await expect(documents.save()).resolves.toBeUndefined();
  expect(await onDisk()).toBe(outside);
});

/** Runs `action`, and something else at the moment when it is about to write `file`. */
async function whileWriting(
  action: () => Promise<void>,
  meanwhile: () => void,
  file = ROOM,
): Promise<unknown> {
  const { write, exchange } = ProjectFiles.prototype;
  let isDone = false;
  const before = async (path: string) => {
    await Promise.resolve();
    if (path !== file || isDone) return;
    isDone = true;
    meanwhile();
  };
  using _write = spyOn(ProjectFiles.prototype, "write").mockImplementation(async function (
    this: ProjectFiles,
    ...args
  ) {
    await before(args[0]);
    await write.apply(this, args);
  });
  using _exchange = spyOn(ProjectFiles.prototype, "exchange").mockImplementation(async function (
    this: ProjectFiles,
    ...args
  ) {
    await before(args[0]);
    return exchange.apply(this, args);
  });
  // The spy ends with this function.
  return await action().then(
    () => null,
    (error: unknown) => error,
  );
}

for (const isWritten of [true, false]) {
  test(`answers that are undone while a save ${isWritten ? "writes" : "cannot write"} are open again where the disk still has the other value`, async () => {
    const scene = (x: number, y: number) =>
      startWith({ a: { Transform2D: { x, y }, Health: { max: 5 } } });
    const x = set("a", { x: 11 });
    set("a", { y: 12 });
    await writeOutside(scene(33, 34));
    const [atX, atY] = places();
    await choose("editor", [atX as ConflictPlace]);
    await choose("disk", [atY as ConflictPlace]);
    const undo = () => {
      documents.session.undo(ME);
      documents.session.undoStep(x?.id as number, AGENT);
    };
    const error = await whileWriting(
      () => documents.save(),
      () => {
        undo();
        if (!isWritten) throw new Error("no space left");
      },
    );
    expect(String(error)).toMatch(isWritten ? "null" : "no space left");
    // What the save has written over is gone, and the rest has to be decided.
    const open = [
      ...(isWritten ? [] : [{ ...atX, editor: 1 }]),
      { path: ["entities", "a", "Transform2D", "y"], editor: 12, disk: 34 },
    ];
    expect(places()).toEqual(open as ConflictPlace[]);
    await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
    expect(await onDisk()).toBe(isWritten ? scene(11, 34) : scene(33, 34));
    await choose("editor");
    await documents.save();
    expect(await onDisk()).toBe(scene(1, 12));
  });
}

test("undoing a saved change of an instance is an edit, also after the file was broken in between", async () => {
  const saved = startWith({ lamp: { prefab: "prefabs/lamp" } });
  await open({ [ROOM]: saved });
  set("lamp/glass", { x: 10 });
  for (const text of ["{", saved]) {
    await writeOutside(text);
    await documents.resolveConflict(ROOM, "editor", conflict()?.version ?? "", ME);
  }
  await documents.save();
  documents.session.undo(ME);
  expect(documents.state).toEqual({ unsaved: [ROOM], conflicts: [], diskProblems: [] });
  await documents.save();
  expect(await onDisk()).toBe(saved);
});

test("an answer is open again when the edit that it was about is undone by a redo", async () => {
  const edit = set("a", { x: 2 });
  // Taken back, and that too: the edit is there.
  documents.session.undoStep(edit?.id as number, ME);
  documents.session.undo(ME);
  await writeOutside(startWith({ a: { Transform2D: { x: 3, y: 2 }, Health: { max: 5 } } }));
  await choose("editor");
  documents.session.redo(ME);
  expect(places()).toMatchObject([{ editor: 1, disk: 3 }]);
  // And is the same answer again for the same content.
  documents.session.undo(ME);
  expect(documents.state).toEqual({ unsaved: [ROOM], conflicts: [], diskProblems: [] });
});

test("undo and redo lead back to an answer inside a list that was merged before", async () => {
  const map = (layers: readonly object[]) => mapKind.serialize({ layers } as DataRoot);
  await open({ [MAP]: map([{ a: 1, c: 3 }, { b: 2 }]) });
  const write = (path: readonly string[], value: unknown, source: "user:1" | "agent:1") =>
    run("data.set", { file: MAP, path, value }, source);
  write(["layers"], [{ a: 1, c: 3 }], AGENT);
  const edit = write(["layers", "0", "c"], 4, ME);
  await writeOutside(map([{ a: 1, d: 9 }]), MAP);
  documents.session.undoStep(edit?.id as number, ME);
  await documents.resolvePlaces(MAP, "editor", places(MAP), ME);
  const answered = documents.state;
  expect(answered).toEqual({ unsaved: [MAP], conflicts: [], diskProblems: [] });
  documents.session.undo(ME);
  expect(places(MAP)).not.toEqual([]);
  documents.session.redo(ME);
  expect(documents.state).toEqual(answered);
});

test("what was saved during a drag that changes nothing is known after it", async () => {
  set("a", { x: 2 });
  await writeOutside(startWith({ a: { Transform2D: { x: 3, y: 2 }, Health: { max: 5 } } }));
  await choose("editor");
  let drag = null as ReturnType<typeof documents.session.begin> | null;
  await whileWriting(
    () => documents.save(),
    () => {
      documents.session.undo(ME);
      expect(places()).toHaveLength(1);
      drag = documents.session.begin(AGENT, "drag");
    },
  );
  drag?.commit();
  expect(documents.state).toEqual({ unsaved: [ROOM], conflicts: [], diskProblems: [] });
});

const LAMP = "prefabs/lamp.prefab";
const LANTERN = "prefabs/lantern.prefab";
const renameLamp = () =>
  documents.run("asset.rename", { from: LAMP, to: LANTERN }, ME).then(() => undefined);
const withLamp = (prefab: string, b: number, max = 5) =>
  startWith({
    a: { Transform2D: { x: 1, y: 2 }, Health: { max } },
    b: { parent: "a", Transform2D: { x: b } },
    light: { prefab },
  });

for (const when of ["before a rename", "while a rename writes the new names"] as const) {
  test(`what somebody else wrote ${when}, without the watcher, is on disk together with the new name`, async () => {
    await open({ [ROOM]: withLamp("prefabs/lamp", 3) });
    const theirs = () => writeFileSync(join(root, ROOM), withLamp("prefabs/lamp", 777));
    if (when === "before a rename") {
      theirs();
      await renameLamp();
      expect(await onDisk()).toBe(withLamp("prefabs/lantern", 777));
    } else {
      // Mid-write external change rejects with FILE_CHANGED and rolls back moved files; retrying takes over 777 and succeeds.
      expect(await whileWriting(renameLamp, theirs)).toMatchObject({ code: "FILE_CHANGED" });
      expect(await onDisk(LAMP)).not.toBeNull();
      expect(await Bun.file(join(root, LANTERN)).exists()).toBe(false);
      expect(await onDisk()).toBe(withLamp("prefabs/lamp", 777));
      await renameLamp();
      expect(await onDisk()).toBe(withLamp("prefabs/lantern", 777));
    }
    await documents.save();
    expect(await onDisk()).toBe(withLamp("prefabs/lantern", 777));
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  });
}

test("a rename writes only the disk version of referencing files, leaving unsaved edits unsaved", async () => {
  await open({ [ROOM]: withLamp("prefabs/lamp", 3) });
  set("a", { max: 6 }, "Health");
  await renameLamp();
  expect(documents.state).toEqual({ unsaved: [ROOM], conflicts: [], diskProblems: [] });
  expect(await onDisk()).toBe(withLamp("prefabs/lantern", 3));
  await documents.undo(ME);
  expect(await onDisk()).toBe(withLamp("prefabs/lamp", 3));
  await renameLamp();
  expect(await onDisk()).toBe(withLamp("prefabs/lantern", 3));
  await documents.save();
  expect(await onDisk()).toBe(withLamp("prefabs/lantern", 3, 6));
});

test("a rename is refused while a referencing file has a conflict on an instance or variant", async () => {
  const file = "prefabs/big-unit.prefab";
  const variant = { base: "prefabs/unit", overrides: { body: { Health: { max: 50 } } } };
  await open({ [file]: JSON.stringify(variant) });
  const armor = { entity: "body", component: "Health", fields: { armor: 4 } };
  run("component.set", { file, ...armor }, AGENT);
  run("prefab.instantiate", { file, entity: "lamp", prefab: "prefabs/lamp", parent: "arm" });
  const glass = { Transform2D: { y: 110 } };
  const lamp = { parent: "arm", prefab: "prefabs/lamp", overrides: { glass } };
  await writeOutside(JSON.stringify({ ...variant, added: { lamp } }), file);
  await expect(renameLamp()).rejects.toMatchObject({ code: "NOT_ALLOWED", issues: [{ file }] });
});

test("a rename is refused while a referencing file has an unanswered entity/instance conflict", async () => {
  await open({ [ROOM]: startWith({ b: { parent: "a" } }) });
  run("entity.delete", { entity: "b" });
  await writeOutside(startWith({ b: { parent: "a", prefab: "prefabs/lamp" } }));
  const [asked] = places();
  expect(asked).toMatchObject({ path: ["entities", "b"], disk: { prefab: "prefabs/lamp" } });
  await expect(renameLamp()).rejects.toMatchObject({
    code: "NOT_ALLOWED",
    issues: [{ file: ROOM }],
  });
  expect(places()).toEqual([asked as ConflictPlace]);
});

test("references agree by value when disk and editor name the same file after a rename, and undo only reverses recorded disk edits", async () => {
  const lamp = { parent: "a", prefab: "prefabs/lamp" };
  run("prefab.instantiate", { entity: "lamp", prefab: "prefabs/lamp", parent: "a" });
  await renameLamp();
  // Outside writes the same post-rename reference: editor and disk now agree by value.
  await writeOutside(startWith({ lamp: { ...lamp, prefab: "prefabs/lantern" } }));
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  // Undo reverses only the recorded editor edit (forward rename made no disk edit to ROOM);
  // disk's outside edit still names the moved-back prefab and surfaces as an invalid conflict.
  await documents.undo(ME);
  expect(await onDisk()).toBe(startWith({ lamp: { ...lamp, prefab: "prefabs/lantern" } }));
  expect(documents.state.conflicts).toMatchObject([
    { file: ROOM, reason: "invalid", answers: ["editor"], issues: [{ code: "missing-prefab" }] },
  ]);
  await documents.resolveConflict(ROOM, "editor", conflict()?.version ?? "", ME);
  await documents.save();
  expect(await onDisk()).toBe(startWith({ lamp }));
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
});

test("the answer disk is refused if another edit has come since, but not if it is for one place", async () => {
  set("a", { x: 2 });
  await writeOutside(startWith({ a: { Transform2D: { x: 3, y: 2 }, Health: { max: 5 } } }));
  const { version = "", places: seen = [] } = conflict() ?? {};
  run("component.set", { entity: "b", component: "Transform2D", fields: { x: 99 } }, AGENT);
  const answer = documents.resolveConflict(ROOM, "disk", version, ME);
  await expect(answer).rejects.toBeInstanceOf(OutdatedError);
  expect(valuesOf("b")).toMatchObject({ Transform2D: { x: 99 } });
  await choose("disk", seen);
  expect(valuesOf("a")).toMatchObject({ Transform2D: { x: 3 } });
  expect(valuesOf("b")).toMatchObject({ Transform2D: { x: 99 } });
});

for (const [what, message, breakIt, repair] of [
  [
    "became a folder",
    "is a folder",
    (file: string) => {
      rmSync(file);
      mkdirSync(file);
    },
    (file: string) => rmSync(file, { recursive: true }),
  ],
  [
    "may not be read",
    "may not be read",
    (file: string) => chmodSync(file, 0o000),
    (file: string) => chmodSync(file, 0o644),
  ],
] as const) {
  test(`a file that ${what} keeps no other file back, and can be used again once it is all right`, async () => {
    set("a", { x: 2 });
    run("entity.create", { file: OTHER, entity: "new", components: {} });
    breakIt(join(root, ROOM));
    await documents.filesChanged([ROOM]);
    expect(documents.state.conflicts).toMatchObject([
      { file: ROOM, reason: "invalid", issues: [{ message }], answers: [] },
    ]);
    await expect(documents.save()).rejects.toEqual(new NotSavedError([ROOM]));
    expect(await onDisk(OTHER)).toContain("new");
    const version = conflict()?.version ?? "";
    for (const keep of ["editor", "disk"] as const) {
      const answer = documents.resolveConflict(ROOM, keep, version, ME);
      await expect(answer).rejects.toThrow(message);
    }
    repair(join(root, ROOM));
    writeFileSync(join(root, ROOM), START);
    // A save looks again, whether or not anybody has told about it.
    await documents.save();
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    expect(await onDisk()).toContain(`"x": 2`);
  });
}

test("a new file can be taken back and brought back while somebody has a closed folder in its place", async () => {
  const file = "prefabs/part.prefab";
  run("prefab.extract", { file: UNIT_FILE, entity: "arm", prefab: "prefabs/part" });
  const made = documents.session.documents.get(file);
  const path = join(root, file);
  mkdirSync(path, { mode: 0 });
  try {
    await documents.filesChanged([file]);
    documents.session.undo(ME);
    expect(documents.session.documents.has(file)).toBe(false);
    documents.session.redo(ME);
    expect(documents.session.documents.get(file)).toEqual(made);
    expect(conflict(file)).toMatchObject({ reason: "invalid", answers: [] });
  } finally {
    chmodSync(path, 0o755);
  }
});

test("a file that becomes a folder during a save is a question about that file, also if nobody may look into it", async () => {
  set("a", { x: 2 });
  run("entity.create", { file: OTHER, entity: "new", components: {} });
  const path = join(root, ROOM);
  const close = () => {
    rmSync(path);
    mkdirSync(path, { mode: 0 });
  };
  const error = await whileWriting(() => documents.save(), close);
  chmodSync(path, 0o755);
  rmSync(path, { recursive: true });
  expect(error).toEqual(new NotSavedError([ROOM]));
  expect(conflict()).toMatchObject({ reason: "invalid", answers: [] });
  expect(await onDisk(OTHER)).toContain("new");
});

test("a file that cannot be written keeps no other file back", async () => {
  set("a", { x: 2 });
  run("entity.create", { file: OTHER, entity: "new", components: {} });
  const fail = () => {
    throw new Error("no space left");
  };
  // The first of the two.
  const error = await whileWriting(() => documents.save(), fail, OTHER);
  expect(String(error)).toMatch("no space left");
  expect(await onDisk(OTHER)).toBe(write({}, OTHER));
  expect(await onDisk()).toContain(`"x": 2`);
  const diskProblems = [{ file: OTHER, reason: "unwritten", message: "no space left" }] as const;
  expect(documents.state).toEqual({ unsaved: [OTHER], conflicts: [], diskProblems });
  await documents.save();
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
});

test("a file that was deleted here and changed or broken on disk can be deleted for good, or taken back", async () => {
  const remove = () => run("document.write", { file: ROOM, document: null });
  const changed = startWith({ b: null });
  for (const [outside, answers] of [
    ["{", ["editor"]],
    [changed, ["editor", "disk"]],
  ] as const) {
    await open({ [ROOM]: START });
    remove();
    await writeOutside(outside);
    expect(conflict()).toMatchObject({ answers });
    await documents.resolveConflict(ROOM, "editor", conflict()?.version ?? "", ME);
    await documents.save();
    expect(await Bun.file(join(root, ROOM)).exists()).toBe(false);
  }
  await writeOutside(START);
  remove();
  await writeOutside(changed);
  await documents.resolveConflict(ROOM, "disk", conflict()?.version ?? "", ME);
  expect(documents.session.documents.get(ROOM)).toEqual(parseDocument(changed, ROOM, registry));
  const added = "scenes/new.scene";
  // Nobody here has ever had it.
  await writeOutside("{", added);
  expect(conflict(added)).toMatchObject({ reason: "invalid", answers: [] });
  rmSync(join(root, added));
  await documents.filesChanged([added]);
  // Both have made it, and one of them takes that back.
  run("document.write", { file: added, document: { entities: {} } });
  await writeOutside(write({}, added), added);
  documents.session.undo(ME);
  expect(conflict(added)).toMatchObject({ reason: "changed", answers: ["editor", "disk"] });
  await documents.resolveConflict(added, "editor", conflict(added)?.version ?? "", ME);
  await documents.save();
  expect(await Bun.file(join(root, added)).exists()).toBe(false);
});

test("what somebody else writes between the last look at a file and its deletion stays", async () => {
  run("document.write", { file: ROOM, document: null });
  const theirs = startWith({ b: null });
  const files = ProjectFiles.prototype as unknown as { bytes(file: string): Uint8Array | null };
  const { bytes } = files;
  const error = await whileWriting(
    () => documents.save(),
    () => {
      const spy = spyOn(files, "bytes").mockImplementation(function (this: ProjectFiles, file) {
        spy.mockRestore();
        const seen = bytes.call(this, file);
        writeFileSync(join(root, ROOM), theirs);
        return seen;
      });
    },
  );
  expect(error).toEqual(new NotSavedError([ROOM]));
  expect(await onDisk()).toBe(theirs);
  expect(conflict()).toMatchObject({ reason: "changed", answers: ["editor", "disk"] });
});

test("after a save over a file that both sides have made, undoing it is a delete like any other", async () => {
  const added = "scenes/new.scene";
  run("document.write", { file: added, document: { entities: { a: { Health: { max: 2 } } } } });
  await writeOutside(write({ a: { Health: { max: 3 } } }, added), added);
  await documents.resolveConflict(added, "editor", conflict(added)?.version ?? "", ME);
  await documents.save();
  documents.session.undo(ME);
  expect(documents.state).toEqual({ unsaved: [added], conflicts: [], diskProblems: [] });
  await documents.save();
  expect(await Bun.file(join(root, added)).exists()).toBe(false);
});

test("undoing everything gives the file the text that somebody else wrote, whatever was saved and in any order", async () => {
  // Not formatted as the engine would, and with a default value.
  const theirs = `{"entities":{"a":{"Health":{"max":10,"armor":3}},"b":{"Transform2D":{"x":1}}}}`;
  await open({ [ROOM]: theirs });
  set("b", { x: 2 });
  run("component.add", { entity: "a", component: "Transform2D", fields: { x: 4 } }, AGENT);
  await documents.save();
  documents.session.undo(ME);
  documents.session.undo(AGENT);
  await documents.save();
  expect(await onDisk()).toBe(theirs);
});

test("what somebody else writes while a save is at work is merged or asked about, and not lost", async () => {
  const theirs = (x: number, max: number) =>
    startWith({ a: { Transform2D: { x, y: 2 }, Health: { max } } });
  for (const [outside, saved] of [
    [theirs(1, 9), theirs(2, 9)],
    [theirs(3, 9), null],
  ] as const) {
    await open({ [ROOM]: START });
    set("a", { x: 2 });
    const saving = documents.save().catch((error: unknown) => error);
    // It has compared the files by now, and is not done.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    writeFileSync(join(root, ROOM), outside);
    expect(await saving).toEqual(saved === null ? new NotSavedError([ROOM]) : undefined);
    expect(places()).toHaveLength(saved === null ? 1 : 0);
    expect(await onDisk()).toBe(saved ?? outside);
  }
});

test("whatever both sides do, nothing that one of them changed is lost without a question", async () => {
  const seen = { merged: 0, places: 0, whole: 0 };
  for (let seed = 1; seed <= 600; seed++) {
    let state = seed * 2654435761;
    const random = (below: number) => {
      state = Math.imul(state ^ (state >>> 15), 2246822519) + 0x6d2b79f5;
      return ((state ^ (state >>> 13)) >>> 0) % below;
    };
    await open({ [ROOM]: START });
    const prefabs = documents.session.documents;
    const facts = (document = documents.session.documents.get(ROOM)) =>
      factsOf(document as SourceDocument, prefabs);
    const disk = new EditSession({ registry, documents: prefabs });
    randomEdits(documents.session, random);
    randomEdits(disk, random);
    const [base, mine] = [facts(prefabs.get(ROOM)), facts()];
    const other = disk.documents.get(ROOM) as SourceDocument;
    const theirs = facts(other);
    const outside = serializeDocument(other, ROOM, registry);
    try {
      await writeOutside(outside);
      const { wanted, disputed } = together(base, mine, theirs);
      const asked = conflict();
      if (!asked) {
        expect(disputed).toEqual([]);
        expect(sorted(facts())).toEqual(sorted(wanted));
        seen.merged++;
        continue;
      }
      seen[asked.places.length > 0 ? "places" : "whole"]++;
      expectKept(facts(), base, mine);
      const decide = (keep: "editor" | "disk") =>
        asked.places.length > 0
          ? choose(keep, asked.places)
          : documents.resolveConflict(ROOM, keep, asked.version, ME);
      await decide("disk");
      expect(conflict()).toBeUndefined();
      expectKept(facts(), base, theirs);
      documents.session.undo(ME);
      expectKept(facts(), base, mine);
      expect(conflict()).toBeDefined();
      const again = conflict()?.places ?? [];
      if (again.length > 0) await choose("editor", again);
      else await documents.resolveConflict(ROOM, "editor", conflict()?.version ?? "", ME);
      await documents.save();
      expectKept(facts(parseDocument(await onDisk(), ROOM, registry)), base, mine);
    } catch (error) {
      console.log(`seed ${seed}`, JSON.stringify(documents.state.conflicts), outside);
      throw error;
    }
  }
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(20);
}, 60_000);

test("undoStep and resolveConflict(disk) inside a list whose length changed earlier do not erase foreign changes on other items", async () => {
  const map = (layers: readonly object[]) => mapKind.serialize({ layers } as DataRoot);
  await open({
    [MAP]: map([
      { name: "floor", chunks: {} },
      { name: "walls", chunks: {} },
    ]),
  });
  const writeMap = (path: readonly string[], value: unknown, source: "user:1" | "agent:1" = ME) =>
    run("data.set", { file: MAP, path, value }, source);

  // Step 1 changes list length (2 -> 3); Step 2 edits only inside item 0.
  writeMap(
    ["layers"],
    [
      { name: "floor", chunks: {} },
      { name: "walls", chunks: {} },
      { name: "sky", chunks: {} },
    ],
    AGENT,
  );
  const step2 = writeMap(["layers", "0", "chunks", "2,0"], [], ME);

  // Outside writes item 0's edit AND adds a foreign chunk in item 1.
  await writeOutside(
    map([
      { name: "floor", chunks: { "2,0": [] } },
      { name: "walls", chunks: { "2,0": ["166 2"] } },
      { name: "sky", chunks: {} },
    ]),
    MAP,
  );
  expect(places(MAP)).toEqual([{ path: ["layers", "1", "chunks", "2,0"], disk: ["166 2"] }]);

  const rev2 = documents.session.undoStep(step2?.id as number, AGENT);
  const revRev2 = documents.session.undoStep(rev2?.id as number, AGENT);
  // Choose disk on item 1, then bounce item 0's undoStep and undo the disk choice.
  await documents.resolvePlaces(
    MAP,
    "disk",
    [{ path: ["layers", "1", "chunks", "2,0"], disk: ["166 2"] }],
    ME,
  );
  const rev3 = documents.session.undoStep(revRev2?.id as number, AGENT);
  documents.session.undo(AGENT);
  expect(rev3).not.toBeNull();
  documents.session.undo(AGENT);
  documents.session.undo(ME);
  expect(places(MAP)).toContainEqual({ path: ["layers", "1", "chunks", "2,0"], disk: ["166 2"] });

  // Undoing item 0's undoStep brings step2 back without touching item 1: item 1's conflict must stay open,
  // and saving must refuse to overwrite disk's ["166 2"].
  documents.session.undo(AGENT);
  expect(places(MAP)).toEqual([{ path: ["layers", "1", "chunks", "2,0"], disk: ["166 2"] }]);
  run("data.set", { file: MAP, path: ["layers", "0", "chunks", "0,0"], value: ["1 1"] }, ME);
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  expect(JSON.parse(await onDisk(MAP)).layers[1]).toEqual({
    name: "walls",
    chunks: { "2,0": ["166 2"] },
  });
  await rm(join(root, MAP), { force: true });
});

test("an answer that was given while a step was undone is open again when the step is back, and given again without it", async () => {
  const theirs = startWith({ a: { Transform2D: { x: 99, y: 2 }, Health: { max: 5 } } });
  set("a", { x: 10 });
  await writeOutside(theirs);
  documents.session.undo(ME);
  expect(places()).toMatchObject([{ editor: 1, disk: 99 }]);
  await choose("editor");
  expect(conflict()).toBeUndefined();

  // Nobody has said that 10 stays.
  documents.session.redo(ME);
  expect(places()).toMatchObject([{ editor: 10, disk: 99 }]);
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  expect(await onDisk()).toBe(theirs);
  documents.session.undo(ME);
  expect(documents.state).toEqual({ unsaved: [ROOM], conflicts: [], diskProblems: [] });
});

test("an answer for a list is open again when a step inside an item that the disk removed is back by redo, whatever replaced the list before", async () => {
  const floor = { name: "floor", chunks: {} };
  const walls = { name: "walls", chunks: {} };
  const map = (layers: readonly object[]) => mapKind.serialize({ layers } as DataRoot);
  for (const hasList of [false, true]) {
    await open({ [MAP]: map([floor, walls]) });
    const writeMap = (path: readonly string[], value: unknown, source: "user:1" | "agent:1") =>
      run("data.set", { file: MAP, path, value }, source);
    if (hasList) writeMap(["layers"], [floor, walls, { name: "sky", chunks: {} }], AGENT);
    writeMap(["layers", "1", "chunks", "2,0"], ["1 ."], ME);
    await writeOutside(map([floor]), MAP);
    documents.session.undo(ME);
    expect(places(MAP).map(({ path }) => path)).toEqual([["layers"]]);
    await documents.resolvePlaces(MAP, "editor", places(MAP), ME);
    expect(conflict(MAP)).toBeUndefined();

    documents.session.redo(ME);
    expect(places(MAP).map(({ path }) => path)).toEqual([["layers"]]);
    await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
    expect(await onDisk(MAP)).toBe(map([floor]));
    documents.session.undo(ME);
    expect(conflict(MAP)).toBeUndefined();
  }
});

test("an answer for a list goes with a step inside an item that the disk removed, also after a step that replaced the list", async () => {
  const floor = { name: "floor", chunks: {} };
  const walls = { name: "walls", chunks: {} };
  const map = (layers: readonly object[]) => mapKind.serialize({ layers } as DataRoot);
  await open({ [MAP]: map([floor, walls]) });
  const writeMap = (path: readonly string[], value: unknown, source: "user:1" | "agent:1" = ME) =>
    run("data.set", { file: MAP, path, value }, source);

  writeMap(["layers"], [floor, walls, { name: "sky", chunks: {} }], AGENT);
  const tile = writeMap(["layers", "1", "chunks", "2,0"], ["1 ."]);
  await writeOutside(map([floor]), MAP);
  const withoutTile = documents.session.undoStep(tile?.id as number, ME);
  expect(places(MAP).map(({ path }) => path)).toEqual([["layers"]]);
  await documents.resolvePlaces(MAP, "editor", places(MAP), ME);
  expect(conflict(MAP)).toBeUndefined();

  // The tile is back: the answer was for a list without it.
  documents.session.undoStep(withoutTile?.id as number, ME);
  expect(places(MAP).map(({ path }) => path)).toEqual([["layers"]]);
  await expect(documents.save()).rejects.toBeInstanceOf(NotSavedError);
  expect(await onDisk(MAP)).toBe(map([floor]));
});
