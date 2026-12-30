import { expect, test } from "bun:test";
import { defineComponent, eid, f32 } from "@takten/ecs";
import { EditSession, parseData, projectCommands } from "@takten/commands";
import { ComponentRegistry, parseDocument, serializeDocument } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { mapObjectsKind, mapObjectsKindWithBindings } from "../authoring";

const Door = defineComponent("RoomDoor", { link: eid(), width: f32(1), opened: f32(0) });
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(Door, { fields: { opened: { state: true } } });
const scene = "world.scene";
const object = (id: string, type: string, data: object = {}) => ({
  id,
  type,
  x: 3,
  y: 5,
  width: 8,
  height: 16,
  rotation: 0,
  data,
});
const east = [object("gate", "Gate"), object("switch", "Switch", { door: "gate" })];
const west = [
  object("1", "Chest", { to: { levelIid: "east", entityIid: "switch" } }),
  object("2", "Spawn"),
];
const sources = { west: "west.objects.json", east: "east.objects.json" };
const rules = {
  Gate: { prefab: "door", fields: { $width: "RoomDoor.width" } },
  Switch: { prefab: "door", fields: { door: "RoomDoor.link" } },
  Chest: { prefab: "shiny", fields: { to: "RoomDoor.link" } },
  Spawn: { prefab: "spawn" },
};
function sessionOf(objects = east, initial = { entities: {} }, kind = mapObjectsKind) {
  const docs: Record<string, unknown> = {
    [scene]: initial,
    "treasure.prefab": { root: "body", entities: { body: { Transform2D: {} } } },
    "door.prefab": { root: "body", entities: { body: { Transform2D: {}, RoomDoor: {} } } },
    "shiny.prefab": { base: "door", overrides: { body: { RoomDoor: { width: 7 } } } },
    "spawn.prefab": { root: "point", entities: { point: { Transform2D: {} } } },
  };
  const documents = new Map(
    Object.entries(docs).map(([file, value]) => [
      file,
      parseDocument(JSON.stringify(value), file, registry),
    ]),
  );
  const data = new Map(
    Object.entries(sources).map(([key, file]) => [
      file,
      parseData(
        mapObjectsKind,
        JSON.stringify({
          x: key === "east" ? 100 : 0,
          y: 0,
          objects: key === "east" ? objects : west,
        }),
        file,
      ),
    ]),
  );
  return new EditSession({
    registry,
    documents,
    data,
    kinds: [kind],
    commands: projectCommands({ registry, dataKinds: [kind] }),
  });
}
const input = { file: scene, sources, rules, unitsPerPixel: 2 };
const user = "user:rooms";
test("map object positions, variant fields and forward links survive reordering and reload", () => {
  const session = sessionOf();
  session.run("tilemap.placeObjects", input, user);
  const resolved = session.resolve(scene);
  expect(resolved.entities.get("west-1/body")?.components.RoomDoor).toMatchObject({
    link: "east-switch/body",
    width: 7,
  });
  expect(resolved.entities.get("east-switch/body")?.components.RoomDoor).toMatchObject({
    link: "east-gate/body",
  });
  expect(resolved.entities.get("east-gate/body")?.components).toMatchObject({
    Transform2D: { x: 206, y: 10 },
    RoomDoor: { width: 16 },
  });
  expect(resolved.entities.get("west-2/point")?.components.Transform2D).toMatchObject({
    x: 6,
    y: 10,
  });
  const saved = serializeDocument(session.documents.get(scene)!, scene, registry);
  const again = sessionOf(east.toReversed(), JSON.parse(saved));
  again.run("tilemap.placeObjects", input, user);
  expect(serializeDocument(again.documents.get(scene)!, scene, registry)).toEqual(saved);
  const missing = sessionOf(east.slice(1), JSON.parse(saved));
  expect(() => missing.dryRun("tilemap.placeObjects", input, user)).toThrow(
    /east-switch.*door.*RoomDoor.link.*gate/,
  );
  expect(serializeDocument(missing.documents.get(scene)!, scene, registry)).toEqual(saved);
  session.undo(user);
  expect(session.resolve(scene).entities.size).toBe(0);
  session.redo(user);
  expect(session.resolve(scene).entities.size).toBe(4);
});
test("multi-select replacement preserves manual placement and links in one revision", () => {
  const session = sessionOf();
  session.run("tilemap.placeObjects", input, user);
  session.run(
    "component.set",
    { file: scene, entity: "east-gate/body", component: "Transform2D", fields: { x: 72 } },
    user,
  );
  const before = session.documents.get(scene);
  const replace = {
    ...input,
    rules: {
      ...rules,
      Gate: { ...rules.Gate, prefab: "shiny" },
      Switch: { ...rules.Switch, prefab: "shiny" },
    },
    replace: ["east-gate", "east-switch"],
  };
  expect(session.dryRun("tilemap.placeObjects", replace, user).ops.length).toBeGreaterThan(0);
  const prepared = session.prepareRun("tilemap.placeObjects", replace, user)!;
  session.run(
    "document.write",
    { file: sources.east, document: { x: 101, y: 0, objects: east } },
    "file:reimport",
  );
  expect(() => prepared.commit()).toThrow();
  session.run("tilemap.placeObjects", replace, user);
  expect(session.resolve(scene).entities.get("east-gate/body")?.components.Transform2D?.x).toBe(72);
  expect(session.resolve(scene).entities.get("east-switch/body")?.components.RoomDoor?.link).toBe(
    "east-gate/body",
  );
  session.undo(user);
  expect(session.documents.get(scene)).toEqual(before);
  session.redo(user);
  expect(session.documents.get(scene)).toMatchObject({
    entities: { "east-gate": { prefab: "shiny" }, "east-switch": { prefab: "shiny" } },
  });
});

