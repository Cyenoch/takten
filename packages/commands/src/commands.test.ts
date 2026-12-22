import { expect, test } from "bun:test";
import { Schema, SchemaTransformation } from "effect";

import {
  createWorld,
  bool,
  defineComponent,
  defineRelation,
  defineTag,
  eid,
  f32,
  fixedArray,
  i32,
} from "@takten/ecs";
import {
  ComponentRegistry,
  compileScene,
  defineAuthoring,
  definePreset,
  buildScene,
  migrateListCounts,
  parseDocument,
  serializeDocument,
  spawnScene,
  type DocumentSet,
  type SourceDocument,
} from "@takten/scene";
import { ChildOf, GlobalTransform2D, PrevGlobalTransform2D, Transform2D } from "@takten/transform";

import {
  CommandError,
  EditSession,
  defineCommand,
  replayLog,
  type CommandErrorCode,
  type LogEntry,
} from "./index";

const Health = defineComponent("Health", { max: i32(10) });
const Follow = defineComponent("Follow", { target: eid() });
const Path = defineComponent("Path", { xs: fixedArray(f32(0), 4) });
const Solid = defineTag("Solid");
const HeldBy = defineRelation("HeldBy");
const registry = new ComponentRegistry()
  .relation(HeldBy)
  .register(Transform2D)
  .register(Health, { fields: { max: { min: 1 } } })
  .register(Follow)
  .register(Path)
  .register(Solid)
  .use(
    defineAuthoring({
      components: [],
      presets: [
        definePreset({
          id: "test/guard",
          category: "test",
          components: [
            [Transform2D, { x: 5 }],
            [Health, { max: 30 }],
          ],
          children: {
            shield: [
              [Transform2D, { x: 8 }],
              [Solid, {}],
            ],
          },
        }),
      ],
    }),
  );

const ROOM = "scenes/room.scene";
const DOOR = "prefabs/door.prefab";
const FORT = "prefabs/fort.prefab";

const base = (): DocumentSet => {
  const files: Record<string, unknown> = {
    [DOOR]: {
      root: "body",
      entities: {
        body: { Transform2D: { x: 12, y: 3 }, Solid: {} },
        knob: { parent: "body", Transform2D: { x: 4 } },
      },
    },
    [FORT]: {
      root: "wall",
      entities: { wall: { Transform2D: {} }, gate: { parent: "wall", prefab: "prefabs/door" } },
    },
    [ROOM]: {
      entities: {
        "door-1": { prefab: "prefabs/door" },
        "door-2": { prefab: "prefabs/door", overrides: { body: { Transform2D: { y: 40 } } } },
        fort: { prefab: "prefabs/fort", overrides: { "gate/knob": { Transform2D: { x: 9 } } } },
        key: { Transform2D: { x: 1 }, Follow: { target: "door-1/knob" } },
      },
    },
  };
  return new Map(
    Object.entries(files).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );
};

const USER = "user:a";
const AGENT = "agent:a";

const newSession = () => new EditSession({ registry, documents: base() });

const textsOf = (session: EditSession) =>
  Object.fromEntries(
    [...session.documents].map(([file, doc]) => [file, serializeDocument(doc, file, registry)]),
  );

const json = (session: EditSession, file = ROOM) => JSON.parse(textsOf(session)[file] ?? "null");

test("a placement plan carries one scene for consecutive replacements and undoes them together", () => {
  const session = newSession();
  const targets = ["first", "second"].map((entity) => ({ file: ROOM, entity }));
  for (const input of targets) session.run("entity.create", input, USER);
  const before = textsOf(session);
  const plan = session.planScript(
    targets.map((target) => ({
      name: "entity.create",
      input: { ...target, components: { Health: { max: 35 } } },
    })),
    USER,
    targets,
  );
  expect(plan.commands).toHaveLength(1);
  session.runBatch(plan.commands, USER);
  for (const { entity } of targets) expect(json(session).entities[entity].Health.max).toBe(35);
  session.undo(USER);
  expect(textsOf(session)).toEqual(before);
});

const errorOf = (fn: () => unknown): CommandError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error("expected a CommandError");
};
const codeOf = (fn: () => unknown): CommandErrorCode => errorOf(fn).code;

const move = (entity: string, fields: Record<string, number>) =>
  ["component.set", { file: ROOM, entity, component: "Transform2D", fields }] as const;

