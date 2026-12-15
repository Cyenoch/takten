import { describe, expect, test } from "bun:test";
import { Transform2D } from "@takten/transform";

import { blendWeights } from "./blendSpace";
import { serializeMachine, stateMachine, type MachineDoc } from "./documents";
import {
  AnimationStateChanged,
  AnimationStateMachine,
  currentState,
  enterState,
  machineParameters,
  type LoopMode,
  type ParameterDocs,
} from "./index";
import { clip, machine as compile, record, setup, trace } from "./testing";

type Setup = ReturnType<typeof setup>;

/** A clip that holds `value`, for `seconds`. */
function hold(s: Setup, name: string, value: number, loop: LoopMode = "loop", seconds = 1) {
  const track = { keys: { 0: value } };
  s.anim.defineClip(name, clip({ loop, length: seconds, tracks: { "Transform2D.x": track } }));
}

function run<P extends ParameterDocs>(s: Setup, doc: MachineDoc<P>) {
  const machine = s.anim.defineMachine("machine", compile(doc));
  const e = s.entity();
  s.world.add(e, AnimationStateMachine, { machine });
  const state = () => currentState(s.app, e);
  return { ...s, e, machine, state, params: machineParameters(s.app, machine), at: () => s.x(e) };
}

function locomotion() {
  const s = setup();
  hold(s, "idle", 0);
  hold(s, "run", 10);
  hold(s, "attack", 50, "none", 0.1);
  hold(s, "jump", 100, "none", 0.1);
  hold(s, "fall", 200);
  hold(s, "dead", -1, "none");
  return run(
    s,
    stateMachine({
      parameters: { speed: 0, grounded: true, attack: "trigger", hp: 3 },
      start: "idle",
      groups: { air: "air/jump" },
      states: {
        idle: { clip: "idle" },
        run: { clip: "run" },
        attack: { clip: "attack" },
        "air/jump": { clip: "jump" },
        "air/fall": { clip: "fall" },
        dead: { clip: "dead" },
      },
      transitions: {
        go: { from: "idle", to: "run", when: "speed > 0.1", duration: 0.1 },
        halt: { from: "run", to: "idle", when: "speed <= 0.1" },
        attack: { from: "*", to: "attack", when: "attack && grounded" },
        attacked: { from: "attack", to: "idle", atEnd: true },
        takeOff: { from: "*", to: "air", when: "!grounded", priority: 1 },
        fall: { from: "air/jump", to: "air/fall", atEnd: true },
        land: { from: "air", to: "idle", when: "grounded" },
        die: { from: "*", to: "dead", when: "hp <= 0", priority: 10 },
      },
    }),
  );
}

describe("transitions", () => {
  test("a parameter changes the state in the same step, with a crossfade", () => {
    const { app, e, params, state, at } = locomotion();
    app.step();
    expect([state(), at()]).toEqual(["idle", 0]);
    params.set(e, "speed", 1);
    app.step();
    expect(state()).toBe("run");
    expect(at()).toBeCloseTo(10 / 6, 12);
    app.stepN(5);
    expect(at()).toBe(10);
  });

  test("a trigger is used by one evaluation and never waits for a later one", () => {
    const { app, e, params, state } = locomotion();
    params.set(e, "grounded", false);
    params.trigger(e, "attack");
    app.step();
    expect(state()).toBe("air/jump");
    params.set(e, "grounded", true);
    app.stepN(3);
    expect(state()).toBe("idle");
    params.trigger(e, "attack");
    app.step();
    expect(state()).toBe("attack");
    expect(params.get(e, "attack")).toBe(false);
  });

  test("a state goes on by itself at the end of its clip, after showing its last frame", () => {
    const { app, e, params, state, at } = locomotion();
    params.trigger(e, "attack");
    app.stepN(7);
    expect([state(), at()]).toEqual(["attack", 50]);
    app.step();
    expect([state(), at()]).toEqual(["idle", 0]);
  });

  test("a group is entered at its start state and left from any of its states", () => {
    const { app, e, params, state } = locomotion();
    params.set(e, "grounded", false);
    app.step();
    expect(state()).toBe("air/jump");
    app.stepN(7);
    // `!grounded` still holds, but "from anywhere to air" does not start the group over.
    expect(state()).toBe("air/fall");
    params.set(e, "grounded", true);
    app.step();
    expect(state()).toBe("idle");
  });

  test("the highest priority wins, and the change is announced", () => {
    const { app, e, params } = locomotion();
    const changes: string[] = [];
    app.onStepEvent(AnimationStateChanged, (ev) => changes.push(`${ev.from}>${ev.to}`));
    params.set(e, "hp", 0);
    params.set(e, "grounded", false);
    params.trigger(e, "attack");
    app.stepN(5);
    expect(changes).toEqual(["idle>dead"]);
  });

  test("`after` waits in the state, and a synced state starts as far in as the old one was", () => {
    const s = setup();
    const ramp = (name: string, seconds: number) =>
      s.anim.defineClip(
        name,
        clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: 0, [seconds]: 100 } } } }),
      );
    ramp("walk", 1);
    ramp("sprint", 0.5);
    const { app, state, at } = run(
      s,
      stateMachine({
        start: "walk",
        states: { walk: { clip: "walk" }, sprint: { clip: "sprint" } },
        transitions: { faster: { from: "walk", to: "sprint", after: 0.5, sync: true } },
      }),
    );
    app.stepN(31);
    expect([state(), at()]).toEqual(["walk", 50]);
    app.step();
    expect([state(), at()]).toEqual(["sprint", 50]);
  });

  test("a state can be entered directly", () => {
    const { app, e, state, at } = locomotion();
    app.step();
    enterState(app, e, "air/fall");
    app.step();
    expect([state(), at()]).toEqual(["idle", 0]); // `land`: it is grounded
    expect(() => enterState(app, e, "swim")).toThrow(`no state "swim"`);
  });
});

