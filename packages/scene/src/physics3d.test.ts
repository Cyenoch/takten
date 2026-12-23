import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { createWorld } from "@takten/ecs";
import {
  Collider3D,
  JointBodyA3D,
  RigidBody3D,
  geometryCatalog3D,
  physics3dPlugin,
} from "../../features/physics3d/src/index";
import { physics3dAuthoring } from "../../features/physics3d/src/authoring";
import { rapierPhysics3d } from "../../backends/physics3d-rapier/src/index";
import { headlessPlatform } from "@takten/platform/headless";
import { ChildOf, Transform3D, addTransform3D, transformPlugin } from "@takten/transform";
import { authoring as transforms } from "@takten/transform/authoring";
import { Effect } from "effect";
import { ComponentRegistry, buildScene, compilePrefab, parseDocument } from "./index";
import {
  currentScene,
  defineScene,
  enterScene,
  loadPrefab,
  prefabPart,
  preparePrefabSpawn,
  provideScenes,
  scenesPlugin,
  spawnPrefab,
  spawnPrefabPart,
  spawnScene,
} from "./runtime";

const geometry = geometryCatalog3D([
  { name: "wedge", kind: "hull", vertices: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
]);
const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
  transforms,
  physics3dAuthoring(geometry),
);
function options(sources: Record<string, unknown>) {
  const documents = new Map(
    Object.entries(sources).map(
      ([path, source]) => [path, parseDocument(JSON.stringify(source), path, registry)] as const,
    ),
  );
  return { documents, registry, resolveAsset: () => 0 };
}

