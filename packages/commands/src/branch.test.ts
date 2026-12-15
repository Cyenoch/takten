import { expect, test } from "bun:test";

import { createWorld, defineComponent, eid, i32, type EntityId } from "@takten/ecs";
import {
  ComponentRegistry,
  compileScene,
  parseDocument,
  serializeDocument,
  spawnScene,
  type DocumentSet,
} from "@takten/scene";
import {
  ChildOf,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
} from "@takten/transform";

import { CommandError, EditSession, copyEntities } from "./index";

const Follow = defineComponent("Follow", { target: eid() });
const Health = defineComponent("Health", { max: i32(10) });
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(Inherit2D)
  .register(Follow)
  .register(Health);

const ROOM = "room.scene";
const HALL = "hall.scene";
const DOOR = "prefabs/door.prefab";
const ME = "user:a";

const files: Record<string, unknown> = {
  [DOOR]: {
    root: "body",
    entities: {
      body: { Transform2D: { x: 12 }, Health: {} },
      knob: { parent: "body", Transform2D: { x: 4 }, Health: {} },
    },
  },
  [ROOM]: {
    entities: {
      door: { prefab: "prefabs/door", overrides: { knob: { Health: { max: 3 } } } },
      lamp: { Transform2D: { x: 10, y: 5, rotation: 0.5 }, Follow: { target: "door/knob" } },
      bulb: { parent: "lamp", Transform2D: { y: -2 }, Follow: { target: "lamp" } },
      key: { Transform2D: { x: 1 }, Follow: { target: "bulb" } },
      big: { Transform2D: { x: 4, scaleX: 2, scaleY: 2 } },
      squashed: { Transform2D: { x: 4, scaleX: 2, scaleY: 1 } },
      flat: { Transform2D: { scaleX: 0 } },
    },
  },
  [HALL]: { entities: { lamp: { Transform2D: {} } } },
};
const base = (extra: Record<string, unknown> = {}): DocumentSet =>
  new Map(
    Object.entries({ ...files, ...extra }).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );

const json = (session: EditSession, file = ROOM) =>
  JSON.parse(serializeDocument(session.documents.get(file) ?? {}, file, registry));
const texts = (session: EditSession) =>
  [...session.documents].map(([file, doc]) => serializeDocument(doc, file, registry));
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommandError) return error.code;
    throw error;
  }
  return "none";
};

/** World position and `Follow.target` (as a stable id) of every entity of the compiled scene. */
function spawned(session: EditSession, file = ROOM) {
  const world = createWorld({
    maxEntities: 64,
    components: [Transform2D, GlobalTransform2D, PrevGlobalTransform2D, Inherit2D, Follow, Health],
    relations: [ChildOf],
  });
  const scene = compileScene(file, {
    documents: session.documents,
    registry,
    resolveAsset: () => 0,
  });
  const { entities, stableIds } = spawnScene(world, scene);
  const out: Record<string, { x: number; y: number; target?: string; max?: number }> = {};
  for (const [id, e] of entities) {
    const g = world.get(e, GlobalTransform2D);
    const target = world.has(e, Follow)
      ? stableIds.get(world.get(e, Follow).target as EntityId)
      : undefined;
    const max = world.has(e, Health) ? world.get(e, Health).max : undefined;
    out[id] = {
      x: Math.round(g.tx * 1e9) / 1e9,
      y: Math.round(g.ty * 1e9) / 1e9,
      ...(target && { target }),
      ...(max !== undefined && { max }),
    };
  }
  return out;
}

test("copy and paste into another scene: new ids, references inside the copy follow, one undo step", () => {
  const session = new EditSession({ registry, documents: base() });
  const before = texts(session);
  const clipboard = copyEntities(session.documents, registry, ROOM, ["lamp", "door"]);
  // JSON on its way through the system clipboard.
  session.run("entity.paste", { file: HALL, clipboard: JSON.parse(JSON.stringify(clipboard)) }, ME);
  expect(session.history).toHaveLength(1);
  expect(json(session, HALL).entities).toEqual({
    door: { prefab: "prefabs/door", overrides: { knob: { Health: { max: 3 } } } },
    lamp: { Transform2D: {} },
    "lamp-2": { Transform2D: { x: 10, y: 5, rotation: 0.5 }, Follow: { target: "door/knob" } },
    bulb: { parent: "lamp-2", Transform2D: { y: -2 }, Follow: { target: "lamp-2" } },
  });
  session.undo(ME);
  expect(texts(session)).toEqual(before);

  // `key` follows `bulb`, which stays behind.
  const alone = copyEntities(session.documents, registry, ROOM, ["key"]);
  expect(codeOf(() => session.run("entity.paste", { file: HALL, clipboard: alone }, ME))).toBe(
    "NOT_ALLOWED",
  );
  expect(texts(session)).toEqual(before);
});