describe("blend spaces", () => {
  const weights = (points: [number, number][], x: number, y: number, nearest = false) => {
    const out: number[] = [];
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    blendWeights(xs, ys, x, y, nearest, out);
    return out;
  };

  test("one dimension interpolates between the two neighbours and holds the ends", () => {
    const line: [number, number][] = [
      [0, 0],
      [1, 0],
      [3, 0],
    ];
    expect(weights(line, 1.5, 0)).toEqual([0, 0.75, 0.25]);
    expect(weights(line, 1, 0)).toEqual([0, 1, 0]);
    expect(weights(line, -5, 0)).toEqual([1, 0, 0]);
    expect(weights(line, 9, 0)).toEqual([0, 0, 1]);
    expect(weights(line, 2.1, 0, true)).toEqual([0, 0, 1]);
  });

  test("two dimensions give a point alone at its place and even shares in the middle", () => {
    const cross: [number, number][] = [
      [0, 1],
      [1, 0],
      [0, -1],
      [-1, 0],
    ];
    cross.forEach(([x, y], i) => expect(weights(cross, x, y)[i]).toBe(1));
    expect(weights(cross, 0, 0)).toEqual([0.25, 0.25, 0.25, 0.25]);
    const total = weights(cross, 0.3, -0.45).reduce((sum, w) => sum + w, 0);
    expect(total).toBeCloseTo(1, 12);
  });

  test("clips of different lengths stay in step, and only the main one sends events", () => {
    const s = setup();
    const ramp = (name: string, seconds: number, damage: number) =>
      s.anim.defineClip(
        name,
        clip({
          loop: "loop",
          tracks: { "Transform2D.x": { keys: { 0: 0, [seconds]: 100 } } },
          events: { foot: { event: "Hit", keys: { [seconds / 2]: { damage } } } },
        }),
      );
    ramp("walk", 1, 1);
    ramp("run", 0.5, 2);
    const { app, e, params, at } = run(
      s,
      stateMachine({
        parameters: { speed: 0.25 },
        start: "move",
        states: {
          move: {
            blend: { x: "speed", points: { a: { x: 0, clip: "walk" }, b: { x: 1, clip: "run" } } },
          },
        },
      }),
    );
    // A round lasts 0.75 * 60 + 0.25 * 30 = 52.5 steps.
    app.stepN(22);
    expect(at()).toBeCloseTo((21 / 52.5) * 100, 5);
    expect(record(app, 40)).toEqual(["6:hit 1"]);
    params.set(e, "speed", 0.75);
    expect(record(app, 37).map((r) => r.slice(-5))).toEqual(["hit 2"]);
  });

  test("an addition changes the pose of its base by its parameter", () => {
    const s = setup();
    hold(s, "stand", 10);
    s.anim.defineClip(
      "lean",
      clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: 0, 0.5: 6, 1: 6 } } } }),
    );
    const { app, e, params, at } = run(
      s,
      stateMachine({
        parameters: { lean: 0 },
        start: "stand",
        states: {
          stand: { add: { base: { clip: "stand" }, delta: { clip: "lean" }, weight: "lean" } },
        },
      }),
    );
    app.stepN(40);
    expect(at()).toBe(10);
    params.set(e, "lean", 0.5);
    app.step();
    expect(at()).toBeCloseTo(13, 9);
  });

  test("the speed of a state can be a parameter", () => {
    const s = setup();
    s.anim.defineClip("ramp", clip({ tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } }));
    const { app, e, params, at } = run(
      s,
      stateMachine({
        parameters: { rate: 2 },
        start: "a",
        states: { a: { clip: "ramp", speed: "rate" } },
      }),
    );
    app.stepN(6);
    expect(at()).toBe(10);
    params.set(e, "rate", -1);
    app.stepN(4);
    expect(at()).toBe(6);
  });
});

