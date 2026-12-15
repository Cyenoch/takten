import { describe, expect, test } from "bun:test";
import { defineComponent, defineEvent, f64, NULL_ENTITY, Read } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { ComponentRegistry } from "@takten/scene";
import { Sprite, spritePlugin } from "@takten/sprite";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Effect } from "effect";

import { authoring as animationAuthoring } from "./authoring";
import { compileAnimations, machineTypes } from "./documents";
import {
  AnimationFinished,
  AnimationStateChanged,
  AnimationStateMachine,
  Animations,
  animationPlugin,
  currentState,
  machineParameters,
} from "./index";

/**
 * End-to-end runnable sample for `AnimationStateMachine` (`*.machine.json`).
 *
 * Demonstrates:
 * 1. Authoring `.clip.json` and `.machine.json` assets (idle -> run -> hit -> idle/run).
 * 2. Compiling animation JSON files and wiring `animationPlugin({ readText, events, names })`.
 * 3. Driving parameters from an `update` system via `machineParameters(app, handle)`.
 * 4. Priority interrupt mid-crossfade, exit-time (`atEnd`) recovery, `AnimationStateChanged` /
 *    `AnimationFinished` events, and deterministic snapshot/restore.
 */

const HitEvent = defineEvent("HitEvent", () => ({ entity: NULL_ENTITY, stagger: false }));
const CharacterMotion = defineComponent("CharacterMotion", {
  speed: f64(0),
  hitQueued: f64(0),
});

const SAMPLE_FILES: Record<string, string> = {
  "hero/idle.clip.json": JSON.stringify({
    length: 0.2,
    loop: "loop",
    tracks: {
      "Transform2D.y": { keys: { "0": 0, "0.1": 2, "0.2": 0 } },
    },
  }),
  "hero/run.clip.json": JSON.stringify({
    length: 0.2,
    loop: "loop",
    tracks: {
      "Transform2D.y": { keys: { "0": 10, "0.1": 14, "0.2": 10 } },
    },
  }),
  "hero/hit.clip.json": JSON.stringify({
    length: 0.1,
    loop: "none",
    tracks: {
      "Transform2D.y": { keys: { "0": 50, "0.1": 40 } },
      "Sprite.flipX": { keys: { "0": true } },
    },
    events: {
      impact: { event: "HitEvent", keys: { "0": { stagger: true } } },
    },
  }),
  "hero/hero.machine.json": JSON.stringify({
    parameters: {
      speed: 0,
      hit: "trigger",
    },
    start: "idle",
    states: {
      idle: { clip: "hero/idle.clip.json" },
      run: { clip: "hero/run.clip.json" },
      hit: { clip: "hero/hit.clip.json" },
    },
    transitions: {
      startRun: { from: "idle", to: "run", when: "speed > 0.1", duration: 0.1 },
      stopRun: { from: "run", to: "idle", when: "speed <= 0.1", duration: 0.1 },
      takeHit: { from: "*", to: "hit", when: "hit", priority: 2, duration: 0.05 },
      recoverToRun: {
        from: "hit",
        to: "run",
        atEnd: true,
        when: "speed > 0.1",
        priority: 1,
        duration: 0.05,
      },
      recoverToIdle: {
        from: "hit",
        to: "idle",
        atEnd: true,
        duration: 0.05,
      },
    },
  }),
};

const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
  transformAuthoring,
  spriteAuthoring,
  animationAuthoring,
);
const schema = { registry, events: [HitEvent] };