function game(check: (app: App) => void) {
  const builder = createApp({ maxEntities: 32, deterministic: true })
    .use(transformPlugin)
    .use(scenesPlugin)
    .use(physics3dPlugin({ backend: rapierPhysics3d(), geometry }));
  return runTest(
    Effect.map(buildApp(builder), check),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

const crate = {
  root: "crate",
  entities: { crate: { Transform3D: {}, RigidBody3D: {}, Collider3D: { shape: "sphere" } } },
};

test("physics overrides fail before reserving a prefab or queuing commands", () =>
  game((app) => {
    const sphere = compilePrefab("crate.prefab", options({ "crate.prefab": crate }));
    const { world } = app;
    const before = world.stateHash();
    expect(() => {
      spawnPrefab(app, sphere, { crate: { Collider3D: { radius: 0 } } });
    }).toThrow(/crate\.prefab.*crate.*Collider3D\.radius/);
    expect(() => {
      spawnPrefab(app, sphere, { crate: { Transform3D: { scaleX: 2 } } });
    }).toThrow(/crate\.prefab.*crate.*Transform3D\.scaleX/);
    expect(() => {
      spawnPrefab(app, sphere, { crate: { RigidBody3D: { type: "unknown" } } });
    }).toThrow(/crate\.prefab.*crate.*RigidBody3D\.type/);
    expect(world.commands.pendingCount).toBe(0);
    expect(world.stateHash()).toBe(before);
    const fields = { radius: 2 };
    const valid = spawnPrefab(app, sphere, { crate: { Collider3D: fields } });
    fields.radius = 0;
    world.flush();
    app.step();
    expect(world.get(valid.root, Collider3D).radius).toBe(2);
  }));

const kit = options({
  "crate.prefab": crate,
  "kit.prefab": {
    root: "kit",
    entities: {
      kit: {},
      parcel: { parent: "kit", prefab: "crate" },
      base: { parent: "kit", Transform3D: {}, RigidBody3D: { type: "fixed" } },
      shape: { parent: "base", Collider3D: { shape: "hull", geometry: "wedge" } },
      art: { parent: "base", Transform3D: { scaleX: 3 } },
      hinge: {
        parent: "kit",
        Joint3D: { type: "revolute" },
        JointBodyA3D: { target: "base" },
        JointBodyB3D: { target: "parcel" },
      },
    },
  },
});

test("a compiled branch keeps its physics checks in a standalone preview World", () => {
  using world = createWorld({
    maxEntities: 8,
    components: [Transform3D, RigidBody3D, Collider3D],
    relations: [ChildOf],
  });
  const parts = compilePrefab("kit.prefab", kit);
  const branch = prefabPart(parts, "parcel/crate");
  expect(() => {
    spawnPrefab({ world }, branch, { "parcel/crate": { Collider3D: { density: 0 } } });
  }).toThrow(/parcel\/crate.*RigidBody3D.*density/);
  expect(world.aliveCount).toBe(0);
  expect(world.commands.pendingCount).toBe(0);
  const body = spawnPrefab({ world }, branch, {
    "parcel/crate": { Collider3D: { shape: "hull", geometry: 0 } },
  });
  world.flush();
  expect(world.get(body.root, Collider3D).shape).toBe("hull");
});

test("scene entry checks prefab overrides and rejects an orphan layout before leaving", () =>
  game((app) => {
    const { world } = app;
    const parts = compilePrefab("kit.prefab", kit);
    const sphere = prefabPart(parts, "parcel/crate");
    const active = defineScene({
      id: "active",
      layout: sphere,
      onEnter(ctx) {
        expect(() => {
          ctx.spawn(sphere, { "parcel/crate": { Collider3D: { radius: 0 } } });
        }).toThrow(/parcel\/crate.*Collider3D\.radius/);
      },
    });
    const orphan = defineScene({ id: "orphan", layout: prefabPart(parts, "shape") });
    provideScenes(app, [active, orphan]);
    const instance = enterScene(app, active);
    const before = world.stateHash();
    expect(() => {
      enterScene(app, orphan);
    }).toThrow(/shape.*Collider3D.*RigidBody3D/);
    expect(currentScene(world)).toEqual({ file: "active", switches: 1 });
    expect(world.isActive(instance.entities.get("parcel/crate")!)).toBe(true);
    expect(world.commands.pendingCount).toBe(0);
    expect(world.stateHash()).toBe(before);
  }));

test("replacing a collider counts the remaining solid children of its owner", () =>
  game((app) => {
    const { world } = app;
    const parts = compilePrefab("kit.prefab", kit);
    const owner = world.spawn();
    addTransform3D(world, owner);
    world.add(owner, RigidBody3D);
    const original = spawnPrefabPart(app, parts, "shape", undefined, owner);
    world.flush();
    const before = world.stateHash();
    const sensor = { shape: { Collider3D: { sensor: true } } };
    expect(() => {
      spawnPrefabPart(app, parts, "shape", sensor, owner, { replace: original });
    }).toThrow(/RigidBody3D.*positive density/);
    expect(world.stateHash()).toBe(before);
    expect(world.commands.pendingCount).toBe(0);
    const solid = spawnPrefabPart(app, parts, "shape", undefined, owner);
    const replacement = spawnPrefabPart(app, parts, "shape", sensor, owner, { replace: original });
    world.flush();
    app.step();
    expect(world.isAlive(original.root)).toBe(false);
    expect(world.get(solid.root, Collider3D).sensor).toBe(false);
    expect(world.get(replacement.root, Collider3D).sensor).toBe(true);
  }));

test("shipped nested parts use the plugin catalog and reject invalid replacements atomically", () =>
  game((app) => {
    const { world, components, relations } = app;
    const built = buildScene("kit.prefab", kit);
    const parts = loadPrefab(built, {
      components,
      relations,
      names: registry.nameLists,
      resolveAsset: () => 0,
    });
    const original = spawnPrefabPart(app, parts, "parcel/crate");
    world.flush();
    const before = world.stateHash();
    expect(() => {
      spawnPrefabPart(
        app,
        parts,
        "parcel/crate",
        { "parcel/crate": { Collider3D: { sensor: true } } },
        undefined,
        { replace: original },
      );
    }).toThrow(/kit\.prefab.*parcel\/crate.*RigidBody3D.*positive density/);
    expect(() => {
      spawnPrefab(app, parts, { shape: { Collider3D: { geometry: 9 } } });
    }).toThrow(/kit\.prefab.*shape.*Collider3D\.geometry/);
    expect(() => {
      spawnPrefab(app, parts, { hinge: { Joint3D: { axisY: 0 } } });
    }).toThrow(/hinge.*Joint3D\.axis/);
    expect(() => {
      spawnPrefabPart(app, parts, "shape");
    }).toThrow(/shape.*Collider3D.*RigidBody3D/);
    const detached = prefabPart(parts, "shape");
    expect(() => {
      preparePrefabSpawn(app, detached);
    }).toThrow(/shape.*Collider3D.*RigidBody3D/);
    expect(() => {
      spawnScene(world, detached);
    }).toThrow(/shape.*Collider3D.*RigidBody3D/);
    expect(world.commands.pendingCount).toBe(0);
    expect(world.isActive(original.root)).toBe(true);
    expect(world.stateHash()).toBe(before);
    const replacement = spawnPrefabPart(
      app,
      parts,
      "parcel/crate",
      { "parcel/crate": { Collider3D: { shape: "hull", geometry: 0 } } },
      undefined,
      { replace: original },
    );
    world.flush();
    app.step();
    expect(world.isAlive(original.root)).toBe(false);
    expect(world.get(replacement.root, Collider3D)).toMatchObject({ shape: "hull", geometry: 0 });
  }));

test("attachments validate pending and live owners, surviving colliders and external joint targets", () =>
  game((app) => {
    const { world } = app;
    const parts = compilePrefab("kit.prefab", kit);
    const body = spawnPrefabPart(app, parts, "parcel/crate");
    const queued = world.commands.pendingCount;
    expect(() => {
      spawnPrefabPart(app, parts, "base", undefined, body.root);
    }).toThrow(/base.*RigidBody3D.*nested/);
    expect(() => {
      spawnPrefab(app, parts, {
        hinge: { JointBodyA3D: { target: body.root }, JointBodyB3D: { target: body.root } },
      });
    }).toThrow(/hinge.*distinct/);
    expect(world.commands.pendingCount).toBe(queued);
    const child = spawnPrefabPart(app, parts, "shape", undefined, body.root);
    const attached = spawnPrefab(app, parts, {
      hinge: { JointBodyA3D: { target: body.root } },
      art: { Transform3D: { scaleX: 4 } },
    });
    world.flush();
    expect(world.getTarget(child.root, ChildOf)).toBe(body.root);
    expect(world.getTarget(attached.entities.get("hinge")!, JointBodyA3D)).toBe(body.root);
    const art = attached.entities.get("art")!;
    expect(world.get(art, Transform3D).scaleX).toBe(4);
    expect(() => {
      spawnPrefabPart(app, parts, "shape", undefined, art);
    }).toThrow(/Transform3D\.scaleX/);
    expect(() => {
      spawnPrefabPart(app, parts, "base", undefined, body.root);
    }).toThrow(/base.*RigidBody3D.*nested/);
    expect(world.commands.pendingCount).toBe(0);
    app.step();
  }));