test("state assignments fail at their field in every command, even defaults after a valid change", () => {
  const Lamp = defineComponent("Lamp", { lit: bool(false) });
  const registry = new ComponentRegistry()
    .register(Transform2D)
    .register(Lamp, { fields: { lit: { state: true, debug: true } } });
  const file = ROOM;
  const document = { entities: { lamp: { Lamp: {}, Transform2D: {} }, spare: {} } };
  const documents = new Map<string, SourceDocument>([
    [file, document],
    ["child.prefab", { root: "light", entities: { light: { Lamp: {} } } }],
    [
      "lamp.prefab",
      { root: "body", entities: { body: {}, child: { parent: "body", prefab: "child" } } },
    ],
  ]);
  const session = new EditSession({ registry, documents });
  const source = { Lamp: { lit: false } };
  const before = session.documents;
  const cases = [
    { name: "entity.create", input: { file, entity: "new", components: source } },
    {
      name: "component.add",
      input: { file, entity: "spare", component: "Lamp", fields: source.Lamp },
    },
    {
      name: "component.set",
      input: { file, entity: "lamp", component: "Lamp", fields: source.Lamp },
    },
    {
      name: "entity.paste",
      input: { file, clipboard: { file, entities: [{ id: "copy", source }] } },
    },
    { name: "document.write", input: { file, document: { entities: { replacement: source } } } },
    {
      name: "prefab.instantiate",
      input: { file, entity: "nested", prefab: "lamp", overrides: { "child/light": source } },
    },
  ];
  for (const command of cases) {
    const batch = [
      {
        name: "component.set",
        input: { file, entity: "lamp", component: "Transform2D", fields: { x: 7 } },
      },
      command,
    ];
    const preview = errorOf(() => session.dryRunBatch(batch, USER));
    const error = errorOf(() => session.runBatch(batch, USER));
    expect(error.issues, command.name).toEqual(preview.issues);
    expect(error.issues?.[0], command.name).toMatchObject({
      file,
      path: expect.stringMatching(/\/entities\/.+\/Lamp\/lit$/),
      message: expect.stringContaining("system-owned state"),
    });
    expect(session.documents).toBe(before);
    expect(session.history).toHaveLength(0);
    expect(session.canUndo(USER)).toBe(false);
  }
});

test("list edits derive counts after sparse overrides, migrate trailing default slots and reject independent counts", () => {
  const Line = defineComponent("Line", { count: i32(0), points: fixedArray(f32(0), 8) });
  const registry = new ComponentRegistry().register(Line, {
    version: 2,
    migrations: { 1: migrateListCounts },
    fields: { count: { countOf: { field: "points", size: 2 } } },
  });
  const prefab = { root: "r", entities: { r: { Line: { count: 2, points: { p0x: 2 } } } } };
  const scene = {
    entities: { line: { prefab: "p", overrides: { r: { Line: { points: { p0y: 4 } } } } } },
  };
  const documents = new Map([
    ["p.prefab", parseDocument(JSON.stringify(prefab), "p.prefab", registry)],
    [ROOM, parseDocument(JSON.stringify(scene), ROOM, registry)],
  ]);
  const session = new EditSession({ registry, documents });
  const compiled = () =>
    buildScene(ROOM, { registry, documents: session.documents }).entities[0]?.components["Line"];
  expect(compiled()).toMatchObject({ count: 2, points: [2, 4, 0, 0] });
  const set = (fields: object) =>
    session.run("component.set", { file: ROOM, entity: "line/r", component: "Line", fields }, USER);
  set({ points: { p0x: 1, p2y: 6 } });
  expect(compiled()).toMatchObject({ count: 3, points: [1, 0, 0, 0, 0, 6] });
  const saved = serializeDocument(session.documents.get(ROOM)!, ROOM, registry);
  expect(parseDocument(saved, ROOM, registry)).toEqual(session.documents.get(ROOM)!);
  expect(errorOf(() => set({ count: 0 })).issues?.[0]?.path).toEndWith("/Line/count");
  expect(errorOf(() => set({ points: { p0x: 4 }, count: 4 })).issues?.[0]?.path).toEndWith(
    "/Line/count",
  );
  session.undo(USER);
  expect(compiled()).toMatchObject({ count: 2, points: [2, 4, 0, 0] });
});

