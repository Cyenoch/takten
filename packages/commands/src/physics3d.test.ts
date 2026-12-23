import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
import {
  Collider3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  RigidBody3D,
  Velocity3D,
  geometryCatalog3D,
} from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import {
  ComponentRegistry,
  buildScene,
  compileChanges,
  compilePrefab,
  compileScene,
  createEntityTimelineAdapter,
  generateJsonSchema,
  parseDocument,
  patchScene,
  serializeDocument,
  spawnPrefab,
  spawnScene,
} from "@takten/scene";
import { ChildOf, GlobalTransform3D, PrevTransform3D, Transform3D } from "@takten/transform";
import { authoring as transforms } from "@takten/transform/authoring";
import { CommandError, EditSession } from "./index";

const file = "harbor.scene";
const geometry = geometryCatalog3D([
  {
    name: "terrain",
    kind: "heightfield",
    rows: 1,
    columns: 1,
    width: 5,
    depth: 4,
    heights: [0, 1, 2, 0],
  },
  { name: "handle", kind: "hull", vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
]);
const registry = new ComponentRegistry({ names: { physics3d: { world: 0, actor: 15 } } }).use(
  transforms,
  physics3dAuthoring(geometry),
);
const actor = "user:builder";
function open() {
  const sources = {
    "door.prefab": {
      root: "mount",
      entities: {
        mount: {},
        frame: { parent: "mount", Transform3D: {}, RigidBody3D: { type: "fixed" }, Collider3D: {} },
        panel: {
          parent: "mount",
          Transform3D: {},
          RigidBody3D: {},
          Velocity3D: { wz: 1 },
          Collider3D: { hz: 0.1, membership: "actor" },
        },
        trigger: {
          parent: "panel",
          Collider3D: { shape: "hull", geometry: "handle", sensor: true, x: 0.5 },
        },
        art: { parent: "panel", Transform3D: { scaleY: 3 } },
        hinge: {
          parent: "mount",
          Joint3D: { type: "revolute", axisY: 2 },
          JointBodyA3D: { target: "frame" },
          JointBodyB3D: { target: "panel" },
        },
      },
    },
    [file]: {
      entities: {
        east: { prefab: "door", overrides: { panel: { Collider3D: { friction: 0.75 } } } },
        west: { prefab: "door" },
        hill: {
          Transform3D: {},
          RigidBody3D: { type: "fixed" },
          Collider3D: { shape: "heightfield", geometry: "terrain" },
        },
      },
    },
  };
  const documents = new Map(
    Object.entries(sources).map(([path, source]) => [
      path,
      parseDocument(JSON.stringify(source), path, registry),
    ]),
  );
  return new EditSession({ registry, documents });
}

function instantiate(session: EditSession) {
  const world = createWorld({
    maxEntities: 32,
    components: [
      Transform3D,
      GlobalTransform3D,
      PrevTransform3D,
      RigidBody3D,
      Velocity3D,
      Collider3D,
      Joint3D,
    ],
    relations: [ChildOf, JointBodyA3D, JointBodyB3D],
  });
  const scene = compileScene(file, {
    registry,
    documents: session.documents,
    resolveAsset: () => 0,
  });
  const view = spawnScene(world, scene);
  return { world, view, id: (part: string) => view.entities.get(part)! };
}

test("two doors preserve occurrence-local hinges, named geometry, overrides and masks across edits and undo", () => {
  const session = open();
  const original = serializeDocument(session.documents.get(file)!, file, registry);
  const { world, view, id } = instantiate(session);
  for (const door of ["east", "west"]) {
    expect(world.getTarget(id(door + "/hinge"), JointBodyA3D)).toBe(id(door + "/frame"));
    expect(world.getTarget(id(door + "/hinge"), JointBodyB3D)).toBe(id(door + "/panel"));
    expect(world.get(id(door + "/trigger"), Collider3D)).toMatchObject({
      geometry: 0,
      sensor: true,
      x: 0.5,
    });
    expect(world.get(id(door + "/panel"), Velocity3D)).toMatchObject({ wz: 1, sleeping: false });
    expect(world.get(id(door + "/panel"), Collider3D)).toMatchObject({
      geometry: -1,
      membership: 32768,
    });
  }
  expect(world.get(id("hill"), Collider3D).geometry).toBe(1);
  expect(world.get(id("east/panel"), Collider3D).friction).toBe(0.75);
  const before = world.stateHash();
  let shown = session.resolve(file);
  session.subscribe(() => {
    const next = session.resolve(file);
    patchScene(world, view, compileChanges(shown, next, { registry, resolveAsset: () => 0 }));
    shown = next;
  });
  session.run(
    "component.set",
    { file, entity: "east/panel", component: "Collider3D", fields: { filter: "actor", hz: 0.25 } },
    actor,
  );
  expect(world.get(id("east/panel"), Collider3D)).toMatchObject({ filter: 32768, hz: 0.25 });
  expect(world.get(id("west/panel"), Collider3D)).toMatchObject({
    filter: 32769,
    hz: Math.fround(0.1),
    friction: 0.5,
  });
  session.undo(actor);
  expect(serializeDocument(session.documents.get(file)!, file, registry)).toBe(original);
  expect(world.stateHash()).toBe(before);
});

test("a bad occurrence or inherited assembly rejects the whole batch before publishing", () => {
  const session = open();
  const before = session.documents;
  let notifications = 0;
  session.subscribe(() => notifications++);
  const initial = {
    name: "component.set",
    input: { file, entity: "east/frame", component: "Transform3D", fields: { x: 1 } },
  };
  for (const [entity, component, fields, error] of [
    [
      "east/hinge",
      "JointBodyB3D",
      { target: "east/frame" },
      /east.*overrides.*hinge.*JointBodyB3D.*target.*distinct/,
    ],
    ["east/hinge", "JointBodyB3D", { target: "east/art" }, /hinge.*JointBodyB3D.*RigidBody3D/],
    ["west/hinge", "Joint3D", { axisY: 0 }, /west.*hinge.*Joint3D.*axis.*nonzero/],
    ["west/hinge", "Joint3D", { limited: true, min: 2, max: 1 }, /Joint3D.*max/],
    ["west/panel", "Collider3D", { hx: 0 }, /west.*panel.*Collider3D.*hx/],
    ["west/panel", "Collider3D", { shape: "capsule", radius: 0 }, /Collider3D.*radius/],
    [
      "west/panel",
      "Collider3D",
      { shape: "heightfield", geometry: "terrain" },
      /Collider3D.*fixed/,
    ],
    ["west/panel", "Collider3D", { shape: "hull", geometry: "terrain" }, /Collider3D.*geometry/],
    ["west/panel", "Collider3D", { qw: 0 }, /Collider3D.*quaternion/],
    ["west/panel", "Velocity3D", { sleeping: false }, /sleeping/],
    ["west/panel", "Transform3D", { scaleX: 2 }, /west.*panel.*Transform3D.*scaleX/],
  ] as const) {
    expect(() =>
      session.runBatch(
        [initial, { name: "component.set", input: { file, entity, component, fields } }],
        actor,
      ),
    ).toThrow(error);
  }
  try {
    session.run(
      "component.set",
      {
        file,
        entity: "west/panel",
        component: "Collider3D",
        fields: { shape: "hull", geometry: "unknown" },
      },
      actor,
    );
    throw new Error("accepted unknown geometry");
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    expect(error.issues[0]).toMatchObject({
      file,
      path: "/entities/west/overrides/panel/Collider3D/geometry",
      message: expect.stringContaining("unknown"),
    });
  }
  expect(() =>
    session.run(
      "component.remove",
      { file: "door.prefab", entity: "panel", component: "RigidBody3D" },
      actor,
    ),
  ).toThrow(/Collider3D.*RigidBody3D/);
  expect(() =>
    session.run(
      "entity.reparent",
      { file: "door.prefab", entity: "frame", parent: "panel" },
      actor,
    ),
  ).toThrow(/nested body/);
  expect(session.documents).toBe(before);
  expect(notifications).toBe(0);
});

test("schema and document validation agree on writable fields and collision catalogs", () => {
  const schema = JSON.parse(generateJsonSchema("scene", registry));
  expect(schema.$defs["full.Velocity3D"].properties).not.toHaveProperty("sleeping");
  expect(schema.$defs["full.Collider3D"].properties.geometry.enum).toEqual([
    "",
    "handle",
    "terrain",
  ]);
  expect(() =>
    parseDocument(
      JSON.stringify({ entities: { actor: { Velocity3D: { sleeping: true } } } }),
      file,
      registry,
    ),
  ).toThrow(/actor.*Velocity3D.*sleeping.*system-owned/);
  expect(() =>
    new ComponentRegistry({ names: { physics3d: { world: 0, invalid: 16 } } }).use(
      transforms,
      physics3dAuthoring(geometry),
    ),
  ).toThrow(/Collider3D.*16 bits.*invalid/);
  for (const [entity, reason] of [
    [{ Collider3D: {} }, /Collider3D.*RigidBody3D/],
    [{ RigidBody3D: {}, Transform3D: {}, Collider3D: { density: 0 } }, /positive density/],
    [
      { RigidBody3D: { type: "fixed" }, Transform3D: {}, Collider3D: { shape: "hull" } },
      /geometry/,
    ],
    [
      {
        RigidBody3D: { type: "kinematic" },
        Transform3D: {},
        Collider3D: {},
        CharacterController3D: {},
      },
      /solid capsule/,
    ],
    [
      {
        RigidBody3D: { type: "kinematic" },
        Transform3D: {},
        Collider3D: { shape: "capsule" },
        CharacterController3D: { skin: 0 },
      },
      /skin/,
    ],
    [{ Joint3D: {} }, /JointBodyA3D/],
  ] as const) {
    const doc = parseDocument(JSON.stringify({ entities: { bad: entity } }), file, registry);
    expect(() => buildScene(file, { registry, documents: new Map([[file, doc]]) })).toThrow(reason);
  }
});

test("a runtime override cannot queue a prefab with authored sleep state", () => {
  const session = open();
  const { world } = instantiate(session);
  const door = compilePrefab("door.prefab", {
    registry,
    documents: session.documents,
    resolveAsset: () => 0,
  });
  const before = world.stateHash();
  expect(() => spawnPrefab({ world }, door, { panel: { Velocity3D: { sleeping: true } } })).toThrow(
    /panel.*Velocity3D.sleeping.*system-owned/,
  );
  expect(world.commands.pendingCount).toBe(0);
  expect(world.stateHash()).toBe(before);
});

test("invalid layer names do not hide new errors elsewhere in the same scene", () => {
  const doc = parseDocument(
    JSON.stringify({
      entities: {
        ground: {
          Transform3D: {},
          RigidBody3D: { type: "fixed" },
          Collider3D: { filter: "retired" },
        },
        crate: { Transform3D: {}, RigidBody3D: {}, Collider3D: {} },
      },
    }),
    file,
    registry,
  );
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  expect(() =>
    session.run(
      "component.set",
      { file, entity: "crate", component: "Collider3D", fields: { hy: 0 } },
      actor,
    ),
  ).toThrow(/crate.*Collider3D.*hy.*positive/);
  expect(session.history).toHaveLength(0);
});

test("a prefab edit revalidates both occurrences and keeps valid overrides on refresh", () => {
  const session = open();
  const { world, view, id } = instantiate(session);
  const before = session.resolve(file);
  session.run(
    "component.set",
    {
      file: "door.prefab",
      entity: "panel",
      component: "Collider3D",
      fields: { hx: 0.7, friction: 0.25 },
    },
    actor,
  );
  const after = session.resolve(file);
  patchScene(world, view, compileChanges(before, after, { registry, resolveAsset: () => 0 }));
  for (const occurrence of ["east", "west"]) {
    expect(world.get(id(occurrence + "/panel"), Collider3D).hx).toBe(Math.fround(0.7));
    expect(world.getTarget(id(occurrence + "/hinge"), JointBodyB3D)).toBe(
      id(occurrence + "/panel"),
    );
  }
  expect(world.get(id("east/panel"), Collider3D).friction).toBe(0.75);
  expect(world.get(id("west/panel"), Collider3D).friction).toBe(0.25);
});

test("a timeline cannot write a dynamic body pose or published sleep state", () => {
  const { world, view, id } = instantiate(open());
  const adapter = createEntityTimelineAdapter({
    world,
    targets: view,
    components: [Transform3D, RigidBody3D, Velocity3D, Collider3D],
  });
  const context = { timeline: "gate", time: 1, scrub: true, valueType: "number" as const };
  const track = { kind: "entity", id: "west/panel", property: "Transform3D.x" };
  adapter.beginApply();
  adapter.apply({ ...track, property: "Collider3D.friction" }, 0.8, context);
  adapter.apply({ ...track, id: "east/frame" }, 5, context);
  expect(() => adapter.apply(track, 2, context)).toThrow(/west.*panel.*Transform3D.x.*teleport/);
  adapter.reset();
  expect(world.get(id("west/panel"), Collider3D).friction).toBe(0.5);
  expect(world.get(id("east/frame"), Transform3D).x).toBe(0);
  expect(() => adapter.apply({ ...track, property: "Velocity3D.sleeping" }, true, context)).toThrow(
    /system-owned/,
  );
});
