import { describe, expect, test } from "bun:test";
import { runTest } from "@takten/core/testing";

import { parseMachine, stateMachine, type MachineDoc } from "./documents";
import {
  AnimationStateMachine,
  currentState,
  enterState,
  machineParameters,
  seek,
  travel,
  type LoopMode,
  type ParameterDocs,
} from "./index";
import { clip, machine as compile, setup, trace } from "./testing";

type Setup = ReturnType<typeof setup>;

/** A clip that holds `value` for `seconds`. */
function hold(s: Setup, name: string, value: number, loop: LoopMode = "loop", seconds = 1) {
  const track = { keys: { 0: value } };
  s.anim.defineClip(name, clip({ loop, length: seconds, tracks: { "Transform2D.x": track } }));
}

function run<P extends ParameterDocs>(
  s: Setup,
  doc: MachineDoc<P>,
  inner: Readonly<Record<string, MachineDoc>> = {},
) {
  const machine = s.anim.defineMachine("machine", compile(doc, inner));
  const e = s.entity();
  s.world.add(e, AnimationStateMachine, { machine });
  const params = machineParameters(s.app, machine);
  /** The states of the next steps, each once. */
  const route = (steps: number) => {
    const out: string[] = [];
    for (let i = 0; i < steps; i++) {
      s.app.step();
      const state = currentState(s.app, e);
      if (out.at(-1) !== state) out.push(state);
    }
    return out;
  };
  return { ...s, e, params, route, at: () => s.x(e) };
}

describe("travel", () => {
  function sword() {
    const s = setup();
    for (const name of ["idle", "ready", "lost", "dead"]) hold(s, name, 0);
    hold(s, "draw", 10, "none", 0.1);
    return run(
      s,
      stateMachine({
        parameters: { armed: false, hp: 3, bored: false },
        start: "idle",
        states: {
          idle: { clip: "idle" },
          draw: { clip: "draw" },
          ready: { clip: "ready" },
          lost: { clip: "lost" },
          dead: { clip: "dead" },
        },
        transitions: {
          arm: { from: "idle", to: "draw", when: "armed" },
          drawn: { from: "draw", to: "ready", atEnd: true },
          wander: { from: "draw", to: "idle", when: "bored" },
          die: { from: "*", to: "dead", when: "hp <= 0", priority: 5 },
        },
      }),
    );
  }

  test("goes through the states in between without their conditions, but waits for their ends", () => {
    const { app, e, route } = sword();
    app.step();
    travel(app, e, "ready");
    expect(route(6)).toEqual(["draw"]);
    expect(route(3)).toEqual(["draw", "ready"]);
  });

  test("only what is more important interferes, and that ends the journey", () => {
    const { app, e, params, route } = sword();
    app.step();
    params.set(e, "bored", true);
    travel(app, e, "ready");
    expect(route(10)).toEqual(["draw", "ready"]);
    enterState(app, e, "idle");
    travel(app, e, "ready");
    expect(route(2)).toEqual(["draw"]);
    params.set(e, "hp", 0);
    expect(route(20)).toEqual(["dead"]);
  });

  test("enters a state directly where no way leads", () => {
    const { app, e, route } = sword();
    app.step();
    travel(app, e, "lost");
    expect(route(3)).toEqual(["lost"]);
    expect(() => travel(app, e, "nowhere")).toThrow(`no state "nowhere"`);
  });

  test("rolling back on the way arrives in the same step", () => {
    const { app, world, e } = sword();
    app.step();
    travel(app, e, "ready");
    app.stepN(3);
    const snapshot = world.snapshot();
    const first = trace(app, 12);
    expect(currentState(app, e)).toBe("ready");
    world.restore(snapshot);
    expect(currentState(app, e)).toBe("draw");
    expect(trace(app, 12)).toEqual(first);
  });
});

