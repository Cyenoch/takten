import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { v2 } from "@takten/math";
import {
  BodyType,
  CharacterController2D,
  Collider2D,
  RigidBody2D,
  Velocity2D,
  box,
  moveAndSlide,
  physics2dPlugin,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";

import { stateMachine } from "./documents";
import {
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateMachine,
  Animations,
  RootMotion2D,
  animationPlugin,
  machineParameters,
  play,
  playOneShot,
  rootMotionOf,
} from "./index";
import { Glow, Hit, clip, machine, setup } from "./testing";

// 240 a second: 4 a step.
const lunge = clip({
  tracks: {
    "Transform2D.x": { keys: { 0: 0, 1: 240 } },
    "Glow.amount": { keys: { 0: 0, 1: 60 } },
  },
});

test("a character moves with its pose, through moveAndSlide, until a wall stops it", () => {
  const way = v2.vec2();
  const app = buildTestApp(
    createApp({ stepRate: 60, rollback: true, deterministic: true, maxEntities: 64 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(physics2dPlugin({ backend: box2dForTests() }))
      .use({ name: "glow", build: (b) => void b.component(Glow) })
      .use(animationPlugin())
      .use({
        name: "controller",
        build: (b) =>
          void b.system("update", "controller", (a) => () => {
            rootMotionOf(a.world, hero, way);
            a.world.set(hero, CharacterController2D, {
              vx: way.x / a.stepDt,
              vy: way.y / a.stepDt,
            });
            moveAndSlide(a, hero);
          }),
      }),
  );
  const { world } = app;
  const hero = world.spawn();
  addTransform(world, hero);
  world.add(hero, Glow);
  world.add(hero, Collider2D, box(8, 8));
  world.add(hero, RigidBody2D, { type: BodyType.Kinematic });
  world.add(hero, Velocity2D);
  world.add(hero, CharacterController2D, { upX: 0, upY: 0, skin: 0.5 });
  world.add(hero, RootMotion2D);
  world.add(hero, AnimationPlayer, { clip: app.get(Animations).defineClip("lunge", lunge) });
  const wall = world.spawn();
  addTransform(world, wall, { x: 100 });
  world.add(wall, Collider2D, box(10, 100));

  const run = (steps: number) =>
    Array.from({ length: steps }, () => {
      app.step();
      return {
        x: world.getField(hero, Transform2D, "x"),
        pose: world.getField(hero, Glow, "amount"),
        hash: world.stateHash(),
      };
    });
  // `Glow` goes up by 1 a step: what is shown and how far the character has come belong together.
  for (const { x, pose } of run(10)) expect(x).toBeCloseTo(pose * 4, 6);
  const snapshot = world.snapshot();
  const first = run(30);
  // The wall's face is at 90; the character is 8 wide either side and keeps its skin.
  for (const { x } of first) expect(x).toBeLessThanOrEqual(82);
  expect(first.at(-1)?.x).toBeCloseTo(81.5, 1);
  world.restore(snapshot);
  expect(run(30)).toEqual(first);
});

/** A character with root motion, and a game that acts in `update`, after the character has been moved on. */
function controlled() {
  let act = () => {};
  const s = setup({}, () => act());
  const hero = s.entity();
  s.world.add(hero, Glow);
  s.world.add(hero, RootMotion2D);
  const glow = () => s.world.getField(hero, Glow, "amount");
  /** One step in which the game does `what`. */
  const step = (what: () => void = () => {}) => {
    act = what;
    s.app.step();
    act = () => {};
  };
  return { ...s, hero, glow, step };
}

const level = (value: number) =>
  clip({ length: 1, tracks: { "Glow.amount": { keys: { 0: value } } } });

test("a clip and a one-shot that the game starts in `update` show in the same step, with their first events", () => {
  const { app, world, anim, hero, glow, step } = controlled();
  const hit = { hit: { event: "Hit", keys: { 0: { damage: 5 } } } } as const;
  const idle = anim.defineClip("idle", level(1));
  const punch = anim.defineClip(
    "punch",
    clip({
      length: 2 / 60,
      tracks: { "Glow.amount": { keys: { 0: 7, [2 / 60]: 8 } } },
      events: hit,
    }),
  );
  const hits: number[] = [];
  app.onStepEvent(Hit, (ev) => void hits.push(ev.damage));
  world.add(hero, AnimationPlayer, { clip: idle });
  step();
  step(() => play(app, hero, punch));
  expect([glow(), hits]).toEqual([7, [5]]);
  step(() => play(app, hero, idle));
  expect(glow()).toBe(1);

  step(() => playOneShot(app, hero, punch));
  expect([glow(), hits]).toEqual([7, [5, 5]]);
  step();
  step();
  expect(glow()).toBe(8);
  // The first one is over in this step, and the next one must not go with it.
  step(() => playOneShot(app, hero, punch));
  expect(glow()).toBe(7);
  step();
  expect(world.has(hero, AnimationOneShot)).toBe(true);
});

test("a one-shot that turns the character leaves its way to what plays below", () => {
  const { anim, world, hero, step, app } = controlled();
  const walk = clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } });
  const spin = clip({ tracks: { "Transform2D.rotation": { keys: { 0: 0, 1: 6 } } } });
  world.add(hero, AnimationPlayer, { clip: anim.defineClip("walk", walk) });
  step();
  playOneShot(app, hero, anim.defineClip("spin", spin));
  step();
  step();
  const { x, rotation } = world.get(hero, RootMotion2D);
  expect(x).toBeCloseTo(1, 9);
  expect(rotation).toBeCloseTo(0.1, 9);
});

