import { expect, test } from "bun:test";
import { EditSession } from "@takten/commands";
import { ComponentRegistry, parseDocument, entitiesOf } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { scatterObjects } from "./authoring";

test("seeded object painting skips exclusion zones and preserves manual movement on regeneration", () => {
  const registry = new ComponentRegistry().register(Transform2D);
  const scene = "floor.scene",
    user = "user:mapper";
  const files = {
    [scene]: { entities: {} },
    "chest.prefab": { root: "box", entities: { box: { Transform2D: {} } } },
    "rare.prefab": { base: "chest" },
  };
  const open = (entities = {}) =>
    new EditSession({
      registry,
      commands: [scatterObjects],
      documents: new Map(
        Object.entries({ ...files, [scene]: { entities } }).map(([file, doc]) => [
          file,
          parseDocument(JSON.stringify(doc), file, registry),
        ]),
      ),
    });
  const input = {
    file: scene,
    group: "chests",
    seed: 42,
    area: { x: 0, y: 0, width: 100, height: 80 },
    spacing: 20,
    variants: ["chest", "rare"],
    exclude: [{ x: 0, y: 0, width: 20, height: 80 }],
  };
  const occupied = open({ "chests-cell-1-0": { Transform2D: {} } });
  expect(() => occupied.dryRun("tilemap.scatterObjects", input, user)).toThrow(
    /chests-cell-1-0.*occupied/,
  );
  const unrelated = open({ "chests-cell-1-0": { prefab: "chest" } });
  expect(() => unrelated.dryRun("tilemap.scatterObjects", input, user)).toThrow(
    /chests-cell-1-0.*occupied/,
  );
  const session = open(),
    second = open();
  for (const game of [session, second]) game.run("tilemap.scatterObjects", input, user);
  expect(session.documents.get(scene)).toEqual(second.documents.get(scene));
  const placed = session.resolve(scene).entities;
  expect(placed.size).toBe(16);
  for (const entity of placed.values())
    expect(entity.components.Transform2D?.x).toBeGreaterThanOrEqual(20);
  session.run(
    "component.set",
    { file: scene, entity: "chests-cell-1-0/box", component: "Transform2D", fields: { x: 128 } },
    user,
  );
  expect(session.run("tilemap.scatterObjects", input, user)).toBeNull();
  expect(
    session.resolve(scene).entities.get("chests-cell-1-0/box")?.components.Transform2D?.x,
  ).toBe(128);
  const original = session.documents.get(scene)!;
  const first = "chests-cell-1-0",
    secondId = "chests-cell-1-1";
  const replacements = Object.fromEntries(
    [first, secondId].map((id) => [
      id,
      entitiesOf(original)[id]?.prefab === "chest" ? "rare" : "chest",
    ]),
  );
  session.run("tilemap.scatterObjects", { ...input, replace: replacements }, user);
  expect(entitiesOf(session.documents.get(scene)!)[first]?.prefab).toBe(replacements[first]);
  expect(entitiesOf(session.documents.get(scene)!)[secondId]?.prefab).toBe(replacements[secondId]);
  expect(session.resolve(scene).entities.get(first + "/box")?.components.Transform2D?.x).toBe(128);
  expect(session.run("tilemap.scatterObjects", input, user)).toBeNull();
  session.undo(user);
  expect(session.documents.get(scene)).toEqual(original);
  session.undo(user);
  session.undo(user);
  expect(session.resolve(scene).entities.size).toBe(0);
});