test("dragging a door: one undo step, only its override changes, undo restores the file, an agent reproduces it", () => {
  const session = newSession();
  const original = textsOf(session);

  const drag = session.begin(USER, "Move door-1");
  // The prefab's x is 12 and the component's default is 0, so the final 0 must be stored.
  for (let x = 60; x >= 0; x--) drag.run(...move("door-1", { x }));
  drag.commit();

  expect(session.history).toHaveLength(1);
  expect(session.history[0]?.ops).toEqual([
    {
      file: ROOM,
      path: ["entities", "door-1", "overrides", "body", "Transform2D", "x"],
      after: 0,
    },
  ]);
  const edited = textsOf(session);
  expect(edited[DOOR]).toBe(original[DOOR] as string);
  const added = `    "door-1": {
      "overrides": {
        "body": {
          "Transform2D": {
            "x": 0
          }
        }
      },
      "prefab"`;
  expect(edited[ROOM]).toBe(
    (original[ROOM] ?? "").replace(`    "door-1": {\n      "prefab"`, added),
  );

  const world = createWorld({
    maxEntities: 32,
    components: [Transform2D, GlobalTransform2D, PrevGlobalTransform2D, Health, Follow, Solid],
    relations: [ChildOf],
  });
  const options = { documents: session.documents, registry, resolveAsset: () => 0 };
  const { entities } = spawnScene(world, compileScene(ROOM, options));
  const knob = entities.get("door-1/knob") ?? (0 as never);
  expect(world.get(knob, GlobalTransform2D)).toMatchObject({ tx: 4, ty: 3 });

  const log = JSON.parse(JSON.stringify(session.log)) as LogEntry[];
  session.undo(USER);
  expect(textsOf(session)).toEqual(original);

  const agent = newSession();
  replayLog(agent, log, AGENT);
  expect(textsOf(agent)).toEqual(edited);
  expect(agent.history.map((h) => h.source)).toEqual([AGENT]);
});

test("a cancelled drag leaves the documents, the undo stack, the redo stack and the log alone", () => {
  const session = newSession();
  session.run(...move("key", { x: 5 }), USER);
  session.undo(USER);
  const original = textsOf(session);
  const logLength = session.log.length;

  const drag = session.begin(USER);
  drag.run(...move("door-1", { x: 1 }));
  const mark = drag.mark();
  drag.run(...move("door-1", { y: 2 }));
  drag.bailTo(mark);
  expect(json(session).entities["door-1"].overrides.body.Transform2D).toEqual({ x: 1 });
  // Nobody else can write in between; otherwise cancelling could discard their change.
  expect(codeOf(() => session.run(...move("key", { x: 2 }), AGENT))).toBe("TRANSACTION_OPEN");
  drag.bail();

  expect(textsOf(session)).toEqual(original);
  expect(session.canUndo(USER)).toBe(false);
  expect(session.canRedo(USER)).toBe(true);
  expect(session.log).toHaveLength(logLength);
});

test("a drag cannot go back to a mark of another transaction or one it already went back past", () => {
  const session = newSession();
  const first = session.begin(USER);
  const foreign = first.mark();
  first.run(...move("key", { x: 5 }));
  first.commit();

  const second = session.begin(USER);
  const start = second.mark();
  second.run(...move("key", { x: 6 }));
  const passed = second.mark();
  second.bailTo(start);
  second.run(...move("key", { x: 7 }));
  for (const mark of [foreign, passed]) {
    expect(codeOf(() => second.bailTo(mark))).toBe("INVALID_MARK");
    expect(json(session).entities.key.Transform2D).toEqual({ x: 7 });
  }
});

test("an override of a field the component no longer has is kept, reported and can be reverted", () => {
  const room = {
    entities: {
      d: { prefab: "prefabs/door", overrides: { body: { Transform2D: { z: 4, x: 1 } } } },
    },
  };
  const documents = new Map(base());
  documents.set(ROOM, parseDocument(JSON.stringify(room), ROOM, registry));
  const session = new EditSession({ registry, documents });
  expect(json(session)).toEqual(room);
  const { diagnostics, entities } = session.resolve(ROOM);
  expect(diagnostics).toMatchObject([
    { code: "orphan-override", path: "/entities/d/overrides/body/Transform2D/z" },
  ]);
  expect(entities.get("d/body")?.components["Transform2D"]).toEqual({ x: 1, y: 3 });
  const z = { file: ROOM, entity: "d/body", component: "Transform2D", field: "z" };
  session.run("override.revert", z, USER);
  expect(session.resolve(ROOM).diagnostics).toEqual([]);
});