test("painting a subset rejects stale IDs and duplicate region sources", () => {
  const session = sessionOf();
  const selected = { ...input, selection: ["east-gate", "west-2"] };
  session.run("tilemap.placeObjects", selected, user);
  expect([...session.resolve(scene).instances.keys()].sort()).toEqual(selected.selection);
  expect(() =>
    session.dryRun("tilemap.placeObjects", { ...selected, selection: ["east-missing"] }, user),
  ).toThrow(/east-missing/);
  expect(() =>
    session.dryRun(
      "tilemap.placeObjects",
      { ...selected, sources: { ...sources, other: sources.east } },
      user,
    ),
  ).toThrow(/east.objects.json.*once/);
  session.undo(user);
  expect(session.resolve(scene).entities.size).toBe(0);
});

test("a configured plan requires all regions and typed links, even for a new selected instance", () => {
  const session = sessionOf(east, { entities: {} }, mapObjectsKindWithBindings(input));
  const command = "tilemap.placeObjects";
  expect(() =>
    session.dryRun(command, { ...input, sources: { east: sources.east } }, user),
  ).toThrow(/complete placement/);
  expect(() =>
    session.dryRun(command, { ...input, rules: { ...rules, Switch: { prefab: "door" } } }, user),
  ).toThrow(/Switch.*field bindings/);
  session.run(command, { ...input, selection: ["east-gate", "east-switch"] }, user);
  session.run(command, { ...input, selection: ["west-1"] }, user);
  expect(session.resolve(scene).entities.get("west-1/body")?.components.RoomDoor?.link).toBe(
    "east-switch/body",
  );
});

test("variants sharing a root name cannot replace a gate from another family", () => {
  const session = sessionOf();
  session.run("tilemap.placeObjects", input, user);
  const change = {
    ...input,
    selection: ["east-gate"],
    replace: ["east-gate"],
    rules: { ...rules, Gate: { prefab: "treasure" } },
  };
  expect(() => session.dryRun("tilemap.placeObjects", change, user)).toThrow(/east-gate.*family/);
  expect(() => session.run("tilemap.placeObjects", change, user)).toThrow(/east-gate.*family/);
  expect(session.resolve(scene).entities.get("east-gate/body")?.components.RoomDoor).toBeDefined();
});

test("reimport updates source links after reload and conflicts with an independent local target", () => {
  const session = sessionOf();
  session.run("tilemap.placeObjects", input, user);
  const saved = () => JSON.parse(serializeDocument(session.documents.get(scene)!, scene, registry));
  const next = [
    object("gate2", "Gate"),
    object("gate", "Gate"),
    object("switch", "Switch", { door: "gate2" }),
  ];
  const reloaded = sessionOf(next, saved());
  const preview = reloaded.dryRun("tilemap.placeObjects", input, user);
  expect(
    preview.ops.some((op) => op.path.at(-1) === "link" && op.after === "east-gate2"),
  ).toBeTrue();
  reloaded.run("tilemap.placeObjects", input, user);
  expect(reloaded.resolve(scene).entities.get("east-switch/body")?.components.RoomDoor?.link).toBe(
    "east-gate2/body",
  );
  session.run(
    "component.set",
    { file: scene, entity: "east-switch/body", component: "RoomDoor", fields: { link: "west-2" } },
    user,
  );
  const manual = sessionOf(next, saved());
  expect(() => manual.dryRun("tilemap.placeObjects", input, user)).toThrow(
    /east-switch.*RoomDoor.link.*west-2.*east-gate2/,
  );
  manual.run(
    "tilemap.placeObjects",
    { ...input, acceptSource: ["east-switch.RoomDoor.link"] },
    user,
  );
  expect(manual.resolve(scene).entities.get("east-switch/body")?.components.RoomDoor?.link).toBe(
    "east-gate2/body",
  );
});

test("derived and invalid fields fail before any placements", () => {
  const session = sessionOf();
  expect(() =>
    session.run(
      "tilemap.placeObjects",
      {
        ...input,
        rules: { ...rules, Gate: { prefab: "door", fields: { $width: "RoomDoor.opened" } } },
      },
      user,
    ),
  ).toThrow(/east-gate.*width.*RoomDoor.opened.*system-owned/);
  expect(session.history).toHaveLength(0);
});
