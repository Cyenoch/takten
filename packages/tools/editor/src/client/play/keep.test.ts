import { defineComponent, eid, f32, i32 } from "@takten/ecs";
import { EditSession } from "@takten/commands";
import { ComponentRegistry, parseDocument, resolveDocument, type JsonValue } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { expect, test } from "bun:test";

import type { EditorService } from "../editor";
import { t } from "../messages";
import { Store } from "../store";
import type { PlayEdit } from "./edits";
import { isWanted, keepCommands, keepGroups, prefabClashes, type KeepGroup } from "./keep";
import { WriteBack } from "./offer";

const Health = defineComponent("Health", {
  hp: i32(10),
  speed: f32(1),
  hits: i32(0, { authoring: { role: "state", debug: true } }),
});
const Look = defineComponent("Look", { target: eid() });
const registry = new ComponentRegistry().register(Transform2D).register(Health).register(Look);

const ROOM = "scenes/room.scene";
const MOTH = "prefabs/moth.prefab";
const DARK = "prefabs/dark.prefab";

/** Two moths, of which one has its own hp, one of a variant, and a barrel. */
function project() {
  const files = {
    [MOTH]: {
      root: "body",
      entities: {
        body: { Transform2D: {}, Health: { hp: 2 }, Look: {} },
        eye: { parent: "body", Transform2D: {} },
      },
    },
    [DARK]: { base: "prefabs/moth" },
    [ROOM]: {
      entities: {
        barrel: { Transform2D: { x: 5 } },
        "moth-1": { prefab: "prefabs/moth" },
        "moth-2": { prefab: "prefabs/moth", overrides: { body: { Health: { hp: 4 } } } },
        dark: { prefab: "prefabs/dark" },
      },
    },
  };
  const documents = new Map(
    Object.entries(files).map(
      ([file, document]) =>
        [file, parseDocument(JSON.stringify(document), file, registry)] as const,
    ),
  );
  const session = new EditSession({ registry, documents });
  const editor = {
    registry,
    connection: {
      get state() {
        return session;
      },
    },
    sourceDocument: (file: string) => resolveDocument(session.documents, registry, file),
  } as unknown as EditorService;
  /** What a person sees who has chosen the prefab for these entities. */
  const groups = (edits: readonly PlayEdit[], ...into: readonly string[]) => {
    const chosen = keepGroups(editor, edits, {}).flatMap(({ key, prefab, rows }) =>
      prefab !== null && rows.some((row) => into.includes(row.edits[0]?.entity ?? ""))
        ? [[key, prefab]]
        : [],
    );
    return keepGroups(editor, edits, Object.fromEntries(chosen));
  };
  const write = (shown: readonly KeepGroup[]) => {
    const step = session.begin("user:a", "play.writeBack");
    const rows = shown.flatMap((group) => group.rows);
    for (const { name, input } of keepCommands(editor, rows)) step.run(name, input);
    step.commit();
  };
  const hp = () =>
    ["moth-1/body", "moth-2/body", "dark/body"].map(
      (id) => editor.sourceDocument(ROOM).entities.get(id)?.components["Health"]?.["hp"],
    );
  return { session, editor, groups, write, hp };
}

const edit = (entity: string, component: string, field: string, value: JsonValue): PlayEdit => ({
  file: ROOM,
  entity,
  component,
  field,
  value,
  gesture: field,
  step: 3,
  rewound: false,
});
const hpOf = (entity: string, value: number) => edit(entity, "Health", "hp", value);

test("mixed promotion fails before writing, and an initial position survives a later step override", () => {
  const { session, groups, editor } = project();
  const position = edit("barrel", "Transform2D", "x", 17);
  const changes = groups([
    { ...position, scope: { kind: "retroactive-initial" } },
    { ...position, value: 25, scope: { kind: "step-override", step: 2 } },
    { ...edit("moth-1/body", "Health", "hits", 7), scope: { kind: "step-override", step: 2 } },
  ]).flatMap((group) => group.rows);
  const initial = changes.find((row) => row.edits[0]?.value === 17)!;
  const state = changes.find((row) => row.edits[0]?.value === 7)!;
  const step = changes.find((row) => row.edits[0]?.value === 25)!;
  expect(state.lost).toContain("state");
  expect(step.lost).toBeTruthy();
  expect(() => keepCommands(editor, [initial, state])).toThrow(/Health.hits.*state/);
  expect(() => keepCommands(editor, [initial, step])).toThrow(/step/i);
  expect(session.history).toHaveLength(0);
  session.runBatch(keepCommands(editor, [initial]), "user:a");
  expect(session.history).toHaveLength(1);
  expect(session.documents.get(ROOM)).toMatchObject({
    entities: { barrel: { Transform2D: { x: 17 } } },
  });
});

