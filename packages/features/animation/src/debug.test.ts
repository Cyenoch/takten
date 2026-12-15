import { expect, test } from "bun:test";
import { DebugDraw } from "@takten/render";

import { animationDebug, inspectAnimation } from "./debug";
import { stateMachine } from "./documents";
import {
  AnimationPlayer,
  AnimationStateMachine,
  enterState,
  machineParameters,
  playOneShot,
  spawnBone,
  travel,
} from "./index";
import { clip, machine as compile, setup } from "./testing";

const ramp = (length: number) =>
  clip({ loop: "loop", length, tracks: { "Transform2D.x": { keys: { 0: 0 } } } });

test("inspectAnimation tells the layers, parameters, last transition and one-shots, and changes nothing", () => {
  const { app, world, anim, entity } = setup();
  for (const [name, length] of [
    ["idle", 1],
    ["walk", 1],
    ["run", 0.5],
    ["flinch", 1],
  ] as const) {
    anim.defineClip(name, ramp(length));
  }
  const machine = anim.defineMachine(
    "hero",
    compile(
      stateMachine({
        parameters: { speed: 0, armed: true, jump: "trigger" },
        start: "idle",
        states: {
          idle: { clip: "idle" },
          move: {
            blend: { x: "speed", points: { a: { clip: "walk", x: 0 }, b: { clip: "run", x: 4 } } },
          },
        },
        transitions: { start: { from: "idle", to: "move", when: "speed > 0", duration: 0.2 } },
      }),
    ),
  );
  const e = entity();
  const hand = entity(e, "hand");
  world.add(e, AnimationStateMachine, { machine });
  expect(inspectAnimation(app, hand)).toBeUndefined();
  expect(inspectAnimation(app, e)).toMatchObject({
    machine: "hero",
    layers: [],
    parameters: { speed: 0, armed: true, jump: false },
  });
  app.stepN(10);
  machineParameters(app, machine).set(e, "speed", 1);
  playOneShot(app, e, anim.clip("flinch"), { additive: true, fadeIn: 0.1, priority: 2 });
  app.stepN(3);

  const before = world.stateHash();
  const report = inspectAnimation(app, e);
  expect(world.stateHash()).toBe(before);
  expect(report).toMatchObject({
    machine: "hero",
    playing: true,
    parameters: { speed: 1, armed: true, jump: false },
    transition: "start",
    destination: undefined,
    layers: [
      { state: "idle", weight: 0.75, length: 1, clips: [{ clip: "idle", weight: 1 }] },
      {
        state: "move",
        weight: 0.25,
        clips: [
          { clip: "walk", weight: 0.75 },
          { clip: "run", weight: 0.25 },
        ],
      },
    ],
    oneShots: [{ clip: "flinch", weight: 0.5, additive: true, priority: 2 }],
  });
  // A quarter on the way from a walk of 1 s to a run of 0.5 s, shown for two steps.
  expect(report?.layers[1]?.length).toBeCloseTo(0.875, 9);
  expect(report?.layers[1]?.time).toBeCloseTo(2 / 60, 5);

  enterState(app, e, "idle");
  expect(inspectAnimation(app, e)?.transition).toBeUndefined();
  machineParameters(app, machine).set(e, "speed", 0);
  app.step();
  travel(app, e, "move");
  expect(inspectAnimation(app, e)?.destination).toBe("move");

  const layer = animationDebug.create(app);
  const rows = layer?.describe?.(hand) ?? [];
  expect(rows[0]).toEqual({ name: "hero", value: "idle" });
  expect(rows).toContainEqual({ name: "travels to", value: "move", state: "busy" });
});

test("without a machine, and while it loads, there is nothing to report yet", () => {
  const { app, world, anim, entity } = setup();
  const e = entity();
  world.add(e, AnimationStateMachine);
  expect(inspectAnimation(app, e)).toMatchObject({ machine: "", layers: [], parameters: {} });
  world.setField(e, AnimationStateMachine, "machine", anim.machine("hero.machine.json"));
  expect(inspectAnimation(app, e)).toMatchObject({ machine: "hero.machine.json", layers: [] });
});

test("a player has one clip a layer, and bones are drawn from their start to their end", () => {
  const { app, world, anim, entity } = setup();
  const e = entity();
  world.add(e, AnimationPlayer, { clip: anim.defineClip("walk", ramp(1)) });
  spawnBone(world, { name: "arm", parent: e, x: 5, length: 12 });
  app.stepN(4);
  expect(inspectAnimation(app, e)?.layers).toEqual([
    {
      state: "",
      weight: 1,
      time: 3 / 60,
      length: 1,
      clips: [{ clip: "walk", weight: 1, additive: false }],
    },
  ]);
  const out = new DebugDraw();
  animationDebug.create(app)?.draw?.(out);
  expect(out.shapes.map((s) => [s.kind, ...s.points.slice(0, 4)])).toContainEqual([
    "path",
    5,
    0,
    17,
    0,
  ]);
});
