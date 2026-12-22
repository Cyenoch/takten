import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
import {
  ComponentRegistry,
  compileChanges,
  compileScene,
  parseDocument,
  patchScene,
  spawnScene,
} from "@takten/scene";
import {
  ChildOf,
  GlobalTransform2D,
  GlobalTransform3D,
  Inherit2D,
  PrevGlobalTransform2D,
  PrevTransform3D,
  sampleTransform3D,
  Transform2D,
  Transform3D,
} from "@takten/transform";
import { authoring as transforms } from "@takten/transform/authoring";

import { EditSession } from "./index";

const registry = new ComponentRegistry().use(transforms);
const file = "stage.scene";
const user = "user:artist";

function stage() {
  const entities = {
    actor: { parent: "group", Transform3D: { x: 2 } },
    group: { parent: "base" },
    base: { Transform3D: { x: 3 } },
    platform: { Transform3D: { x: 1, scaleX: 2 } },
    hud: { Transform2D: {} },
    flat: { Transform3D: { scaleZ: 0 } },
    child: { parent: "actor", Transform3D: { x: 1 } },
    turned: { Transform3D: { qz: Math.SQRT1_2, qw: Math.SQRT1_2 } },
    second: { Transform3D: { qx: 1, qw: 0, z: 2 } },
    tilted: { Transform3D: { qz: 0.3826834323650898, qw: 0.9238795325112867 } },
  };
  const doc = parseDocument(JSON.stringify({ entities }), file, registry);
  return new EditSession({ registry, documents: new Map([[file, doc]]) });
}

test("a prefab root keeps its identity and reports invalid edits at their source paths", () => {
  const docs = {
    "rig.prefab": { root: "pivot", entities: { pivot: { Transform3D: { x: 2 } } } },
    "label.prefab": { root: "text", entities: { text: { Transform2D: {} } } },
    [file]: {
      entities: {
        actor: { prefab: "rig" },
        hud: { prefab: "label" },
        stand: { Transform3D: { x: 5, scaleX: -1 } },
      },
    },
  };
  const documents = new Map(
    Object.entries(docs).map(([name, raw]) => [
      name,
      parseDocument(JSON.stringify(raw), name, registry),
    ]),
  );
  const session = new EditSession({ registry, documents });
  const root = () => session.resolve(file).entities.get("actor/pivot")!;
  session.run(
    "entity.reparent",
    { file, entity: "actor", parent: "stand", keepGlobal: true },
    user,
  );
  expect(root().parent).toBe("stand");
  expect(root().components.Transform3D?.x).toBe(3);
  expect(session.documents.get("rig.prefab")).toBe(documents.get("rig.prefab"));
  session.undo(user);
  expect(root().components.Transform3D).toEqual({ x: 2 });
  const input = { file, entity: "actor" };
  expect(() =>
    session.run("component.set", { ...input, component: "Transform3D", fields: { qw: 0 } }, user),
  ).toThrow(/entities\/actor\/overrides\/pivot\/Transform3D.*quaternion/);
  expect(() => session.run("component.add", { ...input, component: "Transform2D" }, user)).toThrow(
    /entities\/actor\/added\/pivot\/Transform2D/,
  );
  expect(() =>
    session.run("component.add", { file, entity: "hud", component: "Transform3D" }, user),
  ).toThrow(/entities\/hud\/added\/text\/Transform3D/);
});

