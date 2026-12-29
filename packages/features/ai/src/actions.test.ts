import { expect, test } from "bun:test";

import { bool, defineComponent, type EntityId } from "@takten/ecs";
import {
  ANIMATION_DATA_VERSION,
  AnimationPlayer,
  Animations,
  animationPlugin,
  playOneShot,
} from "@takten/animation";
import { clipBuilder, compileClip } from "@takten/animation/documents";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  gridNavigation,
  meshNavigation,
  NAV_IDLE,
  NavAgent,
  NavLink,
  NavigationGrid,
  NavigationMesh,
  navigationPlugin,
} from "@takten/navigation";
import { pathPlugin, Paths } from "@takten/path";
import { Collider2D, physics2dPlugin, ShapeKind } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { ComponentRegistry } from "@takten/scene";
import { spritePlugin } from "@takten/sprite";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import { playClip } from "./animation";
import {
  Ai,
  AiAgent,
  aiPlugin,
  defineBrain,
  lastSeen,
  perceptionPlugin,
  priority,
  repeat,
  Senses,
  sequence,
  walkTo,
  type NodeDoc,
  type Point,
} from "./index";
import { patrolPath } from "./path";

const Bite = defineComponent("Bite", { open: bool(false) });

const guard = defineBrain({
  name: "guard",
  board: { home: { x: 25, y: 25 }, bites: 0 },
  actions: {
    patrol: patrolPath(({ app }) =>
      app.get(Paths).define({
        points: [
          { x: 25, y: 25 },
          { x: 185, y: 25 },
        ],
      }),
    ),
    chase: walkTo(lastSeen),
    goHome: walkTo<{ home: Point }>(({ board }) => board.get("home")),
    play: playClip(),
    count: {
      tick({ board }) {
        board.set("bites", board.get("bites") + 1);
        return "success";
      },
    },
  },
  checks: { knows: { test: ({ world, entity }) => world.getField(entity, Senses, "known") } },
});
const { act } = guard;

const there = act("patrol");
const thereAndBack = repeat(0, sequence(there, act("patrol", { reverse: true })));
const attack = sequence(act("chase", { reach: 20 }), act("play", { clip: "bite" }), act("count"));

/** 40 x 40 cells of 10; `wall` is a column without a gap. The guard thinks every 6 steps. */
function setup(root: NodeDoc, { wall = -1 } = {}) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, seed: 3 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use({ name: "bite", build: (b) => void b.component(Bite) })
      .use(animationPlugin())
      .use(pathPlugin())
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(
        navigationPlugin({
          backend: gridNavigation({
            cols: 40,
            rows: 40,
            cellSize: 10,
            areaOf: (col) => col !== wall,
          }),
        }),
      )
      .use(perceptionPlugin())
      .use(aiPlugin({ brains: [guard] })),
  );
  const { world } = app;
  const clip = clipBuilder({ components: [Bite], events: [] });
  // 0.25 s: it ends between two thoughts.
  const bite = clip({ tracks: { "Bite.open": { keys: { 0: true, 0.25: false } } } });
  const registry = new ComponentRegistry().register(Bite);
  app.get(Animations).defineClip("bite", compileClip(bite, "bite", { registry, events: [] }));
  const ai = app.get(Ai);
  const e = world.spawn();
  addTransform(world, e, { x: 25, y: 25 });
  world.add(e, NavAgent, { speed: 100, radius: 4 });
  world.add(e, Senses, { sightAngle: Math.PI, sightRange: 120 });
  world.add(e, Bite);
  world.add(e, AnimationPlayer);
  world.add(e, AiAgent, { tree: ai.define("test", guard, root) });
  const x = () => world.getField(e, Transform2D, "x");
  const thief = (atX: number, atY: number): EntityId => {
    const t = world.spawn();
    addTransform(world, t, { x: atX, y: atY });
    world.add(t, Collider2D, { shape: ShapeKind.Circle, radius: 5, layer: 2 });
    return t;
  };
  return { app, world, ai, e, x, thief };
}

test("a guard patrols there and back, walks to whom it sees, plays its whole attack, and replays the same", () => {
  const { app, world, ai, e, x, thief } = setup(
    priority(guard.guard("knows", attack), thereAndBack),
  );
  const walked: number[] = [];
  for (let i = 0; i < 240; i++) {
    app.step();
    walked.push(x());
  }
  // 160 units at 100 a second: it was at both ends, and stood still nowhere else.
  expect(Math.max(...walked)).toBeCloseTo(185, 5);
  const stood = walked.slice(1).filter((at, i) => at === walked[i]);
  expect(new Set(stood.map(Math.round))).toEqual(new Set([185, 25]));

  const there = thief(100, 110);
  const steps = (n: number) =>
    Array.from({ length: n }, () => {
      app.step();
      return app.world.stateHash();
    });
  steps(50);
  const bites = () => ai.board(e, guard).get("bites");
  expect(bites()).toBe(0);
  const snapshot = world.snapshot();
  const rest = steps(80);
  expect(bites()).toBeGreaterThan(0);
  expect(Math.hypot(x() - 100, world.getField(e, Transform2D, "y") - 110)).toBeLessThan(21);
  world.restore(snapshot);
  expect(steps(80)).toEqual(rest);
  // The attack takes its time: 15 steps and at most two thoughts.
  const before = bites();
  steps(60);
  expect(bites() - before).toBeGreaterThanOrEqual(2);
  expect(bites() - before).toBeLessThanOrEqual(4);
  world.destroyImmediate(there);
});

