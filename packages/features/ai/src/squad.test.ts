import { expect, test } from "bun:test";

import { entitySlot, NULL_ENTITY, type EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { NavAgent, Navigation, NavigationGrid, NavObstacle } from "@takten/navigation";
import { DebugDraw } from "@takten/render";
import { addTransform, Transform2D } from "@takten/transform";

import { aiDebug } from "./debug";
import { brute, FIRE, Fighter, REACH, squadScene } from "../bench/squadScene";
import {
  Ai,
  AiAgent,
  aiPlugin,
  defineBrain,
  defineSquadBoard,
  priority,
  Squad,
  SquadMember,
  turn,
  wake,
  type NodeDoc,
} from "./index";

const distanceTo = (world: ReturnType<typeof squadScene>["world"], a: EntityId, b: EntityId) => {
  const from = world.get(a, Transform2D);
  const to = world.get(b, Transform2D);
  return Math.hypot(to.x - from.x, to.y - from.y);
};

test("of 20 around one target at most two attack at once, everybody gets to, and it replays the same", () => {
  const { app, world, target, members, alive, striking, turns } = squadScene(20);
  let most = 0;
  let replayed = false;
  const run = (steps: number) => {
    const trace: string[] = [];
    for (let i = 0; i < steps; i++) {
      const before = new Set(striking());
      app.step();
      const now = striking();
      most = Math.max(most, now.length, turns().length);
      // A strike starts next to the target, not where the turn was given.
      for (const e of now) {
        if (!before.has(e)) expect(distanceTo(world, e, target)).toBeLessThan(REACH + 3);
      }
      trace.push(`${world.stateHash()} ${now.map(entitySlot).join()}`);
    }
    return trace;
  };
  for (let done = 0; done < 3600;) {
    const asking = alive().filter((e) => world.getField(e, SquadMember, "asks") !== 0);
    if (!replayed && done > 600 && striking().length === 2 && asking.length > 5) {
      replayed = true;
      const snapshot = world.snapshot();
      const first = run(300);
      world.restore(snapshot);
      expect(run(300)).toEqual(first);
      done += 300;
    } else {
      run(10);
      done += 10;
    }
  }
  expect(replayed).toBe(true);
  expect(most).toBe(2);
  const strikes = members.map((e) => world.getField(e, Fighter, "strikes"));
  expect(Math.min(...strikes)).toBeGreaterThanOrEqual(1);
});

test("the turn of an attacker that dies is taken up by another one in the next step", () => {
  const { app, world, striking, turns } = squadScene(8);
  while (striking().length < 2) app.step();
  const [victim] = striking() as [EntityId];
  world.destroyImmediate(victim);
  const left = new Set(turns());
  expect(left.size).toBe(1);
  app.step();
  expect(turns()).toHaveLength(2);
  app.step();
  expect(turns()).toHaveLength(2);
});

test("places around a target beside a wall are on its side and apart from each other", () => {
  const { app, world, target, members } = squadScene(20);
  // The wall begins at x = 352.
  world.set(target, Transform2D, { x: 325, y: 300 });
  app.stepN(900);
  const places = members.flatMap((e) => {
    const { around, placeX, placeY } = world.get(e, SquadMember);
    return around === target ? [{ x: 325 + placeX, y: 300 + placeY }] : [];
  });
  expect(places.length).toBeGreaterThanOrEqual(17);
  const nav = app.get(Navigation);
  for (const [i, p] of places.entries()) {
    expect(nav.lineOfSight(325, 300, p.x, p.y, { radius: 6 })).toBe(true);
    for (const q of places.slice(i + 1)) {
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(11);
    }
  }
});

test("surround releases its place when the target or the walker loses its floor", () => {
  const { app, world, members, target } = squadScene(1, brute.act("surround"));
  const member = members[0]!;
  const grid = app.get(NavigationGrid).grid;
  const shape = { cols: 40, rows: 40, cellSize: 10 };
  world.add(target, NavAgent);
  for (const upstairs of [target, member]) {
    grid.reset({ ...shape, floors: 2 });
    world.set(upstairs, NavAgent, { floor: 1 });
    app.stepN(6);
    expect(world.getField(member, SquadMember, "around")).toBe(target);
    grid.reset(shape);
    app.stepN(6);
    expect(world.getField(member, SquadMember, "around")).toBe(NULL_ENTITY);
    world.set(upstairs, NavAgent, { floor: 0 });
  }
});

test("a squad prefers places outside of a fire, and takes those in it when the target stands in the middle", () => {
  const { app, world, members } = squadScene(8, brute.act("surround"));
  const nav = app.get(Navigation);
  const burning = () =>
    members.filter((e) => {
      const { x, y } = world.get(e, Transform2D);
      return nav.areaAt(x, y) === FIRE;
    }).length;
  const fire = world.spawn();
  // Around the side from which they come.
  addTransform(world, fire, { x: 240, y: 240 });
  world.add(fire, NavObstacle, { radius: 75, carve: true, avoid: false, area: FIRE });
  app.stepN(900);
  expect(burning()).toBe(0);
  const near = () => members.filter((e) => distanceTo(world, e, fire) < 75).length;
  expect(near()).toBe(0);
  for (const e of members) expect(world.getField(e, SquadMember, "around")).not.toBe(0);

  // The target stands in the middle of it: there is nowhere better to go.
  world.set(fire, Transform2D, { x: 300, y: 300 });
  world.set(fire, NavObstacle, { radius: 260 });
  app.stepN(600);
  expect(burning()).toBe(8);
});

test("who stands where a fire breaks out walks to the closest ground without one", () => {
  const { app, world, members } = squadScene(1, brute.act("escape"));
  const [e] = members as [EntityId];
  world.set(e, Transform2D, { x: 100, y: 300 });
  app.stepN(30);
  expect(world.get(e, Transform2D)).toMatchObject({ x: 100, y: 300 });
  const fire = world.spawn();
  addTransform(world, fire, { x: 120, y: 300 });
  world.add(fire, NavObstacle, { radius: 60, carve: true, avoid: false, area: FIRE });
  app.stepN(120);
  const { x, y } = world.get(e, Transform2D);
  expect(app.get(Navigation).areaAt(x, y)).not.toBe(FIRE);
  expect(Math.hypot(x - 100, y - 300)).toBeLessThan(70);
});

const pack = defineSquadBoard("pack", { seen: false, at: { x: 0, y: 0 } });
const wolf = defineBrain({
  name: "wolf",
  board: { hurt: false, thoughts: 0, goal: { x: 0, y: 0 } },
  squad: pack,
  actions: {
    bite: { tick: () => "running" },
    flinch: {
      tick({ board }) {
        board.set("hurt", false);
        return "success";
      },
    },
    follow: {
      tick({ board, squad }) {
        board.set("thoughts", board.get("thoughts") + 1);
        if (squad?.get("seen")) board.set("goal", squad.get("at"));
        return "running";
      },
    },
  },
  checks: { hurt: { test: ({ board }) => board.get("hurt") } },
});

/** Wolves without a body: only turns, waking and what they share. */
function wolves(count: number, root: NodeDoc, squadFields = {}, every = 6) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(assetsPlugin)
      .use(aiPlugin({ brains: [wolf] })),
  );
  const { world } = app;
  const ai = app.get(Ai);
  const tree = ai.define("wolf", wolf, root);
  const squad = world.spawn();
  world.add(squad, Squad, squadFields);
  const members = Array.from({ length: count }, () => {
    const e = world.spawn();
    world.add(e, SquadMember, { squad });
    world.add(e, AiAgent, { tree, every });
    return e;
  });
  const biting = () =>
    members.filter((e) => ai.explain(e).some((n) => n.type === "turn" && n.result === "running"));
  return { app, world, ai, squad, members, biting };
}

