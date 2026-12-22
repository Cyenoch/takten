import { defineComponent, eid, i32 } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { CommandError, EditSession, getData, locate, type CommandCall } from "@takten/commands";
import {
  buildScene,
  ComponentRegistry,
  documentKind,
  DocumentError,
  enterScene,
  parseDocument,
  prefabFile,
  provideScenes,
  sceneEntity,
  scenesPlugin,
  type JsonValue,
  type SourceDocument,
} from "@takten/scene";
import { addTransform, ChildOf, Transform2D, transformPlugin } from "@takten/transform";
import { expect, test } from "bun:test";

import type { EditorService } from "../editor";
import { Store } from "../store";
import type { PlayEdit, InitialEntityOp } from "./edits";
import { parseEntityRef, resolveEntityByRef } from "./entityRef";
import { prefabClashes } from "./keep";
import { liveDocument, sceneNames } from "./live";
import { WriteBack } from "./offer";
import { RunEdits } from "./edits";
import { spawnedName } from "./spawned";
import { Timeline } from "./timeline";

/*
 * Values that were set in a game, with random answers in the dialog, while somebody else edits the project. Then every field
 * of every entity in every file has to be what was ticked for it, or else what it was: its own value, or what its prefab
 * gives it now. One undo takes all of it back.
 *
 * RUNS=20000 bun test src/client/play/keeping.test.ts does more of them, SEED=n the one with this number, or those from it on.
 */

const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(defineComponent("Health", { hp: i32(10), max: i32(10) }))
  .register(defineComponent("Look", { target: eid(), weight: i32(1) }));

const FILES = {
  "prefabs/moth.prefab": {
    root: "body",
    entities: {
      body: { Transform2D: {}, Health: { hp: 2 }, Look: { target: "eye" } },
      eye: { parent: "body", Transform2D: { x: 1 }, Look: {} },
    },
  },
  // Files are in no order: this one needs the one before, and the nest needs both.
  "prefabs/dark.prefab": {
    base: "prefabs/moth",
    overrides: { body: { Health: { hp: 4 } } },
    added: { horn: { parent: "body", Transform2D: {}, Health: {} } },
  },
  "prefabs/a-nest.prefab": {
    root: "straw",
    entities: {
      straw: { Transform2D: {}, Look: { target: "left" } },
      left: { prefab: "prefabs/moth", parent: "straw" },
      right: { prefab: "prefabs/dark", parent: "straw" },
    },
  },
  "prefabs/a-big-nest.prefab": { base: "prefabs/a-nest" },
  "scenes/room.scene": {
    entities: {
      barrel: { Transform2D: { x: 5 }, Health: {}, Look: {} },
      "dark-1": { prefab: "prefabs/dark" },
      "moth-1": { prefab: "prefabs/moth" },
      "moth-2": { prefab: "prefabs/moth", overrides: { body: { Health: { hp: 4 } } } },
      "nest-1": { prefab: "prefabs/a-nest" },
      "nest-2": { prefab: "prefabs/a-big-nest" },
    },
  },
  "scenes/attic.scene": {
    entities: { "dark-1": { prefab: "prefabs/dark" }, "moth-1": { prefab: "prefabs/moth" } },
  },
};
const MOTH = "prefabs/moth.prefab";
const DARK = "prefabs/dark.prefab";
const SCENES = Object.keys(FILES).filter((file) => documentKind(file) === "scene");
const FIELDS = [
  ["Transform2D", "x"],
  ["Transform2D", "y"],
  ["Health", "hp"],
  ["Health", "max"],
  ["Look", "target"],
  ["Look", "weight"],
] as const;

function randomFrom(seed: number) {
  let state = seed;
  const below = (end: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % end;
  };
  const one = <T>(list: readonly T[]): T => list[below(list.length)] as T;
  return { below, one, chance: (percent: number) => below(100) < percent };
}

type Random = ReturnType<typeof randomFrom>;

const placeOf = (...keys: readonly string[]) => keys.join(" ");
const refers = (component: string, field: string, value: JsonValue): value is string =>
  typeof value === "string" && registry.get(component)?.fields.get(field)?.kind === "entity";