test("each source undoes its own steps, and two fields of one instance do not conflict", () => {
  const session = newSession();
  session.run(...move("door-1", { x: 100 }), USER);
  session.run(...move("door-1", { y: 200 }), AGENT);
  session.undo(USER);
  expect(json(session).entities["door-1"].overrides).toEqual({ body: { Transform2D: { y: 200 } } });
  session.redo(USER);
  session.undo(AGENT);
  expect(json(session).entities["door-1"].overrides).toEqual({ body: { Transform2D: { x: 100 } } });
});

test("undo refuses to overwrite what another source changed later", () => {
  const session = newSession();
  session.run(...move("key", { x: 5 }), USER);
  session.run(...move("key", { x: 6 }), AGENT);
  const before = textsOf(session);
  const error = errorOf(() => session.undo(USER));
  expect(error.code).toBe("CONFLICT");
  expect(error.issues[0]).toMatchObject({ file: ROOM, path: "/entities/key/Transform2D/x" });
  expect(textsOf(session)).toEqual(before);

  // The agent putting the same value back is still the agent's decision.
  session.run(...move("key", { x: 5 }), AGENT);
  expect(codeOf(() => session.undo(USER))).toBe("CONFLICT");

  session.undo(AGENT);
  session.undo(AGENT);
  session.undo(USER);
  expect(json(session)).toEqual(json(newSession()));
});

test("undo refuses to remove an entity that another source has built on", () => {
  const session = newSession();
  session.run("entity.create", { file: ROOM, entity: "shelf" }, USER);
  session.run("entity.reparent", { file: ROOM, entity: "key", parent: "shelf" }, AGENT);
  const error = errorOf(() => session.undo(USER));
  expect(error.code).toBe("CONFLICT");
  expect(error.issues[0]?.message).toContain(`parent "shelf" of "key"`);
  session.undo(AGENT);
  session.undo(USER);
  expect(json(session)).toEqual(json(newSession()));
});

test("setting the prefab's value again drops the override; reverting an orphaned override works", () => {
  const session = newSession();
  session.run(...move("door-2", { y: 3 }), USER);
  expect(json(session).entities["door-2"]).toEqual({ prefab: "prefabs/door" });

  session.run("entity.delete", { file: DOOR, entity: "knob" }, "file:external");
  const orphans = () => session.resolve(ROOM).diagnostics.map((d) => `${d.code} ${d.path}`);
  expect(orphans()).toContain("orphan-override /entities/fort/overrides/gate~1knob/Transform2D/x");
  session.run("override.revert", { file: ROOM, entity: "fort/gate/knob" }, USER);
  expect(orphans().filter((d) => d.startsWith("orphan"))).toEqual([]);
});

test("what was changed in an instance is not redone once it is none any more", () => {
  const session = newSession();
  const components = { Transform2D: {} };
  session.run("entity.create", { file: ROOM, entity: "lamp", components }, "agent:b");
  const original = textsOf(session);
  const extract = { file: ROOM, entity: "lamp", prefab: "prefabs/lamp" };
  session.run("prefab.extract", extract, "agent:b");
  session.run(...move("lamp", { x: 7 }), USER);
  session.undo(USER);
  session.undo("agent:b");
  expect(errorOf(() => session.redo(USER)).code).toBe("CONFLICT");
  expect(textsOf(session)).toEqual(original);
  session.redo("agent:b");
  session.redo(USER);
  expect(session.resolve(ROOM).entities.get("lamp/lamp")?.components["Transform2D"]).toEqual({
    x: 7,
  });
});

test("applying an override moves it to the prefab in one step", () => {
  const session = newSession();
  const original = textsOf(session);
  session.run("override.apply", { file: ROOM, entity: "door-2", component: "Transform2D" }, USER);
  expect(json(session).entities["door-2"]).toEqual({ prefab: "prefabs/door" });
  expect(json(session, DOOR).entities.body.Transform2D).toEqual({ x: 12, y: 40 });
  expect(session.resolve(ROOM).entities.get("door-1/body")?.components["Transform2D"]).toEqual({
    x: 12,
    y: 40,
  });
  session.undo(USER);
  expect(textsOf(session)).toEqual(original);
});