test("a failed system can inspect an existing board but must recover after writing it", () => {
  let inspect: (() => void) | undefined;
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(assetsPlugin)
      .use(aiPlugin({ brains: [wolf] }))
      .system("first", "checkBoards", () => () => {
        if (!inspect) return;
        inspect();
        throw new Error("failed after board access");
      }),
  );
  const { world } = app;
  const ai = app.get(Ai);
  const squad = world.spawn();
  const member = world.spawn();
  world.add(squad, Squad);
  world.add(member, SquadMember, { squad });
  world.add(member, AiAgent, { tree: ai.define("wolf", wolf, wolf.act("follow")), every: 1 });
  app.step();
  const before = world.snapshot();
  const check = () => expect(() => app.step()).toThrow("failed after board access");
  inspect = () => {
    expect(ai.board(member, wolf).get("thoughts")).toBe(1);
    expect(ai.squadBoard(squad, pack).get("seen")).toBe(false);
  };
  check();
  expect(world.restoreStatus).toBe("ready");
  inspect = () => ai.board(member, wolf).set("thoughts", 10);
  check();
  expect(world.restoreStatus).toBe("faulted");
  world.restore(before);
  inspect = () => ai.squadBoard(squad, pack).set("at", { x: 2, y: 3 });
  check();
  expect(world.restoreStatus).toBe("faulted");
  world.restore(before);
  expect(ai.board(member, wolf).get("thoughts")).toBe(1);
  expect(ai.squadBoard(squad, pack).get("at")).toEqual({ x: 0, y: 0 });
});