test("a rejected spatial edit publishes no intermediate scene or undo entry", () => {
  const session = stage();
  const documents = session.documents;
  let changes = 0;
  session.subscribe(() => changes++);
  const move = {
    name: "component.set",
    input: { file, entity: "base", component: "Transform3D", fields: { y: 1 } },
  };
  for (const [name, input, error] of [
    ["entity.reparent", { entity: "group", parent: "hud" }, /stage.scene.*actor.*Transform2D/],
    ["component.add", { entity: "group", component: "Transform2D" }, /stage.scene.*Transform2D/],
    [
      "component.add",
      { entity: "actor", component: "Transform2D" },
      /stage.scene.*actor.*Transform3D/,
    ],
    [
      "component.set",
      { entity: "actor", component: "Transform3D", fields: { qw: 0 } },
      /stage.scene.*actor.*Transform3D.*quaternion/,
    ],
  ] as const) {
    const batch = [move, { name, input: { file, ...input } }];
    expect(() => session.dryRunBatch(batch, user)).toThrow(error);
    expect(() => session.runBatch(batch, user)).toThrow(error);
    expect(session.documents).toBe(documents);
    expect(session.history).toHaveLength(0);
    expect(changes).toBe(0);
  }
});

test("keeping a 3D pose, scaling its new ancestor and undoing agree with a clean compile", () => {
  const session = stage();
  const options = { registry, resolveAsset: () => 0 };
  const compile = () => compileScene(file, { ...options, documents: session.documents });
  const create = () =>
    createWorld({
      maxEntities: 32,
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Transform3D,
        GlobalTransform3D,
        PrevTransform3D,
      ],
      relations: [ChildOf],
    });
  const world = create();
  const view = spawnScene(world, compile());
  const child = view.entities.get("child")!;
  let shown = session.resolve(file);
  session.subscribe(() => {
    const next = session.resolve(file);
    patchScene(world, view, compileChanges(shown, next, options));
    shown = next;
    const fresh = create();
    const clean = spawnScene(fresh, compile()).entities.get("child")!;
    expect(world.get(child, GlobalTransform3D)).toEqual(fresh.get(clean, GlobalTransform3D));
    expect(sampleTransform3D(world, child, 0)).toEqual(sampleTransform3D(fresh, clean, 0));
  });
  const move = (entity: string, parent: string) =>
    session.run("entity.reparent", { file, entity, parent, keepGlobal: true }, user);
  expect(world.get(child, GlobalTransform3D).m03).toBe(6);
  expect(() => move("group", "platform")).toThrow(/requires Transform3D/);
  session.run("component.remove", { file, entity: "actor", component: "Transform3D" }, user);
  expect(world.get(child, GlobalTransform3D).m03).toBe(4);
  expect(world.has(view.entities.get("actor")!, PrevTransform3D)).toBe(false);
  session.undo(user);
  session.run("entity.reparent", { file, entity: "group", parent: "platform" }, user);
  expect(world.get(child, GlobalTransform3D).m03).toBe(7);
  session.undo(user);
  expect(world.get(child, GlobalTransform3D).m03).toBe(6);
  move("actor", "platform");
  expect(world.get(child, GlobalTransform3D).m03).toBe(6);
  session.run(
    "component.set",
    { file, entity: "platform", component: "Transform3D", fields: { scaleX: 4 } },
    user,
  );
  expect(world.get(child, GlobalTransform3D).m03).toBe(11);
  session.undo(user);
  expect(world.get(child, GlobalTransform3D).m03).toBe(6);
  move("actor", "turned");
  move("actor", "second");
  expect(world.get(child, GlobalTransform3D).m03).toBeCloseTo(6, 10);
  const snapshot = world.snapshot();
  const documents = session.documents;
  const entries = session.history.length;
  expect(() =>
    session.runBatch(
      [
        {
          name: "component.set",
          input: { file, entity: "second", component: "Transform3D", fields: { x: 6 } },
        },
        { name: "entity.reparent", input: { file, entity: "actor", parent: "hud" } },
      ],
      user,
    ),
  ).toThrow(/Transform2D/);
  expect(() => move("actor", "flat")).toThrow(/singular/i);
  expect(() => move("tilted", "platform")).toThrow(/shear/);
  expect(() => move("actor", "child")).toThrow(/cycle/);
  expect(() => move("actor", "hud")).toThrow(/Transform2D/);
  expect(session.documents).toBe(documents);
  expect(session.history).toHaveLength(entries);
  expect(world.snapshot()).toEqual(snapshot);
});
