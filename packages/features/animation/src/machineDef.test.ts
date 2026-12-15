import { describe, expect, test } from "bun:test";
import { assetsPlugin, type Assets } from "@takten/assets";
import { type AudioBackend } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { spritePlugin } from "@takten/sprite";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";

import { inspectAnimation } from "./debug";
import {
  AnimationFinished,
  AnimationStateChanged,
  AnimationStateMachine,
  Animations,
  RootMotion2D,
  animationPlugin,
  currentState,
  defineMachine,
  enumParam,
  extendMachine,
  isDefinedMachine,
  machineParameters,
  type LoopMode,
} from "./index";
import { clip, setup, trace } from "./testing";

const RUN_THRESHOLD = 0.1;
const isReadyToMove = (speed: number, stunned: boolean, dashing: boolean) =>
  (speed > RUN_THRESHOLD && !stunned) || dashing;

function defineHoldClips(
  anim: Animations["Service"],
  defs: Readonly<
    Record<string, { readonly x: number; readonly loop?: LoopMode; readonly length?: number }>
  >,
) {
  for (const [name, { x, loop = "loop", length = 1 }] of Object.entries(defs)) {
    anim.defineClip(
      name,
      clip({
        loop,
        length,
        tracks: { "Transform2D.x": { keys: { 0: x } } },
      }),
    );
  }
}