test("a crossfade that the game starts in `update` is as far in as one that started before", () => {
  const shares = (late: boolean) => {
    const { app, world, anim, hero, glow, step } = controlled();
    const [from, to] = [anim.defineClip("from", level(0)), anim.defineClip("to", level(1))];
    world.add(hero, AnimationPlayer, { clip: from });
    step();
    const start = () => play(app, hero, to, { fade: 4 / 60 });
    if (!late) start();
    step(late ? start : undefined);
    return [glow(), ...Array.from({ length: 4 }, () => (step(), glow()))];
  };
  expect(shares(true)).toEqual(shares(false));
  expect(shares(true)[0]).toBeCloseTo(0.25, 6);
});

test("a trigger that the game sets in `update` changes the state in the same step, also at the end of a clip", () => {
  const { app, world, anim, hero, glow, step } = controlled();
  for (const [name, value] of [
    ["charge", 1],
    ["strike", 2],
    ["rest", 3],
  ] as const) {
    anim.defineClip(
      name,
      clip({ length: 3 / 60, tracks: { "Glow.amount": { keys: { 0: value } } } }),
    );
  }
  const fighter = anim.defineMachine(
    "fighter",
    machine(
      stateMachine({
        parameters: { release: "trigger" },
        start: "charge",
        states: { charge: { clip: "charge" }, strike: { clip: "strike" }, rest: { clip: "rest" } },
        transitions: {
          strike: { from: "charge", to: "strike", when: "release", atEnd: true },
          rest: { from: "strike", to: "rest", atEnd: true },
        },
      }),
    ),
  );
  const parameters = machineParameters(app, fighter);
  world.add(hero, AnimationStateMachine, { machine: fighter });
  for (let i = 0; i < 8; i++) step();
  expect(glow()).toBe(1);
  step(() => parameters.trigger(hero, "release"));
  expect(glow()).toBe(2);
  // Its last frame is in the third step from here; it is left in the one after.
  const next = Array.from({ length: 4 }, () => (step(), glow()));
  expect(next).toEqual([2, 2, 2, 3]);
});

test("a state entered at the start of a step is shown before the game's changes lead on from it", () => {
  const { app, world, anim, hero, glow, step } = controlled();
  for (const [name, value] of [
    ["a", 1],
    ["b", 2],
    ["c", 3],
  ] as const)
    anim.defineClip(name, level(value));
  const chain = anim.defineMachine(
    "chain",
    machine(
      stateMachine({
        parameters: { next: "trigger" },
        start: "a",
        states: { a: { clip: "a" }, b: { clip: "b" }, c: { clip: "c" } },
        transitions: {
          ab: { from: "a", to: "b", when: "next" },
          bc: { from: "b", to: "c", when: "next" },
        },
      }),
    ),
  );
  const parameters = machineParameters(app, chain);
  world.add(hero, AnimationStateMachine, { machine: chain });
  step();
  step();
  parameters.trigger(hero, "next");
  step(() => parameters.trigger(hero, "next"));
  expect(glow()).toBe(2);
  step();
  expect(glow()).toBe(3);
});

test("a character that the game destroys in `update` sends nothing any more", () => {
  const { app, world, anim, hero, step } = controlled();
  const events = { hit: { event: "Hit", keys: { [1 / 60]: { damage: 5 } } } } as const;
  world.add(hero, AnimationPlayer, { clip: anim.defineClip("hit", clip({ length: 1, events })) });
  step();
  const sent: EntityId[] = [];
  app.onStepEvent(Hit, (ev) => void sent.push(ev.entity));
  step(() => world.commands.destroy(hero));
  expect([world.isAlive(hero), sent]).toEqual([false, []]);
});