describe("documents", () => {
  test("a file is canonical after writing", () => {
    const doc = stateMachine({
      parameters: { b: true },
      start: "x",
      states: { x: { clip: "c", speed: 1 } },
      transitions: { t: { from: "x", to: "x", when: "!b", duration: 0, priority: 0 } },
    });
    const text = serializeMachine(doc, "m.json");
    expect(JSON.parse(text)).toEqual({
      parameters: { b: true },
      start: "x",
      states: { x: { clip: "c" } },
      transitions: { t: { from: "x", to: "x", when: "!b" } },
    });
    expect(serializeMachine(JSON.parse(text), "m.json")).toBe(text);
  });

  test("sole after: 0 survives canonical round-trip while atEnd: false alone is rejected", () => {
    const immediate = stateMachine({
      start: "a",
      states: { a: { clip: "c" }, b: { clip: "c" } },
      transitions: { next: { from: "a", to: "b", after: 0 } },
    });
    const text = serializeMachine(immediate, "m.json");
    expect(JSON.parse(text)).toEqual({
      start: "a",
      states: { a: { clip: "c" }, b: { clip: "c" } },
      transitions: { next: { from: "a", to: "b", after: 0 } },
    });
    expect(serializeMachine(JSON.parse(text), "m.json")).toBe(text);

    expect(() =>
      serializeMachine(
        {
          start: "a",
          states: { a: { clip: "c" }, b: { clip: "c" } },
          transitions: { bad: { from: "a", to: "b", atEnd: false } },
        } as never,
        "bad.json",
      ),
    ).toThrow(`needs "when", "atEnd" or "after"`);
  });

  test("every mistake in a file is reported with its place", () => {
    const bad = {
      parameters: { speed: 0 },
      start: "nowhere",
      states: { "air/jump": { clip: "jump" }, idle: {} },
      transitions: {
        a: { from: "idle", to: "air", when: "speed" },
        b: { from: "idle", to: "idle" },
        c: { from: "swim", to: "idle", when: "sped > 1" },
      },
    };
    let message = "";
    try {
      serializeMachine(bad as never, "bad.json");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("bad.json#/start: expected the name of a state");
    expect(message).toContain(`#/states/idle: expected either "clip", "blend" or "add"`);
    expect(message).toContain(`#/transitions/a/to: add the start state of "air" to groups`);
    expect(message).toContain(`#/transitions/a/when: compare "speed"`);
    expect(message).toContain(`#/transitions/b: needs "when", "atEnd" or "after"`);
    expect(message).toContain(`#/transitions/c/from: no state or group "swim"`);
    expect(message).toContain(`#/transitions/c/when: unknown parameter "sped"`);
  });

  test("the compiler rejects wrong states, conditions and parameter values", () => {
    const base = {
      parameters: { speed: 0, grounded: true, hit: "trigger" },
      start: "idle",
      states: { idle: { clip: "idle" }, "air/jump": { clip: "jump" } },
    } as const;
    const from = "*";
    const to = "idle";
    stateMachine({
      ...base,
      transitions: {
        a: { from: "air", to, when: "grounded && speed > 0.1 || hit" },
        b: { from, to: "air/jump", when: "!grounded" },
        c: { from, to, atEnd: true },
      },
    });
    // @ts-expect-error no such state
    stateMachine({ ...base, start: "idel" });
    // @ts-expect-error no such state or group
    stateMachine({ ...base, transitions: { t: { from: "ari", to, when: "hit" } } });
    // @ts-expect-error no such parameter
    stateMachine({ ...base, transitions: { t: { from, to, when: "grounded && hti" } } });
    // @ts-expect-error a number needs a comparison
    stateMachine({ ...base, transitions: { t: { from, to, when: "speed" } } });

    const { params, e } = locomotion();
    params.set(e, "speed", 2);
    // @ts-expect-error a number parameter
    params.set(e, "speed", true);
    // @ts-expect-error triggers are not set
    params.set(e, "attack", true);
    // @ts-expect-error not a trigger
    params.trigger(e, "speed");
    expect(params.get(e, "grounded")).toBe(true);
  });
});

test("rolling back with a fade running and a trigger waiting replays the same hashes and events", () => {
  const { app, world, e, params, state } = locomotion();
  params.set(e, "speed", 1);
  app.stepN(3);
  params.trigger(e, "attack");
  const snapshot = world.snapshot();
  const play = () => {
    const out = trace(app, 4);
    params.set(e, "grounded", false);
    out.push(...trace(app, 30), state());
    return out;
  };
  const first = play();
  world.restore(snapshot);
  expect(play()).toEqual(first);
  expect(first.at(-1)).toBe("air/fall");
  expect(world.has(e, Transform2D)).toBe(true);
});