test("duplicating keeps parents, references to what was not copied, and the prefab link", () => {
  const session = new EditSession({ registry, documents: base() });
  const original = spawned(session);
  session.run("entity.duplicate", { file: ROOM, entities: ["bulb", "door"] }, ME);
  expect(session.history).toHaveLength(1);
  const now = spawned(session);
  expect(now["bulb-2"]).toEqual(original["bulb"]!);
  expect(now["door-2/knob"]).toEqual(original["door/knob"]!);
  expect(json(session).entities["door-2"].prefab).toBe("prefabs/door");
  // An entity of an instance is copied as a plain entity with its values.
  session.run("entity.duplicate", { file: ROOM, entities: ["door/knob"] }, ME);
  expect(json(session).entities["knob"]).toEqual({
    parent: "door/body",
    Health: { max: 3 },
    Transform2D: { x: 4 },
  });
});

test("copies of a numbered entity count on", () => {
  const moths = { "moth-1": { Health: {} }, moth: { Health: {} } };
  const session = new EditSession({ registry, documents: base({ [HALL]: { entities: moths } }) });
  const duplicate = (...entities: string[]) =>
    session.run("entity.duplicate", { file: HALL, entities }, ME);
  duplicate("moth-1");
  duplicate("moth-2");
  duplicate("moth-1", "moth-3");
  expect(Object.keys(json(session, HALL).entities).sort()).toEqual([
    "moth",
    "moth-1",
    "moth-2",
    "moth-3",
    "moth-4",
    "moth-5",
  ]);
});

test("a copy that hangs on an entity inside a copied instance hangs on the same entity of the new one", () => {
  const session = new EditSession({ registry, documents: base() });
  session.run("entity.reparent", { file: ROOM, entity: "big", parent: "door/knob" }, ME);
  session.run("entity.reparent", { file: ROOM, entity: "key", parent: "door" }, ME);
  session.run("entity.duplicate", { file: ROOM, entities: ["door"] }, ME);
  const { entities } = session.resolve(ROOM);
  expect(["big-2", "key-2"].map((id) => entities.get(id)?.parent)).toEqual([
    "door-2/knob",
    "door-2/body",
  ]);
});

test("reparenting can keep the place in the world, and refuses what a transform cannot hold", () => {
  const session = new EditSession({ registry, documents: base() });
  const before = spawned(session);
  session.run(
    "entity.reparent",
    { file: ROOM, entity: "key", parent: "big", keepGlobal: true },
    ME,
  );
  expect(session.history).toHaveLength(1);
  expect(json(session).entities.key.Transform2D).toEqual({ x: -1.5, scaleX: 0.5, scaleY: 0.5 });
  expect(spawned(session).key).toEqual(before.key!);
  session.run(
    "entity.reparent",
    { file: ROOM, entity: "bulb", parent: null, keepGlobal: true },
    ME,
  );
  expect(spawned(session).bulb).toEqual(before.bulb!);

  const texts0 = texts(session);
  const into = (parent: string) => () =>
    session.run("entity.reparent", { file: ROOM, entity: "lamp", parent, keepGlobal: true }, ME);
  expect(codeOf(into("squashed"))).toBe("NOT_ALLOWED");
  expect(codeOf(into("flat"))).toBe("NOT_ALLOWED");
  expect(texts(session)).toEqual(texts0);
});