test("renaming an entity of a prefab keeps every override and reference that names it", () => {
  const session = newSession();
  const before = session.resolve(ROOM);
  session.run("entity.rename", { file: DOOR, entity: "knob", to: "handle" }, USER);
  const after = session.resolve(ROOM);
  expect(after.diagnostics).toEqual([]);
  expect(after.entities.get("fort/gate/handle")?.components).toEqual(
    before.entities.get("fort/gate/knob")?.components ?? {},
  );
  expect(json(session).entities.key.Follow).toEqual({ target: "door-1/handle" });
  session.undo(USER);
  expect(textsOf(session)).toEqual(textsOf(newSession()));
});

test("a relation keeps its target when that is renamed, and can be applied to a prefab", () => {
  const session = newSession();
  const at = { file: ROOM, entity: "door-1/knob", component: "HeldBy" };
  const target = () => session.resolve(ROOM).entities.get("door-1/knob")?.components["HeldBy"];
  expect(
    errorOf(() => session.run("component.add", { ...at, fields: { target: "gone" } }, USER)).code,
  ).toBe("INVALID_INPUT");
  session.run("component.add", { ...at, fields: { target: "key" } }, USER);
  const held = textsOf(session);
  session.run("entity.rename", { file: ROOM, entity: "key", to: "nail" }, USER);
  expect(target()).toEqual({ target: "nail" });
  session.undo(USER);
  expect(textsOf(session)).toEqual(held);

  session.run(
    "component.add",
    { ...at, file: DOOR, entity: "knob", fields: { target: "body" } },
    USER,
  );
  session.run("component.set", { ...at, entity: "door-2/knob", fields: { target: "key" } }, USER);
  session.run("entity.rename", { file: ROOM, entity: "key", to: "nail" }, USER);
  expect(json(session).entities["door-2"].overrides.knob).toEqual({ HeldBy: { target: "nail" } });
  // The prefab cannot point out of itself.
  const apply = { file: ROOM, entity: "door-2/knob", component: "HeldBy" };
  expect(errorOf(() => session.run("override.apply", apply, USER)).code).toBe("NOT_ALLOWED");
});

test("a rename that would merge with an id another document uses is refused", () => {
  const session = newSession();
  const at = { file: ROOM, parent: "door-1/body" };
  session.run("entity.create", { ...at, entity: "door-1/handle" }, USER);
  const before = textsOf(session);
  const error = errorOf(() =>
    session.run("entity.rename", { file: DOOR, entity: "knob", to: "handle" }, USER),
  );
  expect(error.code).toBe("ID_TAKEN");
  expect(error.message).toContain(ROOM);
  expect(textsOf(session)).toEqual(before);
});

test("a list override stores only the changed items, also when it is the first override", () => {
  const session = newSession();
  const set = (xs: object) =>
    session.run(
      "component.set",
      {
        file: ROOM,
        entity: "door-1",
        component: "Path",
        fields: { xs },
      },
      USER,
    );
  session.run(
    "component.add",
    {
      file: DOOR,
      entity: "body",
      component: "Path",
      fields: { xs: { a: 1, b: 2 } },
    },
    USER,
  );
  set({ a: 1, c: 3 });
  expect(json(session).entities["door-1"].overrides.body.Path).toEqual({ xs: { b: null, c: 3 } });
  session.undo(USER);
  set({ a: 1 });
  expect(json(session).entities["door-1"].overrides.body.Path).toEqual({ xs: { b: null } });
  set({ a: 1, b: 2 });
  expect(json(session).entities["door-1"]).toEqual({ prefab: "prefabs/door" });
});