/** Every value there is, in every file. */
function valuesOf(session: EditSession): Map<string, JsonValue> {
  const values = new Map<string, JsonValue>();
  for (const file of session.documents.keys()) {
    for (const { id, components } of session.resolve(file).entities.values()) {
      for (const [component, field] of FIELDS) {
        if (!components[component]) continue;
        const value = components[component][field];
        const { default: initial } = registry.get(component)?.fields.get(field) ?? {};
        values.set(placeOf(file, id, component, field), value ?? (initial as JsonValue));
      }
    }
  }
  return values;
}

/** What every value should be after these were written. Values that a file does not have itself come from its prefab. */
function expected(session: EditSession, written: ReadonlyMap<string, JsonValue>) {
  const before = valuesOf(session);
  const valueAt = (file: string, id: string, component: string, field: string): JsonValue => {
    const place = placeOf(file, id, component, field);
    const document = session.documents.get(file) as SourceDocument;
    const at = locate(document, id);
    const inherited = session.resolve(file).entities.get(id)?.inherited?.[component];
    const isOwn =
      at?.kind !== "inherited" ||
      !inherited ||
      getData(document, [...at.layer, "overrides", at.key, component, field]) !== undefined;
    if (written.has(place)) return written.get(place) as JsonValue;
    if (isOwn) return before.get(place) as JsonValue;
    const value = valueAt(prefabFile(at.prefab), at.key, component, field);
    if (!refers(component, field, value)) return value;
    const target = id.slice(0, id.length - at.key.length) + value;
    // It can be without what its prefab has.
    return session.resolve(file).entities.has(target) ? target : null;
  };
  return new Map(
    [...before.keys()].map((place) => {
      return [place, valueAt(...(place.split(" ") as [string, string, string, string]))];
    }),
  );
}

const hasEntities = (session: EditSession) => (file: string) =>
  session.resolve(file).entities.size > 0;

const anyValue = (random: Random, session: EditSession, file: string, field: string): JsonValue =>
  field === "target"
    ? random.one([null, "#12", ...session.resolve(file).entities.keys()])
    : random.below(6);

/** Mostly of one field, so that they are about the same one of a prefab. */
function edits(random: Random, session: EditSession): PlayEdit[] {
  const most = random.one(FIELDS);
  return Array.from({ length: 1 + random.below(10) }, (_, step) => {
    const file = random.one(SCENES.filter(hasEntities(session)));
    const entity = random.one([...session.resolve(file).entities.keys()]);
    const [component, field] = random.chance(70) ? most : random.one(FIELDS);
    const value = anyValue(random, session, file, field);
    const rewound = random.chance(10);
    return { file, entity, component, field, value, gesture: `${step}`, step, rewound };
  });
}

/** Somebody sets something, or takes away what the dialog is about. */
function other(random: Random, session: EditSession): void {
  const file = random.one([...session.documents.keys()].filter(hasEntities(session)));
  const entity = random.one([...session.resolve(file).entities.keys()]);
  const [component, field] = random.one(FIELDS);
  const fields = { [field]: anyValue(random, session, file, field) };
  const [outermost] = entity.split("/");
  const [name, input] = random.one<readonly [string, object]>([
    ...Array.from({ length: 6 }, () => {
      return ["component.set", { file, entity, component, fields }] as const;
    }),
    ["component.remove", { file, entity, component }],
    ["entity.delete", { file, entity: outermost }],
    ["prefab.makeLocal", { file, entity: outermost }],
    // The variant is one no more.
    ["document.write", { file: DARK, document: session.documents.get(MOTH) }],
  ]);
  try {
    session.run(name, input, "agent:1");
  } catch (error) {
    // Not possible there.
    if (!(error instanceof CommandError || error instanceof DocumentError)) throw error;
  }
}

const seen = { written: 0, intoPrefab: 0, references: 0, clashes: 0, lost: 0 };