test("reparenting keeps the place of what does not inherit everything, also under an uneven scale", () => {
  const level = {
    Transform2D: { x: 6, y: 2, rotation: 0.3 },
    Inherit2D: { rotation: false, scale: false },
  };
  const fixed = { Transform2D: { x: 6, y: 2 }, Inherit2D: { position: false, scale: false } };
  const turned = { Transform2D: { x: 4, rotation: 0.7, scaleX: 2 } };
  const documents = base({ [ROOM]: { entities: { level, fixed, turned } } });
  const session = new EditSession({ registry, documents });
  const before = spawned(session);
  for (const entity of ["level", "fixed"]) {
    session.run("entity.reparent", { file: ROOM, entity, parent: "turned", keepGlobal: true }, ME);
    expect(spawned(session)[entity]).toEqual(before[entity]!);
  }
  const { rotation } = json(session).entities.level.Transform2D;
  expect(rotation).toBeCloseTo(0.3, 9);
});

test("making an instance local keeps every value and reference, and can be undone", () => {
  const session = new EditSession({ registry, documents: base() });
  const before = spawned(session);
  const original = texts(session);
  session.run("prefab.makeLocal", { file: ROOM, entity: "door" }, ME);
  expect(json(session).entities).toMatchObject({
    door: { Transform2D: { x: 12 }, Health: {} },
    "door-knob": { parent: "door", Transform2D: { x: 4 }, Health: { max: 3 } },
    lamp: { Follow: { target: "door-knob" } },
  });
  const after = spawned(session);
  expect(after["door-knob"]).toEqual(before["door/knob"]!);
  expect(after.lamp).toEqual({ ...before.lamp!, target: "door-knob" });
  session.undo(ME);
  expect(texts(session)).toEqual(original);
});

test("saving a branch as a prefab leaves an instance that spawns the same", () => {
  const session = new EditSession({ registry, documents: base() });
  // The lamp follows the door, which would not be in the prefab.
  const extract = () =>
    session.run("prefab.extract", { file: ROOM, entity: "lamp", prefab: "prefabs/lamp" }, ME);
  expect(codeOf(extract)).toBe("NOT_ALLOWED");
  session.run("component.remove", { file: ROOM, entity: "lamp", component: "Follow" }, ME);
  const before = spawned(session);
  extract();
  expect(session.history).toHaveLength(2);
  expect(json(session, "prefabs/lamp.prefab")).toBeDefined();
  expect(json(session).entities.lamp).toEqual({ prefab: "prefabs/lamp" });
  expect(json(session).entities.key.Follow).toEqual({ target: "lamp/bulb" });
  const after = spawned(session);
  expect(after["lamp/bulb"]).toEqual({ ...before.bulb!, target: "lamp/lamp" });
  expect(after["key"]).toEqual({ ...before.key!, target: "lamp/bulb" });

  expect(
    codeOf(() =>
      session.run("prefab.extract", { file: ROOM, entity: "key", prefab: "prefabs/door" }, ME),
    ),
  ).toBe("ID_TAKEN");
});

const HOUSE = "prefabs/house.prefab";
const MANOR = "prefabs/manor.prefab";
const STREET = "prefabs/street.prefab";
const TOWN = "town.scene";

/** A prefab, a variant of it, a prefab with an instance of the variant, and a scene with an instance of that. */
const houses = {
  [HOUSE]: {
    root: "floor",
    entities: {
      floor: { Transform2D: {} },
      door: { prefab: "prefabs/door", parent: "floor" },
      lamp: { parent: "floor", Transform2D: { x: 3 }, Health: {} },
      bulb: { parent: "lamp", Transform2D: { y: 1 }, Health: {} },
      spare: { parent: "lamp", Transform2D: {} },
    },
  },
  [MANOR]: {
    base: "prefabs/house",
    overrides: { "door/knob": { Health: { max: 20 } }, bulb: { Health: { max: 21 } } },
    removed: { spare: true, "door/body": { Health: true } },
  },
  [STREET]: {
    root: "road",
    entities: {
      road: { Transform2D: {} },
      h: {
        prefab: "prefabs/manor",
        parent: "road",
        overrides: { lamp: { Transform2D: { x: 30 } } },
        added: {
          "door/knob": { Follow: { target: "h/bulb" } },
          lamp: { Follow: { target: "h/door/body" } },
          sign: { parent: "door/knob", Transform2D: { x: 5 } },
          moth: { parent: "bulb", Transform2D: {}, Follow: { target: "h/lamp" } },
        },
      },
    },
  },
  [TOWN]: {
    entities: {
      s: { prefab: "prefabs/street", overrides: { "h/door/knob": { Transform2D: { x: 7 } } } },
      cat: { parent: "s/h/bulb", Follow: { target: "s/h/door/knob" }, Transform2D: {} },
    },
  },
};