test("entities and components can be added to and removed from an instance without touching the prefab", () => {
  const session = newSession();
  const prefab = textsOf(session)[DOOR];
  const at = { file: ROOM, entity: "door-1/body" };
  session.run(
    "entity.create",
    {
      file: ROOM,
      entity: "door-1/sign",
      parent: "door-1/knob",
      components: { Health: { max: 3 } },
    },
    USER,
  );
  session.run("component.remove", { ...at, component: "Solid" }, USER);
  session.run("component.add", { ...at, component: "Health" }, USER);
  expect(json(session).entities["door-1"]).toEqual({
    prefab: "prefabs/door",
    added: { body: { Health: {} }, sign: { parent: "knob", Health: { max: 3 } } },
    removed: { body: { Solid: true } },
  });
  // Deleting the inherited parent takes the added child along.
  const drop = { file: ROOM, entity: "door-1/knob" };
  expect(() => session.dryRun("entity.delete", drop, USER)).toThrow(/key\/Follow\/target/);
  expect(() => session.run("entity.delete", drop, USER)).toThrow(/key\/Follow\/target/);
  session.run(
    "component.set",
    { file: ROOM, entity: "key", component: "Follow", fields: { target: null } },
    USER,
  );
  session.run("entity.delete", drop, USER);
  expect(
    [...session.resolve(ROOM).entities.keys()].filter((id) => id.startsWith("door-1")),
  ).toEqual(["door-1/body"]);
  expect(json(session).entities["door-1"].added).toEqual({ body: { Health: {} } });
  expect(textsOf(session)[DOOR]).toBe(prefab as string);
  while (session.canUndo(USER)) session.undo(USER);
  expect(textsOf(session)).toEqual(textsOf(newSession()));
});

test("a rejected command changes nothing and says where the problem is", () => {
  const session = newSession();
  const original = textsOf(session);
  const set = (component: string, fields: object, entity = "key") =>
    errorOf(() => session.run("component.set", { file: ROOM, entity, component, fields }, USER));

  expect(set("Transform2D", { x: "5" })).toMatchObject({
    code: "INVALID_INPUT",
    issues: [{ file: ROOM, path: "/entities/key/Transform2D/x" }],
  });
  expect(set("Follow", { target: "dor-1" }).code).toBe("INVALID_INPUT");
  expect(set("Health", { max: 5 }).code).toBe("COMPONENT_NOT_FOUND");
  expect(set("Transform2D", { x: 5 }, "constructor").code).toBe("ENTITY_NOT_FOUND");
  expect(codeOf(() => session.run("component.set", { file: ROOM }, USER))).toBe("INVALID_INPUT");
  expect(
    codeOf(() =>
      session.run("entity.reparent", { file: ROOM, entity: "key", parent: "key" }, USER),
    ),
  ).toBe("INVALID_DOCUMENT");
  const cycle = errorOf(() =>
    session.run(
      "prefab.instantiate",
      {
        file: DOOR,
        entity: "inner",
        prefab: "prefabs/fort",
        parent: "body",
      },
      USER,
    ),
  );
  expect(cycle.code).toBe("INVALID_DOCUMENT");
  expect(cycle.message).toContain(`${DOOR} -> ${FORT} -> ${DOOR}`);

  expect(textsOf(session)).toEqual(original);
  expect(session.history).toHaveLength(0);
});

test("an entity created from a preset is ordinary components, children included, and one undo step", () => {
  const session = newSession();
  const original = textsOf(session);
  const create = (entity: string, more: object = {}) =>
    session.run("entity.create", { file: ROOM, entity, preset: "test/guard", ...more }, USER);

  create("guard", { components: { Transform2D: { y: 9 }, Health: { max: 40 }, Solid: {} } });
  expect(session.history).toHaveLength(1);
  expect(json(session).entities).toMatchObject({
    guard: { Transform2D: { x: 5, y: 9 }, Health: { max: 40 }, Solid: {} },
    "guard-shield": { parent: "guard", Transform2D: { x: 8 }, Solid: {} },
  });
  session.undo(USER);
  expect(textsOf(session)).toEqual(original);

  create("door-1/guard", { parent: "door-1" });
  expect(json(session).entities["door-1"].added).toEqual({
    guard: { parent: "body", Transform2D: { x: 5 }, Health: { max: 30 } },
    "guard-shield": { parent: "guard", Transform2D: { x: 8 }, Solid: {} },
  });

  session.run("entity.create", { file: ROOM, entity: "boss-shield" }, USER);
  const before = textsOf(session);
  expect(codeOf(() => create("boss"))).toBe("ID_TAKEN");
  expect(codeOf(() => create("x", { preset: "test/nope" }))).toBe("UNKNOWN_PRESET");
  expect(textsOf(session)).toEqual(before);
});