describe("defineMachine TS-as-Data", () => {
  test("drives multi-state character flow with compound TS predicates, helpers, enums, and context", () => {
    const heroMachine = defineMachine("hero", {
      params: {
        speed: 0,
        stunned: false,
        dashing: false,
        attack: "trigger",
        hit: "trigger",
        stance: enumParam(["unarmed", "sword"], "unarmed"),
      },
      initial: "idle",
      states: {
        idle: {
          clip: "idle",
          tags: ["locomotion", "grounded"],
          transitions: [
            {
              id: "startRun",
              label: "Start Run",
              to: "run",
              when: ({ params: p }) => isReadyToMove(p.speed, p.stunned, p.dashing),
              fade: 0.1,
            },
            {
              id: "startAttack",
              to: "attack",
              when: ({ params: p }) => p.attack && !p.stunned && p.stance === "sword",
            },
          ],
        },
        run: {
          clip: "run",
          speed: "speed",
          tags: ["locomotion"],
          transitions: [
            {
              id: "stopRun",
              to: "idle",
              when: ({ params: p }) => !((p.speed > RUN_THRESHOLD && !p.stunned) || p.dashing),
              fade: 0.1,
            },
            {
              id: "runAttack",
              to: "attack",
              when: ({ params: p }) => p.attack && !p.stunned,
              priority: 1,
            },
          ],
        },
        attack: {
          clip: "attack",
          loop: false,
          tags: ["combat"],
          transitions: [
            {
              id: "attackCancelToRun",
              to: "run",
              when: ({ params: p, normalizedTime, state }) =>
                state === "attack" && normalizedTime >= 0.5 && (p.speed > 0.5 || p.dashing),
              priority: 2,
            },
            {
              id: "attackEnd",
              to: "idle",
              atEnd: true,
            },
          ],
        },
        hit: {
          clip: "hit",
          loop: false,
          tags: ["combat", "stagger"],
          transitions: [{ id: "recover", to: "idle", atEnd: true }],
        },
      },
      anyState: [
        {
          id: "takeHit",
          label: "Hit Interrupt",
          to: "hit",
          when: ({ params: p }) => p.hit,
          priority: 10,
          allowSelf: false,
        },
      ],
    });

    const app = buildTestApp(
      createApp({ stepRate: 60, deterministic: true, rollback: true, maxEntities: 32 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(animationPlugin({ machines: [heroMachine] })),
    );

    const anim = app.get(Animations);
    defineHoldClips(anim, {
      idle: { x: 0 },
      run: { x: 10 },
      attack: { x: 50, loop: "loop", length: 0.1 }, // state overrides loop: false -> "none"
      hit: { x: -20, loop: "none", length: 0.1 },
    });

    const handle = anim.machine(heroMachine);
    const e = app.world.spawn();
    addTransform(app.world, e);
    app.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(app, handle);

    const transitions: string[] = [];
    const finished: string[] = [];
    app.onStepEvent(AnimationStateChanged, (ev) => transitions.push(`${ev.from}->${ev.to}`));
    app.onStepEvent(AnimationFinished, (ev) => finished.push(ev.state));

    // Step 1: initial state is idle
    app.step();
    expect(currentState(app, e)).toBe("idle");
    expect(params.get(e, "stance")).toBe("unarmed");

    // Stunned prevents running even with speed > 0.1, unless dashing is true
    params.set(e, "speed", 1);
    params.set(e, "stunned", true);
    app.step();
    expect(currentState(app, e)).toBe("idle");

    params.set(e, "dashing", true);
    app.step();
    expect(currentState(app, e)).toBe("run");

    // Trigger attack while running
    params.set(e, "stunned", false);
    params.set(e, "dashing", false);
    params.set(e, "speed", 0);
    params.trigger(e, "attack");
    app.step();
    expect(currentState(app, e)).toBe("attack");

    // Mid-attack interrupt via anyState (hit)
    params.trigger(e, "hit");
    app.step();
    expect(currentState(app, e)).toBe("hit");

    // Wait for hit clip (0.1s = 6 steps) to finish and recover to idle via atEnd
    app.stepN(6);
    expect(currentState(app, e)).toBe("hit");
    expect(finished).toEqual(["hit"]);
    app.step();
    expect(currentState(app, e)).toBe("idle");

    // Enum parameter gates idle -> attack
    params.trigger(e, "attack");
    app.step();
    expect(currentState(app, e)).toBe("idle");
    params.set(e, "stance", "sword");
    params.trigger(e, "attack");
    app.step();
    expect(currentState(app, e)).toBe("attack");

    // normalizedTime >= 0.5 allows dash cancel out of attack before atEnd
    app.stepN(4);
    expect(currentState(app, e)).toBe("attack");
    params.set(e, "dashing", true);
    app.step();
    expect(currentState(app, e)).toBe("run");

    expect(transitions).toEqual([
      "idle->run",
      "run->attack",
      "attack->hit",
      "hit->idle",
      "idle->attack",
      "attack->run",
    ]);

    const report = inspectAnimation(app, e);
    expect(report?.parameters["stance"]).toBe("sword");
    expect(report?.transition).toBe("attackCancelToRun");
  });

  test("anyState priority ordering, atEnd, after, allowSelf, and deterministic tie-breaking", () => {
    const s = setup();
    defineHoldClips(s.anim, {
      idle: { x: 0 },
      alpha: { x: 1, loop: "none", length: 0.05 }, // 3 steps
      beta: { x: 2, loop: "none", length: 0.05 },
      gamma: { x: 3, loop: "none", length: 0.05 },
      dead: { x: -1, loop: "none", length: 0.1 },
    });

    const machine = defineMachine("priorityTest", {
      params: {
        fire: "trigger",
        hp: 3,
        selfRestart: "trigger",
      },
      initial: "idle",
      states: {
        idle: { clip: "idle" },
        alpha: {
          clip: "alpha",
          transitions: [{ to: "idle", atEnd: true }],
        },
        beta: {
          clip: "beta",
          transitions: [{ to: "idle", after: 0.05 }],
        },
        gamma: {
          clip: "gamma",
          transitions: [{ to: "idle", atEnd: true }],
        },
        dead: { clip: "dead" },
      },
      anyState: [
        // Equal priority: declaration order wins (alpha declared before beta)
        { id: "firstEqual", to: "alpha", when: ({ params: p }) => p.fire, priority: 1 },
        { id: "secondEqual", to: "beta", when: ({ params: p }) => p.fire, priority: 1 },
        // Higher priority beats lower priority
        {
          id: "critical",
          to: "dead",
          when: ({ params: p }) => p.hp <= 0,
          priority: 100,
          allowSelf: false,
        },
        // Explicit allowSelf: true restarts gamma when selfRestart is triggered
        {
          id: "restartGamma",
          to: "gamma",
          when: ({ params: p }) => p.selfRestart,
          priority: 5,
          allowSelf: true,
        },
      ],
    });

    const handle = s.anim.defineMachine(machine);
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(s.app, handle);
    const changes: string[] = [];
    s.app.onStepEvent(AnimationStateChanged, (ev) => changes.push(`${ev.from}->${ev.to}`));

    // Step 1: idle
    s.app.step();
    expect(currentState(s.app, e)).toBe("idle");

    // Equal priority tie-break: firstEqual ("alpha") wins over secondEqual ("beta")
    params.trigger(e, "fire");
    s.app.step();
    expect(currentState(s.app, e)).toBe("alpha");

    // While in alpha, allowSelf defaults to false on anyState, so triggering `fire` does NOT restart alpha.
    // Wait until alpha finishes (0.05s = 3 steps to reach end, 4th step transitions via atEnd -> idle).
    s.app.stepN(4);
    expect(currentState(s.app, e)).toBe("idle");

    // allowSelf: true on gamma restarts gamma and resets its clip timer
    params.trigger(e, "selfRestart");
    s.app.step();
    expect(currentState(s.app, e)).toBe("gamma");
    s.app.stepN(2);
    // Re-trigger before gamma's 3-step clip finishes -> restarts gamma!
    params.trigger(e, "selfRestart");
    s.app.step();
    expect(currentState(s.app, e)).toBe("gamma");
    expect(changes.at(-1)).toBe("gamma->gamma");

    // High priority death overrides everything, and allowSelf: false prevents dead->dead self-loop
    params.set(e, "hp", 0);
    params.trigger(e, "fire");
    s.app.step();
    expect(currentState(s.app, e)).toBe("dead");
    const countBefore = changes.length;
    s.app.stepN(3);
    expect(currentState(s.app, e)).toBe("dead");
    expect(changes.length).toBe(countBefore);
  });

  test("groups enter at group start and anyState allowSelf: false avoids restarting the group", () => {
    const s = setup();
    defineHoldClips(s.anim, {
      idle: { x: 0 },
      jump: { x: 10, loop: "none", length: 0.05 }, // 3 steps
      fall: { x: 20 },
    });

    const machine = defineMachine("groupMachine", {
      params: { grounded: true },
      initial: "idle",
      groups: { air: "air/jump" },
      states: {
        idle: { clip: "idle" },
        "air/jump": {
          clip: "jump",
          transitions: [{ to: "air/fall", atEnd: true }],
        },
        "air/fall": {
          clip: "fall",
          transitions: [{ to: "idle", when: ({ params: p }) => p.grounded }],
        },
      },
      anyState: [
        { to: "air", when: ({ params: p }) => !p.grounded, priority: 10, allowSelf: false },
      ],
    });

    const handle = s.anim.defineMachine(machine);
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(s.app, handle);

    s.app.step();
    expect(currentState(s.app, e)).toBe("idle");

    params.set(e, "grounded", false);
    s.app.step();
    expect(currentState(s.app, e)).toBe("air/jump");

    // Even while !grounded remains true, allowSelf: false does not restart air/jump when inside air/fall.
    s.app.stepN(4);
    expect(currentState(s.app, e)).toBe("air/fall");

    params.set(e, "grounded", true);
    s.app.step();
    expect(currentState(s.app, e)).toBe("idle");
  });

  test("anyState respects atEnd, after, and ctx.time deterministically", () => {
    const s = setup();
    defineHoldClips(s.anim, {
      charge: { x: 0, loop: "none", length: 0.1 }, // 6 steps
      ready: { x: 10 },
      exhausted: { x: 20 },
    });

    const machine = defineMachine("timingTest", {
      params: { release: false },
      initial: "charge",
      states: {
        charge: { clip: "charge" },
        ready: { clip: "ready" },
        exhausted: { clip: "exhausted" },
      },
      anyState: [
        {
          id: "earlyRelease",
          to: "ready",
          after: 0.05, // 3 steps
          when: ({ params: p, time }) => p.release && time >= 0.05 - 1e-9,
          priority: 2,
        },
        {
          id: "timedOut",
          to: "exhausted",
          atEnd: true,
          priority: 1,
        },
      ],
    });

    const handle = s.anim.defineMachine(machine);
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(s.app, handle);

    params.set(e, "release", true);
    s.app.stepN(4); // steps 0, 1, 2 (< 3)
    expect(currentState(s.app, e)).toBe("charge");
    s.app.step(); // steps = 3 (>= 3)
    expect(currentState(s.app, e)).toBe("ready");

    // Now test atEnd in anyState without release
    const e2 = s.entity();
    s.world.add(e2, AnimationStateMachine, { machine: handle });
    s.app.stepN(7); // 0.1s = 6 steps to reach end, 7th shows final frame
    expect(currentState(s.app, e2)).toBe("charge");
    s.app.step();
    expect(currentState(s.app, e2)).toBe("exhausted");
  });

  test("extendMachine composes new params, states, and transitions without mutating base", () => {
    const base = defineMachine("baseLocomotion", {
      params: { speed: 0, grounded: true },
      initial: "idle",
      states: {
        idle: {
          clip: "idle",
          tags: ["ground"],
          transitions: [{ id: "goRun", to: "run", when: ({ params: p }) => p.speed > 0.1 }],
        },
        run: {
          clip: "run",
          transitions: [{ id: "goIdle", to: "idle", when: ({ params: p }) => p.speed <= 0.1 }],
        },
      },
      anyState: [{ id: "fall", to: "idle", when: ({ params: p }) => !p.grounded, priority: 1 }],
    });

    const baseSnapshot = JSON.stringify(base.metadata);

    const combat = extendMachine("combatHero", base, {
      params: { dashing: false, hit: "trigger" },
      states: {
        idle: {
          tags: (prev) => [...prev, "combatReady"],
          transitions: [{ id: "dashFromIdle", to: "dash", when: ({ params: p }) => p.dashing }],
        },
        dash: {
          clip: "dash",
          loop: false,
          transitions: [{ id: "dashEnd", to: "idle", atEnd: true }],
        },
        hit: {
          clip: "hit",
          loop: false,
          transitions: [{ id: "hitEnd", to: "idle", atEnd: true }],
        },
      },
      anyState: [{ id: "onHit", to: "hit", when: ({ params: p }) => p.hit, priority: 10 }],
    });

    // Base machine is completely untouched & deeply frozen
    expect(JSON.stringify(base.metadata)).toBe(baseSnapshot);
    expect(Object.keys(base.states)).toEqual(["idle", "run"]);
    expect(Object.keys(combat.states)).toEqual(["idle", "run", "dash", "hit"]);
    expect(combat.metadata.states["idle"]?.tags).toEqual(["ground", "combatReady"]);
    expect(combat.metadata.states["idle"]?.transitions.map((t) => t.id)).toEqual([
      "goRun",
      "dashFromIdle",
    ]);
    expect(combat.metadata.anyState.map((t) => t.id)).toEqual(["fall", "onHit"]);

    const s = setup();
    defineHoldClips(s.anim, {
      idle: { x: 0 },
      run: { x: 10 },
      dash: { x: 30, loop: "none", length: 0.05 },
      hit: { x: -10, loop: "none", length: 0.05 },
    });
    const handle = s.anim.defineMachine(combat);
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(s.app, handle);

    s.app.step();
    expect(currentState(s.app, e)).toBe("idle");

    // Base transition still works
    params.set(e, "speed", 1);
    s.app.step();
    expect(currentState(s.app, e)).toBe("run");

    // Extended transition from idle -> dash works
    params.set(e, "speed", 0);
    s.app.step();
    expect(currentState(s.app, e)).toBe("idle");
    params.set(e, "dashing", true);
    s.app.step();
    expect(currentState(s.app, e)).toBe("dash");

    // Extended anyState interrupt -> hit works
    params.trigger(e, "hit");
    s.app.step();
    expect(currentState(s.app, e)).toBe("hit");
  });

  test("metadata is deeply frozen and inspectable for Editor preview", () => {
    const m = defineMachine("editorPreview", {
      params: {
        speed: 0,
        mode: enumParam(["normal", "rage"], "normal"),
        hit: "trigger",
      },
      initial: "idle",
      groups: { air: "air/jump" },
      states: {
        idle: {
          clip: "hero/idle.clip.json",
          tags: ["rest"],
          transitions: [{ label: "Begin Move", to: "run", when: ({ params: p }) => p.speed > 0 }],
        },
        run: {
          blend: {
            x: "speed",
            points: {
              walk: { x: 0.5, clip: "hero/walk.clip.json" },
              sprint: { x: 1, clip: "hero/sprint.clip.json" },
            },
          },
        },
        "air/jump": { clip: "hero/jump.clip.json", loop: false },
        "air/fall": { clip: "hero/fall.clip.json" },
      },
      anyState: [{ to: "air", when: ({ params: p }) => p.mode === "rage", priority: 5 }],
    });

    expect(isDefinedMachine(m)).toBe(true);
    expect(Object.isFrozen(m)).toBe(true);
    expect(Object.isFrozen(m.metadata)).toBe(true);
    expect(Object.isFrozen(m.metadata.params)).toBe(true);
    expect(Object.isFrozen(m.metadata.params["mode"]?.values)).toBe(true);
    expect(Object.isFrozen(m.metadata.states)).toBe(true);
    expect(Object.isFrozen(m.metadata.states["idle"]?.tags)).toBe(true);
    expect(Object.isFrozen(m.metadata.transitions)).toBe(true);
    expect(Object.isFrozen(m.metadata.anyState)).toBe(true);

    expect(m.metadata.params["mode"]).toEqual({
      name: "mode",
      kind: "enum",
      defaultValue: "normal",
      values: ["normal", "rage"],
    });
    expect(m.metadata.states["run"]?.clips).toEqual([
      "hero/walk.clip.json",
      "hero/sprint.clip.json",
    ]);
    expect(m.metadata.states["idle"]?.transitions[0]).toMatchObject({
      label: "Begin Move",
      from: "idle",
      to: "run",
      hasCondition: true,
    });
    expect(m.metadata.anyState[0]).toMatchObject({
      from: "*",
      to: "air",
      allowSelf: false,
      priority: 5,
    });
  });

  test("eager validation rejects invalid initial, unknown targets, empty states, bad numbers, and duplicates", () => {
    expect(() =>
      defineMachine({
        initial: "missing" as never,
        states: { idle: { clip: "idle" } },
      }),
    ).toThrow(/unknown initial state "missing"/);

    expect(() =>
      defineMachine({
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            transitions: [{ to: "nowhere" as never, atEnd: true }],
          },
        },
      }),
    ).toThrow(/unknown target state "nowhere"/);

    expect(() =>
      defineMachine({
        initial: "idle",
        states: { idle: { clip: "idle" } },
        anyState: [{ to: "ghost" as never, atEnd: true }],
      }),
    ).toThrow(/unknown target state "ghost"/);

    expect(() =>
      defineMachine({
        initial: "" as never,
        states: {},
      }),
    ).toThrow(/at least one state/);

    expect(() =>
      defineMachine({
        initial: "" as never,
        states: { "": { clip: "idle" } },
      }),
    ).toThrow(/not a valid state name/);

    expect(() =>
      defineMachine({
        initial: "air",
        states: { air: { clip: "air" }, "air/jump": { clip: "jump" } },
      }),
    ).toThrow(/a group cannot also be a state/);

    expect(() =>
      defineMachine({
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            transitions: [
              { id: "dup", to: "idle", atEnd: true },
              { id: "dup", to: "idle", after: 1 },
            ],
          },
        },
      }),
    ).toThrow(/duplicate transition id "dup"/);

    expect(() => enumParam(["a", "a"])).toThrow(/duplicate enum value "a"/);

    expect(() =>
      defineMachine({
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            transitions: [{ to: "idle", after: -0.5 }],
          },
        },
      }),
    ).toThrow(/non-negative finite number/);

    expect(() =>
      defineMachine({
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            transitions: [{ to: "idle", atEnd: true, priority: Number.POSITIVE_INFINITY }],
          },
        },
      }),
    ).toThrow(/finite number/);

    expect(() =>
      defineMachine({
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            transitions: [{ to: "idle", atEnd: true, fade: -1 }],
          },
        },
      }),
    ).toThrow(/non-negative finite number/);

    expect(() =>
      defineMachine({
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            transitions: [{ to: "idle", atEnd: false }],
          },
        },
      }),
    ).toThrow(/must specify at least one of/);
  });

  test("enforces compile-time TypeScript checks on states, targets, and parameters", () => {
    const m = defineMachine("typed", {
      params: {
        speed: 0,
        stunned: false,
        hit: "trigger",
        stance: enumParam(["idle", "combat"]),
      },
      initial: "idle",
      states: {
        idle: {
          clip: "idle",
          transitions: [
            {
              to: "run",
              when: ({ params: p }) => p.speed > 0 && !p.stunned && p.stance === "combat",
            },
          ],
        },
        run: { clip: "run", speed: "speed" },
      },
    });

    const _typecheckOnly = () => {
      defineMachine({
        params: { speed: 0 },
        // @ts-expect-error invalid initial state
        initial: "idel",
        states: { idle: { clip: "idle" } },
      });

      defineMachine({
        params: { speed: 0 },
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            // @ts-expect-error unknown target state
            transitions: [{ to: "missing", when: ({ params: p }) => p.speed > 0 }],
          },
        },
      });

      defineMachine({
        params: { speed: 0 },
        initial: "idle",
        states: {
          idle: {
            clip: "idle",
            // @ts-expect-error unknown parameter on ctx.params
            transitions: [{ to: "idle", when: ({ params: p }) => p.nonExistent > 0 }],
          },
        },
      });

      const s = setup();
      const handle = s.anim.defineMachine(m);
      const e = s.entity();
      const params = machineParameters(s.app, handle);
      // @ts-expect-error wrong type for number param
      params.set(e, "speed", true);
      // @ts-expect-error invalid enum member
      params.set(e, "stance", "stealth");
      // @ts-expect-error triggers cannot be set
      params.set(e, "hit", true);
      // @ts-expect-error speed is not a trigger
      params.trigger(e, "speed");
    };
    void _typecheckOnly;

    expect(m.name).toBe("typed");
  });

  test("snapshot and rollback replay identically, and startup registration supports record & replaceMachine", () => {
    const anon = defineMachine({
      params: { speed: 0, stunned: false, dashing: false, hit: "trigger" },
      initial: "idle",
      states: {
        idle: {
          clip: "idle",
          transitions: [
            {
              to: "run",
              when: ({ params: p }) => (p.speed > 0.1 && !p.stunned) || p.dashing,
              fade: 0.1,
            },
          ],
        },
        run: {
          clip: "run",
          transitions: [{ to: "idle", when: ({ params: p }) => p.speed <= 0.1 && !p.dashing }],
        },
        hit: {
          clip: "hit",
          loop: false,
          transitions: [{ to: "idle", atEnd: true }],
        },
      },
      anyState: [{ to: "hit", when: ({ params: p }) => p.hit, priority: 10 }],
    });

    const app = buildTestApp(
      createApp({ stepRate: 60, deterministic: true, rollback: true, maxEntities: 32 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(animationPlugin({ machines: { hero: anon } })),
    );

    const anim = app.get(Animations);
    defineHoldClips(anim, {
      idle: { x: 0 },
      run: { x: 10 },
      hit: { x: 50, loop: "none", length: 0.1 },
    });

    const handle = anim.defineMachine("hero", anon);
    expect(anim.machine("hero")).toBe(handle as number);
    const e = app.world.spawn();
    addTransform(app.world, e);
    app.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(app, handle);

    // Re-registering with the same machine is idempotent; registering a different one throws
    expect(anim.defineMachine("hero", anon)).toBe(handle);
    const other = extendMachine("hero", anon, { params: { extra: false } });
    expect(() => anim.defineMachine("hero", other)).toThrow(/already defined differently/);

    params.set(e, "speed", 1);
    app.stepN(3);
    params.set(e, "speed", 0);
    params.trigger(e, "hit");
    const snap = app.world.snapshot();

    const runTrace = () => {
      const steps = trace(app, 10);
      return {
        steps,
        state: currentState(app, e),
        x: app.world.getField(e, Transform2D, "x"),
      };
    };

    const first = runTrace();
    app.world.restore(snap);
    expect(runTrace()).toEqual(first);
    expect(first.state).toBe("idle");

    // Hot-swap via replaceMachine preserves state & compatible parameters
    const upgraded = extendMachine("hero", anon, {
      params: { speed: 0, stunned: false, dashing: false, hit: "trigger" },
      states: {
        run: {
          clip: "run",
          transitions: [{ to: "hit", when: ({ params: p }) => p.stunned }],
        },
      },
    });
    anim.replaceMachine("hero", upgraded);
    params.set(e, "speed", 1);
    app.step();
    expect(currentState(app, e)).toBe("run");
    params.set(e, "stunned", true);
    app.step();
    expect(currentState(app, e)).toBe("hit");
  });

  test("startup machines validation rejects unnamed array entries, duplicate names, and unnamed anim.machine()", () => {
    const anon = defineMachine({
      initial: "idle",
      states: { idle: { clip: "idle" } },
    });
    const namedA = defineMachine("dup", {
      initial: "idle",
      states: { idle: { clip: "idle" } },
    });
    const namedB = defineMachine("dup", {
      initial: "idle",
      states: { idle: { clip: "idle" } },
    });

    expect(() =>
      buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(animationPlugin({ machines: [anon as never] })),
      ),
    ).toThrow(/requires named machines/);

    expect(() =>
      buildTestApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(animationPlugin({ machines: [namedA, namedB] })),
      ),
    ).toThrow(/duplicate machine name "dup"/);

    const s = setup();
    expect(() => s.anim.machine(anon as never)).toThrow(/has no name/);
  });

  test("high-priority anyState with allowSelf: false holds its target state against lower-priority transitions", () => {
    const s = setup();
    defineHoldClips(s.anim, {
      idle: { x: 0 },
      hit: { x: 10, loop: "none", length: 0.05 },
      dead: { x: -1, loop: "none", length: 0.05 }, // 3 steps
    });

    const machine = defineMachine("holdTest", {
      params: { hp: 3, hit: "trigger" },
      initial: "idle",
      states: {
        idle: { clip: "idle" },
        hit: { clip: "hit", transitions: [{ to: "idle", atEnd: true }] },
        // Local low-priority exit transition should be blocked while `die` holds `dead`
        dead: { clip: "dead", transitions: [{ to: "idle", atEnd: true, priority: 0 }] },
      },
      anyState: [
        {
          id: "die",
          to: "dead",
          when: ({ params: p }) => p.hp <= 0,
          priority: 100,
          allowSelf: false,
        },
        {
          id: "takeHit",
          to: "hit",
          when: ({ params: p }) => p.hit,
          priority: 10,
          allowSelf: false,
        },
      ],
    });

    const handle = s.anim.defineMachine(machine);
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(s.app, handle);
    const changes: string[] = [];
    s.app.onStepEvent(AnimationStateChanged, (ev) => changes.push(`${ev.from}->${ev.to}`));

    s.app.step();
    expect(currentState(s.app, e)).toBe("idle");

    // Enter dead with hp <= 0
    params.set(e, "hp", 0);
    s.app.step();
    expect(currentState(s.app, e)).toBe("dead");
    expect(changes).toEqual(["idle->dead"]);

    // Lower-priority `takeHit` and local `dead -> idle` atEnd must NOT pull out or oscillate
    for (let i = 0; i < 6; i++) {
      params.trigger(e, "hit");
      s.app.step();
      expect(currentState(s.app, e)).toBe("dead");
    }
    expect(changes).toEqual(["idle->dead"]);

    // Once hp recovers (> 0), `die` no longer holds and `dead -> idle` (atEnd already true) proceeds
    params.set(e, "hp", 1);
    s.app.step();
    expect(currentState(s.app, e)).toBe("idle");
    expect(changes).toEqual(["idle->dead", "dead->idle"]);
  });

  test("strictly validates extendMachine patches, applies clip `at` patches, and rejects state keys in add.base/delta", () => {
    const base = defineMachine("base", {
      params: { pitch: 0, weight: 1 },
      initial: "aim",
      states: {
        aim: { clip: "aim" },
      },
    });

    // Reject unknown top-level keys, non-string/empty patch.name, and unknown state patch keys
    expect(() => extendMachine(base, { unknownTop: true } as never)).toThrow(/unknown property/);
    expect(() => extendMachine("variant", base, { name: "other" } as never)).toThrow(
      /unknown property/,
    );
    expect(() => extendMachine(base, { name: 123 as never })).toThrow(
      /machine name must be a non-empty string/,
    );
    expect(() => extendMachine(base, { name: "   " })).toThrow(
      /machine name must be a non-empty string/,
    );
    expect(() => extendMachine(base, { states: { aim: { bogusKey: 42 } as never } })).toThrow(
      /unknown property/,
    );

    // Reject state-level keys inside add.base and add.delta
    expect(() =>
      defineMachine({
        initial: "pose",
        states: {
          pose: {
            add: {
              base: { clip: "aim", loop: false } as never,
              delta: { clip: "aim" },
            },
          },
        },
      }),
    ).toThrow(/unknown property/);
    expect(() =>
      defineMachine({
        initial: "pose",
        states: {
          pose: {
            add: {
              base: { clip: "aim" },
              delta: { clip: "aim", speed: 2 } as never,
            },
          },
        },
      }),
    ).toThrow(/unknown property/);

    // Properly apply and clear `at` patches on existing state clips
    const withAt = extendMachine("withAt", base, {
      states: {
        aim: { at: "pitch" },
      },
    });
    expect(withAt.metadata.states["aim"]?.motion).toEqual({
      kind: "clip",
      clip: "aim",
      at: "pitch",
    });

    const clearedAt = extendMachine("clearedAt", withAt, {
      states: {
        aim: { at: undefined },
      },
    });
    expect(clearedAt.metadata.states["aim"]?.motion).toEqual({
      kind: "clip",
      clip: "aim",
    });

    // Runtime check that patched `at: "pitch"` samples the clip at the parameter time
    const s = setup();
    s.anim.defineClip(
      "aim",
      clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } }),
    );
    const handle = s.anim.defineMachine(withAt);
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(s.app, handle);
    params.set(e, "pitch", 0.5);
    s.app.step();
    expect(s.x(e)).toBeCloseTo(30, 4);
  });

  test("soundEnd honors State.loop overrides for stopWithClip sounds", () => {
    const runSoundCase = (clipLoop: LoopMode, stateLoop: boolean, steps: number) => {
      const device = silentAudio();
      const lasting: AudioBackend<never, Assets> = {
        ...device,
        create: (host) => device.create({ ...host, voiceEnded() {} }),
      };
      const s = setup({}, undefined, undefined, lasting);
      s.anim.defineClip(
        "charge",
        clip({
          loop: clipLoop,
          length: 0.2,
          sounds: { hum: { stopWithClip: true, keys: { 0.05: "hum.mp3" } } },
        }),
      );
      const m = defineMachine("soundMachine", {
        initial: "charge",
        states: { charge: { clip: "charge", loop: stateLoop } },
      });
      const handle = s.anim.defineMachine(m);
      const e = s.entity();
      s.world.add(e, AnimationStateMachine, { machine: handle });
      for (let i = 0; i < steps; i++) s.app.frame(s.app.stepDt);
      s.app.frame(0);
      return device.calls.map(({ type }) => type).filter((t) => t === "start" || t === "stop");
    };

    // Clip has loop: "loop", state overrides loop: false ("none") -> stops when clip ends
    expect(runSoundCase("loop", false, 14)).toEqual(["start", "stop"]);

    // Clip has loop: "none", state overrides loop: true ("loop") -> continues looping without stopping
    expect(runSoundCase("none", true, 14)).toEqual(["start"]);

    // Hot-replacing the machine keeps `stopWithClip` evaluating against the new machine definition
    const device = silentAudio();
    const lasting: AudioBackend<never, Assets> = {
      ...device,
      create: (host) => device.create({ ...host, voiceEnded() {} }),
    };
    const s = setup({}, undefined, undefined, lasting);
    s.anim.defineClip(
      "charge",
      clip({
        loop: "loop",
        length: 0.2,
        sounds: { hum: { stopWithClip: true, keys: { 0.05: "hum.mp3" } } },
      }),
    );
    s.anim.defineClip("idle", clip({ loop: "loop", length: 0.2 }));
    const initial = defineMachine("hotSound", {
      initial: "charge",
      states: {
        // State indices change when "alpha" is added below; name-based & fresh machine lookup must survive
        charge: { clip: "charge", loop: true },
      },
    });
    const replaced = defineMachine("hotSound", {
      initial: "alpha",
      states: {
        alpha: { clip: "idle" },
        charge: { clip: "charge", loop: false },
      },
    });
    const handle = s.anim.defineMachine(initial);
    const e = s.entity();
    s.world.add(e, AnimationStateMachine, { machine: handle });
    for (let i = 0; i < 5; i++) s.app.frame(s.app.stepDt);
    s.app.frame(0);
    expect(
      device.calls.map(({ type }) => type).filter((t) => t === "start" || t === "stop"),
    ).toEqual(["start"]);

    s.anim.replaceMachine("hotSound", replaced);
    for (let i = 0; i < 10; i++) s.app.frame(s.app.stepDt);
    s.app.frame(0);
    expect(
      device.calls.map(({ type }) => type).filter((t) => t === "start" || t === "stop"),
    ).toEqual(["start", "stop"]);
  });

  test("RootMotion2D updateMachine passes pre-advance ctx.normalizedTime matching ctx.time and ctx.atEnd", () => {
    const observed: {
      readonly time: number;
      readonly normalizedTime: number;
      readonly atEnd: boolean;
    }[] = [];

    let stepCount = 0;
    const s = setup({}, () => {
      stepCount++;
      if (stepCount === 7 && params) params.set(e, "go", true);
    });
    s.anim.defineClip(
      "stepClip",
      clip({
        loop: "none",
        length: 0.1, // 6 steps
        tracks: { "Transform2D.x": { keys: { 0: 0, 0.1: 60 } } },
      }),
    );
    s.anim.defineClip(
      "done",
      clip({ loop: "loop", tracks: { "Transform2D.x": { keys: { 0: 0 } } } }),
    );

    const machine = defineMachine("rootMotionCtx", {
      params: { go: false },
      initial: "move",
      states: {
        move: {
          clip: "stepClip",
          transitions: [
            {
              to: "done",
              when: (ctx) => {
                if (ctx.params.go) {
                  observed.push({
                    time: ctx.time,
                    normalizedTime: ctx.normalizedTime,
                    atEnd: ctx.atEnd,
                  });
                }
                return ctx.params.go;
              },
            },
          ],
        },
        done: { clip: "done" },
      },
    });

    const handle = s.anim.defineMachine(machine);
    const e = s.entity();
    s.world.add(e, RootMotion2D);
    s.world.add(e, AnimationStateMachine, { machine: handle });
    const params = machineParameters(s.app, handle);

    s.app.stepN(7);
    expect(currentState(s.app, e)).toBe("done");
    expect(observed).toHaveLength(1);
    // At step 7 updateMachine (after advanceMachine reached m.time = 6000 / m.ended = true),
    // pre-advance state has steps = 5, atEnd = false, normalizedTime = 5/6 (not 1.0!).
    expect(observed[0]!.atEnd).toBe(false);
    expect(observed[0]!.time).toBeCloseTo(5 * s.app.stepDt, 9);
    expect(observed[0]!.normalizedTime).toBeCloseTo(5 / 6, 9);
  });
});