async function run(seed: number): Promise<void> {
  const random = randomFrom(seed);
  const session = new EditSession({
    registry,
    documents: new Map(
      Object.entries(FILES).map(([file, document]) => [
        file,
        parseDocument(JSON.stringify(document), file, registry),
      ]),
    ),
  });
  const sendAll = async (label: string, commands: readonly CommandCall[]) => {
    const step = session.begin("user:me", label);
    for (const { name, input } of commands) step.run(name, input);
    step.commit();
    return true;
  };
  const connection = { state: session };
  const sourceDocument = (file: string) => session.resolve(file);
  const editor = { registry, connection, sourceDocument, sendAll } as unknown as EditorService;
  for (let i = random.below(4); i > 0; i--) other(random, session);
  const list = new Store({ list: edits(random, session) });
  const writing = new WriteBack(editor, list);
  for (let i = random.below(3); i > 0; i--) other(random, session);
  writing.ask(
    null,
    () => {},
    () => {},
  );
  if (!writing.state.offer) return;

  const answer = () => {
    for (const { key, prefab, rows } of writing.groups(null)) {
      const { prefabs, ticks } = writing.state;
      if (prefab !== null && random.chance(60)) {
        writing.set({ prefabs: { ...prefabs, [key]: random.chance(80) ? prefab : "" } });
      }
      const changed = rows.filter(() => random.chance(30));
      const next = changed.map((row) => [row.key, random.chance(70)] as const);
      writing.set({ ticks: { ...ticks, ...Object.fromEntries(next) } });
    }
  };
  answer();
  for (let i = random.below(3); i > 0; i--) other(random, session);
  if (random.chance(50)) answer();

  // What the dialog shows now, and nothing else.
  const shown = writing.chosen(writing.groups(null));
  const written = new Map<string, JsonValue>();
  const clashing = new Set<string>();
  for (const { prefab, intoPrefab, rows } of shown) {
    for (const row of rows) {
      for (const { file, entity, component, field, value } of row.edits) {
        written.set(placeOf(file, entity, component, field), value);
        if (refers(component, field, value)) seen.references++;
        if (!intoPrefab) continue;
        seen.intoPrefab++;
        // `nest-1/left/body` is `left/body` in the prefab of `nest-1`.
        const instance = entity.slice(0, entity.indexOf("/") + 1);
        const isInside = refers(component, field, value) && value.startsWith(instance);
        const place = placeOf(
          prefabFile(prefab as string),
          entity.slice(instance.length),
          component,
          field,
        );
        const there = isInside ? value.slice(instance.length) : value;
        if (written.has(place) && written.get(place) !== there) clashing.add(place);
        written.set(place, there);
      }
    }
  }
  expect(prefabClashes(shown).size > 0).toBe(clashing.size > 0);
  seen.lost += writing.groups(null).flatMap(({ rows }) => rows.filter((row) => row.lost)).length;
  seen.clashes += clashing.size;
  // The button is off.
  if (clashing.size > 0) return;

  const texts = JSON.stringify([...session.documents]);
  const wanted = expected(session, written);
  await writing.write();
  expect(valuesOf(session)).toEqual(wanted);
  if (written.size === 0) {
    expect(writing.state.offer).not.toBeNull();
    return;
  }
  seen.written++;
  expect(writing.state.offer).toBeNull();
  expect(list.state.list).toEqual([]);
  if (JSON.stringify([...session.documents]) !== texts) session.undo("user:me");
  expect(JSON.stringify([...session.documents])).toBe(texts);
}

test("every entity has what was ticked for it, or what it had, and one undo takes it back", async () => {
  const { SEED, RUNS } = process.env;
  const first = Number(SEED ?? 1);
  const count = Number(RUNS ?? (SEED === undefined ? 400 : 1));
  for (let seed = first; seed < first + count; seed++) {
    try {
      await run(seed);
    } catch (error) {
      throw new Error(`seed ${seed}`, { cause: error });
    }
  }
  if (RUNS !== undefined) console.log(`runs: ${count}`, seen);
  if (count >= 400) expect(Object.values(seen)).not.toContain(0);
});