test("a value goes into the one entity, or through its prefab into all that have no own", () => {
  const { session, groups, write, hp } = project();
  write(groups([hpOf("moth-1/body", 7)]));
  expect(hp()).toEqual([7, 4, 2]);
  session.undo("user:a");
  write(groups([hpOf("moth-1/body", 7)], "moth-1/body"));
  expect(hp()).toEqual([7, 4, 7]);
  expect(session.documents.get(MOTH)).toMatchObject({ entities: { body: { Health: { hp: 7 } } } });
  expect(session.documents.get(ROOM)).toMatchObject({
    entities: { "moth-1": { prefab: "prefabs/moth" } },
  });
  // One step for both files.
  session.undo("user:a");
  expect(hp()).toEqual([2, 4, 2]);
});

test("the prefab's own value takes the place of what the entity had", () => {
  const { groups, write, hp } = project();
  write(groups([hpOf("moth-2/body", 2)], "moth-2/body"));
  expect(hp()).toEqual([2, 2, 2]);
});

test("instances that have the same value for their prefab write it once", () => {
  const { session, groups, write, hp } = project();
  write(groups([hpOf("moth-1/body", 7), hpOf("moth-2/body", 7)], "moth-1/body", "moth-2/body"));
  expect(hp()).toEqual([7, 7, 7]);
  expect(session.documents.get(MOTH)).toMatchObject({ entities: { body: { Health: { hp: 7 } } } });
  // Neither has its own any more.
  expect(session.documents.get(ROOM)?.["entities"]).toMatchObject({
    "moth-1": { prefab: "prefabs/moth" },
    "moth-2": { prefab: "prefabs/moth" },
  });
  expect(JSON.stringify(session.documents.get(ROOM))).not.toContain("overrides");
});

test("what an entity keeps for itself is not lost to what another one gives their prefab", () => {
  const { groups, write, hp } = project();
  write(groups([hpOf("moth-2/body", 2), hpOf("moth-1/body", 7)], "moth-1/body"));
  expect(hp()).toEqual([7, 2, 7]);
});

test("an instance of a prefab and one of its variant can give both the same value", () => {
  const { session, groups, write, hp } = project();
  write(groups([hpOf("dark/body", 7), hpOf("moth-1/body", 7)], "dark/body", "moth-1/body"));
  expect(hp()).toEqual([7, 4, 7]);
  expect(session.documents.get(DARK)).toEqual({ base: "prefabs/moth" });
  session.undo("user:a");
  // The prefab of the variant changes first, and then the variant still gets what was chosen for it.
  write(groups([hpOf("dark/body", 5), hpOf("moth-1/body", 7)], "dark/body", "moth-1/body"));
  expect(hp()).toEqual([7, 4, 5]);
});

test("an entity that a value refers to has to be where the value goes", () => {
  const { session, editor, groups, write } = project();
  const reasons = (target: string, ...into: string[]) =>
    groups([edit("moth-1/body", "Look", "target", target)], ...into).flatMap(({ rows }) =>
      rows.map(({ lost }) => lost),
    );
  const { spawned, gone, outside } = t.play.lost;
  expect(reasons("#12")).toEqual([spawned]);
  expect(reasons("barrel")).toEqual([null]);
  expect(reasons("barrel", "moth-1/body")).toEqual([outside]);
  expect(reasons("moth-2/eye", "moth-1/body")).toEqual([outside]);
  expect(reasons("moth-1/eye", "moth-1/body")).toEqual([null]);
  session.run("entity.delete", { file: ROOM, entity: "barrel" }, "agent:b");
  expect(reasons("barrel")).toEqual([gone]);

  write(groups([edit("moth-1/body", "Look", "target", "moth-1/eye")], "moth-1/body"));
  const targets = ["moth-1", "dark"].map(
    (id) => editor.sourceDocument(ROOM).entities.get(`${id}/body`)?.components["Look"]?.["target"],
  );
  expect(targets).toEqual(["moth-1/eye", "dark/eye"]);
});

test("a value stays with its entity if that does not have the component from the prefab any more", () => {
  const { session, editor, groups, write, hp } = project();
  const edits = [hpOf("moth-1/body", 7)];
  const chosen = { [groups(edits)[0]?.key ?? ""]: "prefabs/moth" };
  const shown = () => keepGroups(editor, edits, chosen);
  expect(shown()).toMatchObject([{ prefab: "prefabs/moth", intoPrefab: true }]);
  const health = { component: "Health" };
  // Clear the other instance's override before removing its inherited component.
  session.run("override.revert", { file: ROOM, entity: "moth-2/body", ...health }, "agent:b");
  session.run("component.remove", { file: MOTH, entity: "body", ...health }, "agent:b");
  session.run("component.add", { file: ROOM, entity: "moth-1/body", ...health }, "agent:b");
  expect(shown()).toMatchObject([{ lost: null, prefab: null, intoPrefab: false }]);
  write(shown());
  expect(hp()[0]).toBe(7);
});