test("an attack that never ends loses its turn after the limit, and two never overlap", () => {
  const { app, members, biting } = wolves(
    3,
    priority(turn("melee", wolf.act("bite")), wolf.act("follow")),
    { melee: 1, limit: 40 },
    // So rarely that it would stop in time only because it is woken for it.
    25,
  );
  const had = new Set<EntityId>();
  let before: EntityId[] = [];
  let held = 0;
  for (let i = 0; i < 400; i++) {
    app.step();
    const now = biting();
    expect(now.length).toBeLessThanOrEqual(1);
    held = now.length > 0 && now[0] === before[0] ? held + 1 : 0;
    expect(held).toBeLessThanOrEqual(40);
    for (const e of now) had.add(e);
    before = now;
  }
  expect(had.size).toBe(members.length);
});

test("turns go to the higher priority first and keep the interval of the squad", () => {
  const root = priority(
    wolf.guard("hurt", turn("melee", wolf.act("bite"), 5)),
    turn("melee", wolf.act("bite")),
  );
  const { app, ai, members, world } = wolves(4, root, { melee: 4, interval: 20 }, 1);
  // All ask in the same step; the last one is in a hurry.
  app.step();
  const turns = () => members.filter((e) => world.getField(e, SquadMember, "turn") !== 0).length;
  expect(turns()).toBe(1);
  const last = members[3] as EntityId;
  ai.board(last, wolf).set("hurt", true);
  app.stepN(19);
  expect(turns()).toBe(1);
  app.step();
  expect(turns()).toBe(2);
  expect(world.getField(last, SquadMember, "turn")).not.toBe(0);
});

test("a woken agent reacts in the next step, and waking changes nothing for the others", () => {
  const root = priority(wolf.guard("hurt", wolf.act("flinch")), wolf.act("follow"));
  const { app, ai, world, members } = wolves(3, root, {}, 30);
  app.stepN(31);
  const [hurt, other] = members as [EntityId, EntityId];
  const thoughts = (e: EntityId) => ai.board(e, wolf).get("thoughts");
  const before = thoughts(other);
  ai.board(hurt, wolf).set("hurt", true);
  wake(world, hurt);
  app.step();
  expect(ai.board(hurt, wolf).get("hurt")).toBe(false);
  app.stepN(59);
  expect(thoughts(other) - before).toBe(2);
});

test("what one member tells the squad, the others know at their next thought, also after a restore", () => {
  const { app, ai, world, squad, members } = wolves(6, wolf.act("follow"));
  app.stepN(10);
  const goals = () => members.map((e) => ai.board(e, wolf).get("goal").x);
  const before = world.snapshot();
  ai.squadBoard(squad, pack).set("at", { x: 70, y: 5 });
  ai.squadBoard(squad, pack).set("seen", true);
  app.step();
  expect(goals().filter((x) => x === 70)).toHaveLength(1);
  app.stepN(5);
  expect(goals()).toEqual(members.map(() => 70));
  world.restore(before);
  app.stepN(6);
  expect(goals()).toEqual(members.map(() => 0));
  // Reading for debugging writes nothing, not even for a squad that nobody has asked yet.
  const other = world.spawn();
  world.add(other, Squad);
  world.setField(members[0] as EntityId, SquadMember, "squad", other);
  const hash = world.stateHash();
  ai.explain(members[0] as EntityId);
  expect(world.stateHash()).toBe(hash);
  const foreign = defineSquadBoard("herd", { seen: false });
  expect(() => ai.squadBoard(squad, foreign)).toThrow(/another blackboard than "herd"/);
});

test("the debug layer says why a picked agent changed its mind and draws its squad, and writes nothing", () => {
  const { app, world, members } = squadScene(4);
  const parts = aiDebug.create(app);
  const watching = parts?.watch?.();
  const [e] = members as [EntityId];
  parts?.describe?.(e);
  const hash = world.stateHash();
  const out = new DebugDraw();
  parts?.draw?.(out);
  expect(world.stateHash()).toBe(hash);
  while (world.getField(e, Fighter, "striking") === 0) app.step();
  expect(parts?.describe?.(e)[0]).toMatchObject({ name: "has a turn", state: "good" });
  // Cones or circles of sight, and more once there are places and turns.
  const before = out.shapes.length;
  out.clear();
  parts?.draw?.(out);
  expect(out.shapes.length).toBeGreaterThan(before);
  const rows = watching?.rows() ?? [];
  expect(rows.map((r) => r.name.replace(/^\d+ +/, ""))).toContain("approach");
  expect(rows.some((r) => r.value === "turn running")).toBe(true);
  watching?.stop();
});

test("those who wait let the one with the turn through, so that everyone in a crowd attacks", () => {
  const { app, world, members } = squadScene(24);
  app.stepN(3600);
  const strikes = members.map((e) => world.getField(e, Fighter, "strikes"));
  expect(Math.min(...strikes)).toBeGreaterThan(0);
});