test.each([
  ["prefab.makeLocal", { entity: "door" }, { "door/body": "door", "door/knob": "door-knob" }],
  [
    "prefab.extract",
    { entity: "lamp", prefab: "prefabs/lamp" },
    { lamp: "lamp/lamp", bulb: "lamp/bulb" },
  ],
])("%s inside a prefab keeps what variants and instances elsewhere change", (name, input, ids) => {
  const session = new EditSession({ registry, documents: base(houses) });
  const original = texts(session);
  const before = new Map([MANOR, STREET, TOWN].map((file) => [file, spawned(session, file)]));
  session.run(name, { file: HOUSE, ...input }, ME);
  expect(session.history).toHaveLength(1);

  const moved = (id: string) => {
    const [, prefix = "", local = ""] = /^((?:s\/)?(?:h\/)?)(.*)$/.exec(id) ?? [];
    return prefix + ((ids as Record<string, string>)[local] ?? local);
  };
  for (const [file, entities] of before) {
    const expected = Object.entries(entities).map(([id, { target, ...rest }]) => [
      moved(id),
      { ...rest, ...(target && { target: moved(target) }) },
    ]);
    expect(spawned(session, file)).toEqual(Object.fromEntries(expected));
    expect(session.resolve(file).diagnostics).toEqual([]);
  }
  // The scene still has its own change, not only the values it had.
  expect(Object.keys(json(session, TOWN).entities.s.overrides)).toEqual([
    `h/${moved("door/knob")}`,
  ]);
  session.undo(ME);
  expect(texts(session)).toEqual(original);
});

test.each([
  ["already used by an entity added there", { added: { "door-knob": { parent: "floor" } } }],
  [
    "of an old change that would apply again",
    { overrides: { "door-knob": { Health: { max: 9 } } } },
  ],
  [
    "of an old change that has the same value as the prefab",
    { overrides: { "door-knob": { Transform2D: { x: 4 } } } },
  ],
  [
    "that two changes would share",
    { overrides: { "door-knob": { Health: { max: 8 } }, "door/knob": { Health: { max: 9 } } } },
  ],
])("making an instance local is refused for an id %s", (_, layer) => {
  const hall = { entities: { h: { prefab: "prefabs/house", ...layer } } };
  const session = new EditSession({ registry, documents: base({ ...houses, [HALL]: hall }) });
  const before = texts(session);
  const run = () => session.run("prefab.makeLocal", { file: HOUSE, entity: "door" }, ME);
  expect(codeOf(run)).toBe("NOT_ALLOWED");
  expect(run).toThrow(/hall\.scene.*door-knob/);
  expect(texts(session)).toEqual(before);
  expect(session.history).toEqual([]);
});

test("extracting is refused if an entity added elsewhere would take the place of a moved one", () => {
  // Until now the prefab's own "bulb" won over this one.
  const hall = {
    entities: { h: { prefab: "prefabs/house", added: { bulb: { parent: "floor" } } } },
  };
  const session = new EditSession({ registry, documents: base({ ...houses, [HALL]: hall }) });
  const input = { file: HOUSE, entity: "lamp", prefab: "prefabs/lamp" };
  expect(() => session.run("prefab.extract", input, ME)).toThrow(/hall\.scene.*"h\/bulb"/);
});

test("nothing can be moved away from what it follows by Inherit2D", () => {
  const entities = {
    hero: { Transform2D: { x: 50 } },
    leg: { parent: "hero", Transform2D: {} },
    foot: { parent: "leg", Transform2D: {}, Inherit2D: { rotation: false, within: "hero" } },
    other: { Transform2D: { x: 3 } },
  };
  const session = new EditSession({ registry, documents: base({ [ROOM]: { entities } }) });
  const before = texts(session);
  for (const keepGlobal of [false, true]) {
    for (const entity of ["foot", "leg"]) {
      const input = { file: ROOM, entity, parent: "other", keepGlobal };
      expect(codeOf(() => session.run("entity.reparent", input, ME))).toBe("NOT_ALLOWED");
    }
  }
  expect(texts(session)).toEqual(before);
  session.run("entity.reparent", { file: ROOM, entity: "foot", parent: "hero" }, ME);
});
