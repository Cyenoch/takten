import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { closestOnSegment, polygonArea, sampleCurve2d } from "@takten/math";
import { EditSession, parseData, type DataRoot } from "@takten/commands";
import { meshNavigation, Navigation, navigationPlugin } from "@takten/navigation";
import {
  Physics2D,
  physics2dPlugin,
  Collider2D,
  circle,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { ComponentRegistry } from "@takten/scene";
import { Mesh2D, shapesPlugin } from "@takten/shapes";
import { addTransform, ChildOf, Transform2D, transformPlugin } from "@takten/transform";

import { backendOf } from "../../../backends/physics2d-rapier/src/backend";
import { newInstance } from "../../../backends/physics2d-rapier/src/testing/instances";
import { pathKind } from "./authoring";
import { Paths, PathTerrain2D, pathPlugin, pathTerrainPlugin, type PathDef } from "./index";

const hill: PathDef = {
  points: [
    { x: 0, y: 80, out: { x: 100, y: -120 } },
    { x: 260, y: 32, in: { x: -110, y: 50 } },
    { x: 600, y: 32 },
  ],
  terrain: { kind: "hill", baseY: 150, width: 6, repeat: 24 },
};

const setup = () =>
  buildTestApp(
    createApp({ rollback: true }).use(assetsPlugin).use(transformPlugin).use(pathPlugin()),
  ).get(Paths);

test.each(["Box2D", "Rapier"])(
  "%s: edited surfaces, clearance and a landing survive restore",
  (backend) => {
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(assetsPlugin)
        .use(transformPlugin)
        .use(pathPlugin())
        .use(shapesPlugin())
        .use(
          physics2dPlugin({
            backend: backend === "Box2D" ? box2dForTests() : backendOf(newInstance()),
            settings: { gravityY: 600 },
          }),
        )
        .use(navigationPlugin({ backend: meshNavigation({ agentRadii: [0, 4] }) }))
        .use(pathTerrainPlugin),
    );
    const { world } = app;
    const paths = app.get(Paths);
    const nav = app.get(Navigation);
    const physics = app.get(Physics2D);
    const file = "hill.path.json";
    const owner = world.spawn();
    addTransform(world, owner);
    world.add(owner, PathTerrain2D, { path: paths.replacePath(file, hill) });
    const road = world.spawn();
    addTransform(world, road, { y: -100 });
    world.add(road, PathTerrain2D, {
      path: paths.define({
        points: [
          { x: 0, y: 0 },
          { x: 600, y: 0 },
        ],
        terrain: { kind: "road", width: 24 },
      }),
    });
    app.step();
    expect(world.query(Mesh2D).count()).toBe(3);
    expect(nav.findPath(10, -100, 590, -100, { radius: 4 })).not.toBeNull();
    expect(nav.findPath(10, -89, 590, -89, { radius: 4 })).toBeNull();
    const probe = () => physics.raycast(512, -10, 512, 160);
    expect(probe()?.ny).toBeCloseTo(-1, 3);
    expect(probe()?.y).toBeCloseTo(32, 2);
    paths.replacePath(file, {
      ...hill,
      points: [
        { x: 0, y: 80 },
        { x: 511, y: 46 },
        { x: 600, y: 46 },
      ],
    });
    app.step();
    expect(probe()?.y).toBeCloseTo(46, 2);
    const actor = world.spawn();
    addTransform(world, actor, { x: 512, y: 0 });
    world.add(actor, Collider2D, { ...circle(6), friction: 0 });
    world.add(actor, RigidBody2D, { fixedRotation: true });
    world.add(actor, Velocity2D, {});
    const before = world.snapshot();
    const land = () => {
      app.stepN(60);
      expect(world.getField(actor, Transform2D, "y")).toBeCloseTo(40, 0);
      return world.stateHash();
    };
    const expected = land();
    world.restore(before);
    expect(land()).toBe(expected);
    world.setField(road, Transform2D, "y", -150);
    app.step();
    expect(nav.findPath(10, -100, 590, -100)).toBeNull();
    expect(nav.findPath(10, -150, 590, -150)).not.toBeNull();
    world.restore(before);
    world.setField(road, PathTerrain2D, "path", 0);
    paths.removePath(file);
    app.step();
    expect(world.query(Mesh2D).count()).toBe(0);
    expect(physics.raycast(540, -10, 540, 160)).toBeNull();
    paths.replacePath(file, hill);
    app.step();
    expect(world.query(Mesh2D).count()).toBe(2);
    world.remove(owner, PathTerrain2D);
    expect(world.query(Mesh2D).count()).toBe(0);
    world.destroyImmediate(owner);
    world.destroyImmediate(road);
    app.step();
    expect(world.query(Mesh2D).count()).toBe(0);
    expect(nav.findPath(10, -100, 590, -100)).toBeNull();
  },
);

test("a concurrent path edit rejects stale geometry and undo restores all baked outputs", () => {
  const file = "hill.path.json";
  const session = new EditSession({
    registry: new ComponentRegistry(),
    documents: new Map(),
    kinds: [pathKind],
    data: new Map([[file, parseData(pathKind, JSON.stringify(hill), file)]]),
  });
  const paths = setup();
  const reload = () =>
    paths.terrain(
      paths.replacePath(file, JSON.parse(pathKind.serialize(session.data.get(file) as DataRoot))),
    );
  const initial = reload();
  const pending = session.prepareRun(
    "data.set",
    { file, path: ["points", "1", "x"], value: 512 },
    "agent:1",
  )!;
  session.run("data.set", { file, path: ["points", "1", "x"], value: 514 }, "user:me");
  expect(() => pending.commit(new Map())).toThrow(/session changed/);
  expect(reload()?.contour).toContain(514);
  session.undo("user:me");
  expect(reload()).toEqual(initial);
});