describe("a machine in a machine", () => {
  const air = stateMachine({
    parameters: { vy: 0 },
    start: "jump",
    states: { jump: { clip: "jump" }, fall: { clip: "fall" } },
    transitions: { fall: { from: "jump", to: "fall", when: "vy > 0" } },
  });
  const outer = stateMachine({
    parameters: { grounded: true, vy: 0 },
    start: "walk",
    states: { walk: { clip: "walk" }, air: { machine: "air" }, hang: { clip: "walk" } },
    transitions: {
      up: { from: "walk", to: "air", when: "!grounded" },
      down: { from: "air", to: "walk", when: "grounded" },
      catch: { from: "air/fall", to: "hang", when: "vy > 9" },
    },
  });
  const clips = (s: Setup) => ["walk", "jump", "fall"].forEach((name, i) => hold(s, name, i));

  test("its states are a group, and equal parameters are one parameter", () => {
    const s = setup();
    clips(s);
    const { e, params, route } = run(s, outer, { air });
    expect(route(1)).toEqual(["walk"]);
    params.set(e, "grounded", false);
    expect(route(2)).toEqual(["air/jump"]);
    params.set(e, "vy", 1);
    expect(route(2)).toEqual(["air/fall"]);
    params.set(e, "vy", 10);
    expect(route(1)).toEqual(["hang"]);
  });

  test("files load what they contain, whichever is asked for first", async () => {
    const s = setup({
      "outer.machine.json": JSON.stringify({
        ...outer,
        states: { ...outer.states, air: { machine: "air.machine.json" } },
      }),
      "outermost.machine.json": JSON.stringify({
        start: "all",
        states: { all: { machine: "outer.machine.json" } },
      }),
      "air.machine.json": JSON.stringify(air),
    });
    clips(s);
    const machine = s.anim.machine("outermost.machine.json");
    s.anim.machine("outer.machine.json");
    await runTest(s.assets.whenLoaded());
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine });
    machineParameters(s.app, machine).set(e, "grounded", false as never);
    s.app.step();
    expect(currentState(s.app, e)).toBe("all/air/jump");
  });

  test("mistakes that only show together name the machine", () => {
    expect(() => compile(outer)).toThrow(`there is no state machine "air"`);
    const wrong = {
      parameters: { vy: 0 },
      start: "air",
      states: { air: { machine: "air" }, end: { clip: "walk" } },
      transitions: { x: { from: "air/swim", to: "end", when: "vy > 0" } },
    };
    expect(() => compile(wrong, { air })).toThrow(`no state or group "air/swim"`);
    const other = { parameters: { vy: true }, start: "air", states: { air: { machine: "air" } } };
    expect(() => compile(other, { air })).toThrow(`"vy" has another type in "air"`);
    expect(() =>
      parseMachine(`{"start":"a","states":{"a":{"machine":"b","speed":2}}}`, "f"),
    ).toThrow("#/states/a/speed");
  });
});

describe("motions", () => {
  test("`fade` carries a switch of the closest point over, also when it turns back half way", () => {
    const s = setup();
    hold(s, "sword", 0);
    hold(s, "bow", 100);
    const { e, params, at, app } = run(
      s,
      stateMachine({
        parameters: { weapon: 1 },
        start: "hold",
        states: {
          hold: {
            blend: {
              x: "weapon",
              nearest: true,
              fade: 0.1,
              points: { a: { x: 0, clip: "sword" }, b: { x: 1, clip: "bow" } },
            },
          },
        },
      }),
    );
    params.set(e, "weapon", 0);
    app.step();
    expect(at()).toBe(0); // nothing to fade from yet
    params.set(e, "weapon", 1);
    app.stepN(3);
    expect(at()).toBeCloseTo(50, 9);
    params.set(e, "weapon", 0);
    app.step();
    expect(at()).toBeCloseTo(50 * (1 - 1 / 3), 9);
    app.stepN(2);
    expect(at()).toBe(0);
  });

  test("a clip with `at` shows the time a parameter says, and `seek` moves the state it is in", () => {
    const s = setup();
    const ramp = (name: string) =>
      s.anim.defineClip(
        name,
        clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } }),
      );
    ramp("walk");
    ramp("aim");
    const { app, e, params, at } = run(
      s,
      stateMachine({
        parameters: { pitch: 0.5 },
        start: "move",
        states: { move: { add: { base: { clip: "walk" }, delta: { clip: "aim", at: "pitch" } } } },
      }),
    );
    app.stepN(11);
    expect(at()).toBeCloseTo(10 + 30, 4);
    params.set(e, "pitch", 7);
    app.step();
    expect(at()).toBeCloseTo(11 + 60, 4);
    params.set(e, "pitch", 0);
    seek(app, e, 0.75);
    app.step();
    expect(at()).toBeCloseTo(45, 4);
    s.world.setField(e, AnimationStateMachine, "playing", false);
    seek(app, e, 0.25);
    app.stepN(3);
    expect(at()).toBeCloseTo(15, 4);
  });
});