test("values are compared with what the scene has now, and only what can be kept is offered", () => {
  const { session, editor } = project();
  const edits = [
    edit("barrel", "Transform2D", "x", 80),
    edit("barrel", "Transform2D", "y", 60),
    hpOf("#12", 3),
  ];
  const shown = () =>
    keepGroups(editor, edits, {}).map(({ lost, rows }) => [
      lost !== null,
      ...rows.map(({ before, after }) => `${before} ${after}`),
    ]);
  expect(shown()).toEqual([
    [false, "5, 0 80, 60"],
    [true, "null 3"],
  ]);
  const set = (x: number) =>
    session.run(
      "component.set",
      { file: ROOM, entity: "barrel", component: "Transform2D", fields: { x } },
      "agent:b",
    );
  set(90);
  expect(shown()[0]).toEqual([false, "90, 0 80, 60"]);
  set(80);
  expect(shown()[0]).toEqual([false, "0 60"]);
  session.run("entity.delete", { file: ROOM, entity: "barrel" }, "agent:b");
  expect(shown()[0]).toEqual([true, "null 80, 60"]);
});

test("entities that would write different values into one prefab are named before anything is written", () => {
  const { groups } = project();
  const clashes = (...edits: PlayEdit[]) => {
    const into = edits.map(({ entity }) => entity);
    return [...prefabClashes(groups(edits, ...into)).values()];
  };
  expect(clashes(hpOf("moth-1/body", 7), hpOf("moth-2/body", 9))).toEqual([["moth-2"], ["moth-1"]]);
  expect(clashes(hpOf("moth-1/body", 7), hpOf("moth-2/body", 7))).toEqual([]);
  expect(clashes(hpOf("moth-1/body", 7), hpOf("dark/body", 9))).toEqual([]);
  expect(clashes(hpOf("moth-1/body", 7), edit("moth-2/body", "Health", "speed", 9))).toEqual([]);
});

test("of what the game has changed, only places and what the person has set are wanted at first", () => {
  const { editor } = project();
  const speed = edit("moth-1/body", "Health", "speed", 349.8186);
  const changes = [edit("barrel", "Transform2D", "x", 80), speed, hpOf("moth-1/body", 1)];
  const wanted = (set: readonly PlayEdit[]) =>
    keepGroups(editor, changes, {}).flatMap(({ rows }) =>
      rows.filter((row) => isWanted(row, set)).flatMap(({ fields }) => fields),
    );
  expect(wanted([])).toEqual(["x"]);
  expect(wanted([hpOf("moth-1/body", 3)])).toEqual(["x", "hp"]);
});

test("WriteBack defaults retroactive-initial rows ticked and step-override rows unticked", () => {
  const { editor } = project();
  const edits = new Store({
    list: [
      { ...edit("barrel", "Transform2D", "x", 99), scope: { kind: "retroactive-initial" } },
      { ...edit("moth-1/body", "Health", "hp", 77), scope: { kind: "step-override", step: 5 } },
    ] as readonly PlayEdit[],
  });
  const writing = new WriteBack(editor, edits);
  writing.ask(
    null,
    () => {},
    () => {},
  );
  const rows = writing
    .groups(null)
    .flatMap((group) =>
      group.rows.map((row) => ({ label: row.label, ticked: writing.isTicked(group, row) })),
    );
  expect(rows).toContainEqual({ label: expect.stringContaining("X"), ticked: true });
  expect(rows).toContainEqual({ label: expect.stringContaining("Hp"), ticked: false });
});

test("leaving with temporary step edits requires a decision and never promotes them", () => {
  const { editor } = project();
  const edits = new Store({
    list: [
      { ...edit("barrel", "Transform2D", "x", 99), scope: { kind: "step-override", step: 4 } },
    ] as readonly PlayEdit[],
  });
  const writing = new WriteBack(editor, edits);
  let decided = false;

  // Even a temporary edit can be exported before the user leaves.
  writing.ask(
    { to: "stop", back: "paused" },
    () => {
      decided = true;
    },
    () => {},
  );
  expect(decided).toBe(false);
  expect(writing.state.offer?.leaving?.to).toBe("stop");
  writing.back();
  expect(edits.state.list).toHaveLength(1);
  expect(writing.state.offer).toBeNull();

  // Clicking inspect with pending edits opens the dialog cleanly without stopping.
  edits.set({
    list: [
      { ...edit("barrel", "Transform2D", "x", 99), scope: { kind: "step-override", step: 4 } },
    ] as readonly PlayEdit[],
  });
  writing.ask(
    { to: "inspect", back: "running" },
    () => {},
    () => {},
  );
  expect(writing.state.offer?.leaving?.to).toBe("inspect");
  expect(writing.state.offer?.leaving?.back).toBe("running");
});