test("the visible hill, physical surface and navigation use a quarter-unit contour", () => {
  const paths = setup();
  const id = paths.define(hill);
  const surface = paths.terrain(id)!;
  const curve = paths.curve(id);
  const sample = { x: 0, y: 0, tangentX: 0, tangentY: 0 };
  const projected = { x: 0, y: 0 };
  const { contour } = surface;
  for (let i = 0; i <= 1000; i++) {
    const { x, y } = sampleCurve2d(curve, (curve.length * i) / 1000, sample);
    let distance = Infinity;
    for (let j = 2; j < contour.length; j += 2) {
      distance = Math.min(
        distance,
        closestOnSegment(
          projected,
          x,
          y,
          contour[j - 2]!,
          contour[j - 1]!,
          contour[j]!,
          contour[j + 1]!,
        ),
      );
    }
    expect(distance).toBeLessThanOrEqual(0.25);
  }
  expect(surface.fill.positions.slice(0, contour.length)).toEqual([...contour]);
  expect(surface.navigation.holes).toEqual([surface.fill.positions]);
  expect(surface.colliders.length).toBeGreaterThan(1);
});

test("a road follows both widths and a closed bank keeps its solid side under reversed winding", () => {
  const paths = setup();
  const points = [
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
  ];
  const road = paths.terrain(
    paths.define({
      points,
      terrain: { kind: "road", width: 10, endWidth: 20, cap: "round", joint: "bevel" },
    }),
  )!;
  expect(road.navigation.polygons[0]?.points).toEqual(road.contour);
  expect(road.contour).toContain(-5);
  expect(road.contour).toContain(110);
  for (const vertices of [points, [...points].reverse()]) {
    const bank = paths.terrain(
      paths.define({ points: vertices, closed: true, terrain: { kind: "bank", width: 2 } }),
    )!;
    expect(polygonArea(bank.contour)).toBe(5000);
    expect(bank.navigation.holes).toEqual([bank.contour]);
  }
});

test("invalid replacement keeps all outputs of the accepted path", () => {
  const paths = setup();
  const file = "hill.path.json";
  const id = paths.replacePath(file, hill);
  const accepted = paths.terrain(id);
  expect(() => paths.replacePath(file, { ...hill, terrain: { kind: "road", width: 0 } })).toThrow(
    /width/,
  );
  expect(() =>
    paths.replacePath(file, {
      points: [
        { x: 0, y: 0 },
        { x: 90, y: 90 },
        { x: 0, y: 90 },
        { x: 90, y: 0 },
      ],
      closed: true,
      terrain: { kind: "bank", width: 3 },
    }),
  ).toThrow(/segment/);
  expect(paths.terrain(id)).toBe(accepted);
});

test("negative scale and rotation by pi have distinct physical frames", () => {
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(pathPlugin())
      .use(shapesPlugin())
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use(pathTerrainPlugin),
  );
  const { world } = app;
  const parent = world.spawn();
  addTransform(world, parent, { rotation: Math.PI });
  const child = world.spawn();
  addTransform(world, child);
  world.relate(child, ChildOf, parent);
  world.add(child, PathTerrain2D, { path: app.get(Paths).define(hill) });
  app.step();
  expect(app.get(Physics2D).raycast(-512, 0, -512, -80)?.y).toBeCloseTo(-32, 2);
  world.set(parent, Transform2D, { rotation: 0, scaleX: -1, scaleY: -1 });
  expect(() => app.step()).toThrow(/unit scale/);
});

test("terrain strips keep the same UV at a shared miter", () => {
  const paths = setup();
  for (const kind of ["hill", "road", "bank"] as const) {
    const points = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ];
    if (kind === "hill") points.push({ x: 150, y: 100 });
    if (kind === "bank") points.push({ x: 0, y: 100 });
    const terrain = paths.terrain(
      paths.define({
        points,
        closed: kind === "bank",
        terrain: kind === "hill" ? { kind, width: 16, baseY: 130 } : { kind, width: 16 },
      }),
    )!;
    const mesh = terrain.edge ?? terrain.fill;
    const u = new Set<number>();
    for (let i = 0; i < mesh.positions.length; i += 2) {
      if (mesh.positions[i] === 92 && mesh.positions[i + 1] === 8) u.add(mesh.uvs![i]!);
    }
    expect(u.size).toBe(1);
  }
});

test("round caps stay within the quarter-unit limit at large widths", () => {
  const paths = setup();
  const { contour } = paths.terrain(
    paths.define({
      points: [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
      ],
      terrain: { kind: "road", width: 128, cap: "round" },
    }),
  )!;
  for (let i = 0; i < contour.length - 2; i += 2) {
    if (contour[i]! < 200 || contour[i + 2]! < 200) continue;
    const x = (contour[i]! + contour[i + 2]!) / 2 - 200;
    const y = (contour[i + 1]! + contour[i + 3]!) / 2;
    expect(64 - Math.sqrt(x * x + y * y)).toBeLessThanOrEqual(0.25);
  }
});

test("an offset strip that folds onto itself cannot replace a valid bank", () => {
  const paths = setup();
  const bank: PathDef = {
    points: [
      { x: 0, y: 0 },
      { x: 120, y: 0 },
      { x: 120, y: 10 },
      { x: 0, y: 10 },
    ],
    closed: true,
    terrain: { kind: "bank", width: 4 },
  };
  const id = paths.replacePath("water", bank);
  const accepted = paths.terrain(id);
  expect(() =>
    paths.replacePath("water", { ...bank, terrain: { kind: "bank", width: 32 } }),
  ).toThrow(/overlap/);
  expect(paths.terrain(id)).toBe(accepted);
});