async function runSampleCharacterApp() {
  const compiled = await compileAnimations(
    schema,
    async (path) => SAMPLE_FILES[path]!,
    Object.keys(SAMPLE_FILES),
  );

  const app = buildTestApp(
    createApp({ stepRate: 60, deterministic: true, rollback: true, maxEntities: 32 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(
        animationPlugin({
          events: [HitEvent],
          names: registry.nameLists,
          readText: (path) =>
            compiled[path]
              ? Effect.succeed(JSON.stringify(compiled[path]))
              : Effect.fail(new Error(`Missing compiled animation asset: ${path}`)),
        }),
      )
      .component(CharacterMotion)
      .system("update", "character.animate", (a) => {
        const q = a.world.query(Read(CharacterMotion), AnimationStateMachine);
        const [motion] = q.cursors;
        const machineHandle = a.get(Animations).machine("hero/hero.machine.json");
        let params: ReturnType<typeof machineParameters> | undefined;
        return (world) => {
          params ??= machineParameters(a, machineHandle);
          for (let i = 0, n = q.count(); i < n; i++) {
            const e = q.seek(i);
            params.set(e, "speed", motion.speed);
            if (motion.hitQueued !== 0) {
              params.trigger(e, "hit");
              world.setField(e, CharacterMotion, "hitQueued", 0);
            }
          }
        };
      }),
  );

  const anim = app.get(Animations);
  const heroMachine = anim.machine("hero/hero.machine.json");
  await runTest(app.get(Assets).whenLoaded([heroMachine]));

  const hero = app.world.spawn();
  addTransform(app.world, hero);
  app.world.add(hero, Sprite);
  app.world.add(hero, CharacterMotion, { speed: 0, hitQueued: 0 });
  app.world.add(hero, AnimationStateMachine, { machine: heroMachine });

  return { app, hero, heroMachine, compiled };
}

describe("AnimationStateMachine (.machine.json) end-to-end sample", () => {
  test("drives idle -> run -> hit interrupt -> exit-time recovery -> idle with events", async () => {
    const { app, hero } = await runSampleCharacterApp();
    const { world } = app;

    const transitions: string[] = [];
    const finished: string[] = [];
    const hits: boolean[] = [];
    app.onStepEvent(AnimationStateChanged, (ev) => transitions.push(`${ev.from}->${ev.to}`));
    app.onStepEvent(AnimationFinished, (ev) => finished.push(ev.state));
    app.onStepEvent(HitEvent, (ev) => hits.push(ev.stagger));

    // Step 1: starts in "idle" at t=0.
    app.step();
    expect(currentState(app, hero)).toBe("idle");
    expect(world.getField(hero, Transform2D, "y")).toBe(0);

    // Step 2-4: accelerate -> transitions idle -> run (6-step 0.1s crossfade), interrupted halfway by hit!
    world.setField(hero, CharacterMotion, "speed", 1);
    app.stepN(2);
    expect(currentState(app, hero)).toBe("run");
    expect(transitions).toEqual(["idle->run"]);
    const midBlendY = world.getField(hero, Transform2D, "y");
    expect(midBlendY).toBeGreaterThan(0);
    expect(midBlendY).toBeLessThan(10);

    // Trigger hit mid-crossfade (priority 2 interrupts run -> hit with 0.05s = 3-step crossfade).
    world.setField(hero, CharacterMotion, "hitQueued", 1);
    world.setField(hero, CharacterMotion, "speed", 0);
    app.step();
    expect(currentState(app, hero)).toBe("hit");
    expect(transitions).toEqual(["idle->run", "run->hit"]);
    expect(hits).toEqual([true]);
    // Sprite.flipX switched when entering hit; y blends smoothly toward hit pose instead of snapping.
    expect(world.getField(hero, Sprite, "flipX")).toBe(true);
    expect(world.getField(hero, Transform2D, "y")).toBeGreaterThan(midBlendY);
    expect(world.getField(hero, Transform2D, "y")).toBeLessThan(50);

    // Triggering hit again while already in hit holds the hit state instead of restarting it.
    world.setField(hero, CharacterMotion, "hitQueued", 1);
    app.stepN(6); // hit clip length is 0.1s = 6 steps; reaches end on step 7 of hit.
    expect(currentState(app, hero)).toBe("hit");
    expect(finished).toEqual(["hit"]);
    // Final frame of hit clip (y = 40) is shown before exit-time transition fires.
    expect(world.getField(hero, Transform2D, "y")).toBeCloseTo(40, 6);

    // Next step: `atEnd: true` fires recoverToIdle (since speed === 0) with 0.05s crossfade.
    app.stepN(3);
    expect(currentState(app, hero)).toBe("idle");
    expect(transitions).toEqual(["idle->run", "run->hit", "hit->idle"]);
    expect(world.getField(hero, Transform2D, "y")).toBeLessThan(5);
  });

  test("atEnd branches to run when speed stays above threshold and replays identically after rollback", async () => {
    const { app, hero } = await runSampleCharacterApp();
    const { world } = app;

    world.setField(hero, CharacterMotion, "speed", 1);
    world.setField(hero, CharacterMotion, "hitQueued", 1);
    app.stepN(2);
    expect(currentState(app, hero)).toBe("hit");

    const snapshot = world.snapshot();
    const runForward = () => {
      const states: string[] = [];
      for (let i = 0; i < 12; i++) {
        app.step();
        states.push(currentState(app, hero));
      }
      return { states, hash: world.stateHash(), y: world.getField(hero, Transform2D, "y") };
    };

    const first = runForward();
    expect(first.states.at(-1)).toBe("run");

    world.restore(snapshot);
    expect(runForward()).toEqual(first);
  });

  test("machineTypes emits typed parameter declarations from compiled .machine.json", async () => {
    const { compiled } = await runSampleCharacterApp();
    const map = new Map<string, string>(
      Object.entries(compiled).map(([path, data]) => [path, JSON.stringify(data)]),
    );
    const dts = machineTypes(map);
    expect(dts).toContain(`"hero/hero.machine.json": { "hit": "trigger"; "speed": number; };`);
  });
});