test("two tabs undo only their own edits, and closing one leaves the other's undo", () => {
  const session = newSession();
  const [a, b] = ["user:a", "user:b"] as const;
  session.run(...move("door-1", { x: 100 }), a);
  session.run(...move("door-1", { y: 200 }), b);
  session.undo(a);
  expect(json(session).entities["door-1"].overrides.body.Transform2D).toEqual({ y: 200 });
  session.redo(a);

  const drag = session.begin(a);
  expect(codeOf(() => session.dropSource(a))).toBe("TRANSACTION_OPEN");
  session.dropSource("user:c");
  drag.bail();
  session.dropSource(a);
  expect(session.canUndo(a)).toBe(false);
  expect(session.undo(a)).toBeNull();
  session.undo(b);
  expect(json(session).entities["door-1"].overrides.body.Transform2D).toEqual({ x: 100 });
  const again = newSession();
  replayLog(again, session.log);
  expect(textsOf(again)).toEqual(textsOf(session));
  expect([again.canUndo(a), again.canRedo(b)]).toEqual([false, true]);
});

test("a command whose schema transforms its input logs the original JSON input, so apply, undo, redo and replay match", () => {
  interface Parsed {
    readonly map: Map<string, number>;
    readonly step: () => number;
  }
  const parsedSchema = Schema.declare((u): u is Parsed => typeof u === "object" && u !== null);
  const transformCommand = defineCommand(
    "test.transform",
    "Increments x and parses y from a key=value string.",
    Schema.Struct({ x: Schema.Finite, pairs: Schema.String }).pipe(
      Schema.decodeTo(
        parsedSchema,
        SchemaTransformation.transform({
          decode: (raw): Parsed => {
            const x = raw.x + 1;
            const entries = raw.pairs.split(",").map((part): [string, number] => {
              const [k = "", v = "0"] = part.split("=");
              return [k, Number(v)];
            });
            return { map: new Map(entries), step: () => x };
          },
          encode: () => ({ x: 0, pairs: "" }),
        }),
      ),
    ),
    (draft, { map, step }) => {
      draft.set(ROOM, ["entities", "key", "Transform2D"], {
        x: step(),
        y: map.get("y") ?? 0,
      });
    },
  );

  const make = () => new EditSession({ registry, documents: base(), commands: [transformCommand] });
  const session = make();
  const original = textsOf(session);
  const callerInput = { x: 1, pairs: "y=7" };
  session.run("test.transform", callerInput, USER);
  callerInput.x = 99;

  expect(json(session).entities.key.Transform2D).toEqual({ x: 2, y: 7 });
  const applied = textsOf(session);
  expect(session.history[0]?.commands).toEqual([
    { name: "test.transform", input: { x: 1, pairs: "y=7" } },
  ]);

  session.undo(USER);
  expect(textsOf(session)).toEqual(original);
  session.redo(USER);
  expect(textsOf(session)).toEqual(applied);

  const replayed = make();
  const wireLog = JSON.parse(JSON.stringify(session.log)) as LogEntry[];
  replayLog(replayed, wireLog);
  expect(textsOf(replayed)).toEqual(applied);
});

test("a schema that mutates a null-prototype input while parsing changes neither the caller's value nor the log", () => {
  const bump = defineCommand(
    "test.bump",
    "Increments nested.x in place while parsing.",
    Schema.Unknown.pipe(
      Schema.decodeTo(
        Schema.Finite,
        SchemaTransformation.transform({
          decode: (raw) => {
            const nested = (raw as { nested: { x: number } }).nested;
            nested.x += 1;
            return nested.x;
          },
          encode: (x) => ({ nested: { x } }),
        }),
      ),
    ),
    (draft, value) => {
      draft.set(ROOM, ["entities", "key", "Transform2D"], { x: value });
    },
  );
  const make = () => new EditSession({ registry, documents: base(), commands: [bump] });
  const session = make();
  const nested: { x: number } = Object.create(null);
  nested.x = 1;
  const callerInput: { nested: { x: number } } = Object.create(null);
  callerInput.nested = nested;
  session.run("test.bump", callerInput, USER);

  expect(nested.x).toBe(1);
  expect(json(session).entities.key.Transform2D).toEqual({ x: 2 });
  const replayed = make();
  replayLog(replayed, JSON.parse(JSON.stringify(session.log)) as LogEntry[]);
  expect(textsOf(replayed)).toEqual(textsOf(session));
});
