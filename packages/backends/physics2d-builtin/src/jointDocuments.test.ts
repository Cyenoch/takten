import { expect, test } from "bun:test";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Joint2D,
  JointA,
  JointB,
  JointKind,
  addJoint,
  physics2dPlugin,
  type JointOptions,
} from "@takten/physics2d";
import { authoring } from "@takten/physics2d/authoring";
import {
  ComponentRegistry,
  buildScene,
  compileScene,
  enterScene,
  parseDocument,
  provideScenes,
  requestScene,
  resolveDocument,
  scenesPlugin,
  type SceneInstance,
} from "@takten/scene";
import { authoring as sceneAuthoring } from "@takten/scene/authoring";
import { Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";

import { builtinPhysics2d } from "./index";

const names = { physics: ["world"] };
const registry = new ComponentRegistry({ names }).use(
  sceneAuthoring,
  transformAuthoring,
  authoring,
);
const ROOM = "room.scene";
const EMPTY = "empty.scene";

const documentsOf = (entities: object, prefab?: object) =>
  new Map(
    Object.entries({
      [ROOM]: { entities },
      [EMPTY]: { entities: {} },
      ...(prefab && { "door.prefab": prefab }),
    }).map(([file, raw]) => [file, parseDocument(JSON.stringify(raw), file, registry)]),
  );

function load(entities: object, prefab?: object): { app: App; instance: SceneInstance } {
  const app = buildTestApp(
    createApp({ stepRate: 60, deterministic: true, maxEntities: 64 })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: builtinPhysics2d() })),
  );
  const documents = documentsOf(entities, prefab);
  const scene = compileScene(ROOM, { documents, registry, resolveAsset: () => 0 });
  expect(scene.diagnostics).toEqual([]);
  const scenes = [ROOM, EMPTY].map((file) => buildScene(file, { documents, registry }));
  provideScenes(app, scenes, { resolveAsset: () => 0, names });
  return { app, instance: enterScene(app.world, ROOM) };
}

const frame = { Transform2D: { x: 100, y: 50 }, Collider2D: { halfWidth: 2, halfHeight: 2 } };
const door = {
  Transform2D: { x: 130, y: 50 },
  Collider2D: { halfWidth: 20, halfHeight: 3 },
  RigidBody2D: {},
  Velocity2D: {},
};
const place = ({ app, instance }: ReturnType<typeof load>, id: string) =>
  app.world.get(instance.entities.get(id)!, Transform2D);

test("a joint in a scene moves its bodies exactly as the same joint made in code", () => {
  const kinds: readonly [component: object, options: Partial<JointOptions>][] = [
    [{ kind: "revolute", anchorAX: -30 }, { kind: JointKind.Revolute }],
    [
      { kind: "distance", length: 30, hertz: 2, damping: 0.1 },
      { kind: JointKind.Distance, x: 130, endX: 100, hertz: 2, damping: 0.1 },
    ],
  ];
  for (const [component, options] of kinds) {
    for (const toWorld of [false, true]) {
      const anchorB = toWorld ? { anchorBX: 100, anchorBY: 50 } : {};
      const written = load({
        door,
        frame,
        hinge: {
          Joint2D: { ...component, ...anchorB },
          JointA: { target: "door" },
          ...(!toWorld && { JointB: { target: "frame" } }),
        },
      });
      const coded = load({ door, frame });
      const [a, b] = ["door", "frame"].map((id) => coded.instance.entities.get(id)!);
      addJoint(coded.app.world, a!, toWorld ? null : b!, {
        kind: JointKind.Revolute,
        x: 100,
        y: 50,
        ...options,
      });
      const before = place(written, "door");
      for (let step = 0; step < 120; step++) {
        written.app.step();
        coded.app.step();
        expect(place(written, "door")).toEqual(place(coded, "door"));
      }
      expect(place(written, "door")).not.toEqual(before);
      expect(
        Math.hypot(place(written, "door").x - 100, place(written, "door").y - 50),
      ).toBeLessThan(60);
    }
  }
});

test("a prefab with a joint inside works twice, each with its own bodies", () => {
  const prefab = {
    root: "frame",
    entities: {
      frame: { Transform2D: {}, Collider2D: { halfWidth: 2, halfHeight: 2 } },
      door: { ...door, parent: "frame", Transform2D: { x: 30 } },
      hinge: {
        parent: "frame",
        Joint2D: { anchorAX: -30 },
        JointA: { target: "door" },
        JointB: { target: "frame" },
      },
    },
  };
  const at = (x: number) => ({ prefab: "door", overrides: { frame: { Transform2D: { x } } } });
  const game = load({ left: at(0), right: at(500) }, prefab);
  const { world } = game.app;
  const id = (name: string) => game.instance.entities.get(name)!;
  for (const name of ["left", "right"]) {
    expect(world.getTarget(id(`${name}/hinge`), JointA)).toBe(id(`${name}/door`));
    expect(world.getTarget(id(`${name}/hinge`), JointB)).toBe(id(`${name}/frame`));
  }
  game.app.stepN(60);
  // Doors swing down around their own frame.
  for (const name of ["left/door", "right/door"]) {
    const { x, y } = place(game, name);
    expect(Math.hypot(x, y)).toBeCloseTo(30, 0);
    expect(y).not.toBeCloseTo(0, 0);
  }

  // One of them goes: its joint does too, and the other one still holds.
  world.destroyImmediate(id("left/door"));
  expect(world.query(Joint2D).count()).toBe(1);
  game.app.stepN(60);
  expect(Math.hypot(place(game, "right/door").x, place(game, "right/door").y)).toBeCloseTo(30, 0);
});

test("after a scene switch no joint leads to a body that went, and a kept one still holds", () => {
  const { app, instance } = load({
    ceiling: frame,
    lamp: { ...door, KeepOnSceneSwitch: {} },
    chain: {
      Joint2D: { anchorAX: -30 },
      JointA: { target: "lamp" },
      JointB: { target: "ceiling" },
    },
    // Without a transform it would go as a part of the scene, so it is below what it holds.
    pin: { parent: "lamp", Joint2D: { anchorBX: 130, anchorBY: 50 }, JointA: { target: "lamp" } },
  });
  const { world } = app;
  const id = (name: string) => instance.entities.get(name)!;
  app.stepN(10);
  requestScene(world, EMPTY);
  app.step();
  expect(["ceiling", "chain", "lamp", "pin"].map((name) => world.isAlive(id(name)))).toEqual([
    false,
    false,
    true,
    true,
  ]);
  expect(world.getTarget(id("pin"), JointA)).toBe(id("lamp"));
  app.stepN(60);
  const { x, y } = place({ app, instance }, "lamp");
  expect(Math.hypot(x - 130, y - 50)).toBeLessThan(1);
});

test("a joint without its first body is an error when the scene is checked", () => {
  const errors = (hinge: object) =>
    resolveDocument(documentsOf({ door, hinge }), registry, ROOM).diagnostics.map(
      (d) => d.severity,
    );
  expect(errors({ Joint2D: {}, JointA: { target: "door" } })).toEqual([]);
  expect(errors({ Joint2D: {} })).toEqual(["error"]);
  expect(errors({ Joint2D: {}, JointA: {} })).toEqual(["error"]);
  expect(errors({ Joint2D: {}, JointA: { target: "door" }, JointB: { target: "gone" } })).toEqual([
    "error",
  ]);
});