test("R-14: stable EntityRef (spawnerSceneId, spawnStep, spawnOrdinal) and retroactive initial entity add/delete writeBack without slot-shift misattribution", async () => {
  const Spawner = defineComponent("Spawner", { rate: i32(5), power: i32(1) });
  const Tag = defineComponent("Tag", { value: i32(0) });
  const Health = defineComponent("Health", { hp: i32(10), max: i32(10) });
  const r14Registry = new ComponentRegistry()
    .register(Transform2D)
    .register(Spawner)
    .register(Tag)
    .register(Health);

  const roomDoc = parseDocument(
    JSON.stringify({
      entities: {
        barrel: { Transform2D: { x: 10 }, Health: { hp: 5 } },
        spawner: { Transform2D: { x: 20 }, Spawner: { rate: 1, power: 3 }, Health: { hp: 20 } },
        pillar: { Transform2D: { x: 30 }, Health: { hp: 50 } },
      },
    }),
    "scenes/r14.scene",
    r14Registry,
  );
  const documents = new Map([["scenes/r14.scene", roomDoc]]);
  const session = new EditSession({ registry: r14Registry, documents });
  const builtScene = buildScene("scenes/r14.scene", { documents, registry: r14Registry });

  const timeline = new Timeline({
    inputs: [],
    contentHash: "r14-c",
    codeHash: "r14-k",
    registry: r14Registry,
    resolveAsset: () => 0,
  });
  const builder = createApp()
    .use(scenesPlugin)
    .use(transformPlugin)
    .component(Spawner, Tag, Health)
    .beforeStep("input.sample", () => () => {})
    .system("update", "r14.spawn", (sysApp) => () => {
      const { world, stepIndex } = sysApp;
      if (stepIndex === 3 || stepIndex === 6) {
        const spawner = sceneEntity(world, "spawner");
        if (spawner !== undefined) {
          const spawned = world.spawn();
          addTransform(world, spawned, { x: stepIndex * 10, y: 0 });
          world.add(spawned, Tag, { value: stepIndex });
          world.relate(spawned, ChildOf, spawner);
        }
      }
    });
  for (const plugin of timeline.plugins) builder.use(plugin);

  const app = buildTestApp(builder);
  provideScenes(app, [builtScene], { resolveAsset: () => 0 });
  enterScene(app.world, "scenes/r14.scene");
  app.world.flush();
  timeline.begin(app);

  const editsStore = new Store<{
    readonly list: readonly PlayEdit[];
    readonly ops?: readonly InitialEntityOp[];
  }>({ list: [], ops: [] });
  const runEdits = new RunEdits({
    world: app.world,
    registry: r14Registry,
    resolveAsset: () => 0,
    timeline,
    edits: editsStore,
    initialDocument: () => session.resolve("scenes/r14.scene"),
    live: () =>
      liveDocument(app, r14Registry, sceneNames(app.world), session.resolve("scenes/r14.scene")),
    isPaused: () => true,
    changed: () => {},
  });

  // Play 8 steps: spawns dynamic child entities under "spawner" at step 3 and step 6.
  for (let i = 0; i < 8; i++) expect(timeline.next()).toBeNull();
  const liveBefore = runEdits["options"].live();
  const spawnedKeys = [...liveBefore.entities.keys()].filter((k) => k.startsWith("#"));
  expect(spawnedKeys).toHaveLength(2);
  const refStep3 = parseEntityRef(spawnedKeys[0]!);
  const refStep6 = parseEntityRef(spawnedKeys[1]!);
  expect(refStep3).toEqual({
    kind: "spawned",
    spawnerSceneId: "spawner",
    spawnStep: 3,
    spawnOrdinal: 0,
  });
  expect(refStep6).toEqual({
    kind: "spawned",
    spawnerSceneId: "spawner",
    spawnStep: 6,
    spawnOrdinal: 0,
  });

  // Edit the spawned entity from step 6 (step-override) AND existing scene entity "pillar" (retroactive-initial).
  const keyStep6 = spawnedKeys[1]!;
  runEdits.set([{ entity: keyStep6, component: "Transform2D", fields: { x: 777 } }]);
  runEdits.set([{ entity: "pillar", component: "Health", fields: { hp: 99 } }]);

  // Scrub back to step 7 and retroactively DELETE "barrel" and CREATE initial "platform_1" (shifting slots!).
  timeline.seek(7);
  runEdits.deleteInitialEntity({ file: "scenes/r14.scene", entity: "barrel" });
  runEdits.createInitialEntity({
    file: "scenes/r14.scene",
    entity: "platform_1",
    components: { Transform2D: { x: 150, y: 240 }, Health: { hp: 40 } },
  });
  // Modify the newly created initial entity too!
  runEdits.set([{ entity: "platform_1", component: "Transform2D", fields: { x: 185 } }]);

  // Despite initial delete + add shifting ECS slots, every EntityRef resolves cleanly to its true entity!
  expect(sceneEntity(app.world, "barrel")).toBeUndefined();
  const resolvedPillar = resolveEntityByRef(app.world, { kind: "scene", sceneId: "pillar" })!;
  expect(app.world.get(resolvedPillar, Health).hp).toBe(99);
  const resolvedPlatform = resolveEntityByRef(app.world, {
    kind: "scene",
    sceneId: "platform_1",
  })!;
  expect(app.world.get(resolvedPlatform, Transform2D).x).toBe(185);

  const resolvedStep3 = resolveEntityByRef(app.world, refStep3!)!;
  let resolvedStep6 = resolveEntityByRef(app.world, refStep6!)!;
  expect(app.world.get(resolvedStep3, Tag).value).toBe(3);
  expect(app.world.get(resolvedStep6, Tag).value).toBe(6);
  // Before step 8 override, step 6 entity has its step-6 spawned value (60).
  expect(app.world.get(resolvedStep6, Transform2D).x).toBe(60);

  // Scrubbing forward to step 8 applies the step-8 override onto the exact shifted slot of step 6 entity!
  timeline.seek(8);
  resolvedStep6 = resolveEntityByRef(app.world, refStep6!)!;
  expect(app.world.get(resolvedStep3, Transform2D).x).toBe(30);
  expect(app.world.get(resolvedStep6, Transform2D).x).toBe(777);
  expect(spawnedName(resolvedStep6, app.world)).toBe(keyStep6);

  runEdits.deleteInitialEntity({ file: "scenes/r14.scene", entity: "spawner" });
  expect(timeline.overrideSteps()).toEqual([]);
  expect(editsStore.state.list.some((edit) => edit.entity === keyStep6)).toBeFalse();
  expect(resolveEntityByRef(app.world, refStep6!)).toBeUndefined();

  // WriteBack translates into exact @takten/commands transaction (entity.create / component.set / entity.delete).
  const sentCommands: CommandCall[] = [];
  const editor = {
    registry: r14Registry,
    connection: { state: session },
    sourceDocument: (file: string) => session.resolve(file),
    sendAll: async (label: string, commands: readonly CommandCall[]) => {
      sentCommands.push(...commands);
      const tx = session.begin("user:r14", label);
      for (const { name, input } of commands) tx.run(name, input);
      tx.commit();
      return true;
    },
  } as unknown as EditorService;

  const writing = new WriteBack(editor, editsStore);
  writing.ask(
    { to: "stop", back: "paused" },
    () => {},
    () => {},
  );
  expect(writing.state.offer).not.toBeNull();
  await writing.write();

  // Verify transaction commands and resulting document state.
  expect(sentCommands.some((c) => c.name === "entity.create")).toBe(true);
  expect(sentCommands.some((c) => c.name === "component.set")).toBe(true);
  expect(sentCommands.some((c) => c.name === "entity.delete")).toBe(true);

  const finalDoc = session.resolve("scenes/r14.scene");
  expect(finalDoc.entities.has("barrel")).toBe(false);
  expect(finalDoc.entities.get("platform_1")?.components["Transform2D"]?.["x"]).toBe(185);
  expect(finalDoc.entities.get("platform_1")?.components["Health"]?.["hp"]).toBe(40);
  expect(finalDoc.entities.get("pillar")?.components["Health"]?.["hp"]).toBe(99);
  // Dynamic spawned entities must NOT leak into the scene document.
  expect(finalDoc.entities.has(keyStep6)).toBe(false);
  // Single undo reverts entire writeBack transaction cleanly!
  session.undo("user:r14");
  const undoneDoc = session.resolve("scenes/r14.scene");
  expect(undoneDoc.entities.has("barrel")).toBe(true);
  expect(undoneDoc.entities.has("platform_1")).toBe(false);
  expect(undoneDoc.entities.get("pillar")?.components["Health"]?.["hp"]).toBe(50);
});