test("a walk that replaces another one is not stopped by it, and an interrupted one stands still", () => {
  const { app, world, x, thief } = setup(priority(guard.guard("knows", act("chase")), there));
  app.stepN(30);
  const at = thief(x() + 100, 25);
  const positions: number[] = [];
  for (let i = 0; i < 40; i++) {
    app.step();
    positions.push(x());
  }
  // Not a step without moving, also where the chase takes over.
  expect(positions.slice(1).every((p, i) => p > (positions[i] as number))).toBe(true);
  world.destroyImmediate(at);

  const other = setup(priority(guard.guard("knows", act("play", { clip: "bite" })), there));
  other.app.stepN(30);
  other.thief(other.x() + 100, 25);
  other.app.stepN(8);
  const stood = other.x();
  other.app.stepN(5);
  expect(other.x()).toBe(stood);
});

test("a walk to where there is no way goes as close as it can and then fails", () => {
  const { app, world, ai, e, x } = setup(
    sequence({ type: "invert", child: act("goHome") }, act("count")),
    { wall: 10 },
  );
  app.step();
  ai.board(e, guard).set("home", { x: 305, y: 25 });
  app.stepN(20);
  expect(ai.board(e, guard).get("bites")).toBe(0);
  app.stepN(60);
  expect(ai.board(e, guard).get("bites")).toBeGreaterThan(0);
  expect(x()).toBeGreaterThan(80);
  expect(x()).toBeLessThan(100);
  expect(world.getField(e, NavAgent, "vx")).toBe(0);
});

for (const mode of ["grid", "mesh"]) {
  test(mode + ": walkTo waits for a detour when an edit cuts off a partial path", () => {
    const walker = defineBrain({
      name: "walker",
      board: {},
      checks: {},
      actions: { go: walkTo(() => ({ x: 95, y: 5 })) },
    });
    const polygons = [{ points: [0, 0, 100, 0, 100, 20, 0, 20] }];
    const backend =
      mode === "grid"
        ? gridNavigation({ cols: 10, rows: 2, cellSize: 10, areaOf: (x) => x !== 8 })
        : meshNavigation({ source: { polygons, holes: [[80, 0, 90, 0, 90, 20, 80, 20]] } });
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(navigationPlugin({ backend, searchBudget: 1 }))
        .use(aiPlugin({ brains: [walker] })),
    );
    const { world } = app;
    const ai = app.get(Ai);
    const e = world.spawn();
    addTransform(world, e, { x: 5, y: 5 });
    world.add(e, NavAgent, { speed: 120 });
    world.add(e, AiAgent, { tree: ai.define("detour", walker, walker.act("go")), every: 1 });
    const x = () => world.getField(e, Transform2D, "x");
    for (let i = 0; i < 60 && x() === 5; i++) app.step();
    expect(x()).toBeGreaterThan(5);
    const mesh = app.tryGet(NavigationMesh);
    if (mesh) {
      mesh.bake({
        polygons,
        holes: [
          [30, 0, 50, 0, 50, 10, 30, 10],
          [80, 10, 90, 10, 90, 20, 80, 20],
        ],
      });
    } else {
      app.get(NavigationGrid).grid.fill((x, y) => (y === 0 ? x !== 3 && x !== 4 : x !== 8));
    }
    const log = ai.watch(e);
    app.stepN(120);
    expect(log.thoughts.some(({ nodes }) => nodes[0]?.result === "failure")).toBe(false);
    expect(x()).toBe(95);
  });
}

test("a clip on top of a state machine goes on beside a flinch, and fails when others take its place", () => {
  const bitesAfter = (flinches: number) => {
    const { app, world, ai, e } = setup(sequence(act("play", { clip: "bite" }), act("count")));
    world.remove(e, AnimationPlayer);
    app.stepN(8);
    for (let i = 0; i < flinches; i++) {
      const data = { version: ANIMATION_DATA_VERSION, kind: "clip", length: 2 } as const;
      const flinch = app.get(Animations).defineClip(`flinch${i}`, data);
      playOneShot(app, e, flinch, { priority: 1 });
    }
    app.stepN(40);
    return ai.board(e, guard).get("bites");
  };
  expect(bitesAfter(1)).toBeGreaterThan(0);
  expect(bitesAfter(3)).toBe(0);
});

test("walkTo reaches a point on its requested floor before accepting the arrival radius", () => {
  const walker = defineBrain({
    name: "porter",
    board: {},
    checks: {},
    actions: { go: walkTo(() => ({ x: 5, y: 5, floor: 1 })) },
  });
  const app = buildTestApp(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        navigationPlugin({
          backend: gridNavigation({ cols: 5, rows: 1, floors: 2, cellSize: 10 }),
        }),
      )
      .use(aiPlugin({ brains: [walker] })),
  );
  const { world } = app;
  const e = world.spawn();
  addTransform(world, e, { x: 5, y: 5 });
  world.add(e, NavAgent, { speed: 120 });
  world.add(world.spawn(), NavLink, { startX: 35, startY: 5, endX: 35, endY: 5, endFloor: 1 });
  const tree = app.get(Ai).define("delivery", walker, walker.act("go", { reach: 4 }));
  world.add(e, AiAgent, { tree, every: 1 });
  app.stepN(40);
  expect(world.getField(e, NavAgent, "floor")).toBe(1);
  expect(world.getField(e, Transform2D, "x")).toBeLessThanOrEqual(9);

  app.get(NavigationGrid).grid.reset({ cols: 5, rows: 1, cellSize: 10 });
  app.step();
  expect(app.get(Ai).explain(e)[0]?.result).toBe("failure");
  expect(world.getField(e, NavAgent, "status")).toBe(NAV_IDLE);
});
