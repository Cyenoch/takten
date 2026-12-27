import { defineComponent, defineRawResource, f32 } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  button,
  defineActions,
  inputPlugin,
  inputResource,
  POINTER3D_TAG,
  writePointer3DSample,
} from "@takten/input";
import { createRecorder, ReplayError, replayPlugin } from "@takten/replay";
import { BodyType, Collider2D, physics2dPlugin, RigidBody2D, Velocity2D } from "@takten/physics2d";
import {
  addTransform,
  ChildOf,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "@takten/transform";
import { createSandboxStorage } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { expect, test } from "bun:test";
import { Effect } from "effect";

import { backendOf } from "../../../../../backends/physics2d-rapier/src/backend";
import { newInstance } from "../../../../../backends/physics2d-rapier/src/testing/instances";
import { Timeline, type Write } from "./timeline";

const Input = defineRawResource("TestInput", 4);
const Mover = defineComponent("Mover", { x: f32(0), speed: f32(1) });

/** Something that moves with its speed and the player's input, and a child that hangs on it. */
async function game(prepare: (app: App) => void = () => {}) {
  // A clock that stands still: states are kept every 60 steps, however loaded the machine is.
  const timeline = new Timeline({
    inputs: [Input],
    contentHash: "a",
    codeHash: "b",
    checkpoints: { now: () => 0 },
  });
  const app = createApp()
    .use(transformPlugin)
    .component(Mover)
    .resource(Input)
    .beforeStep("input.sample", ({ world }) => {
      return ({ stepIndex }) => {
        const bytes = world.rawResource(Input);
        bytes[0] = stepIndex % 7;
      };
    })
    .system("update", "move", ({ world }) => () => {
      const input = world.readRawResource(Input)[0] as number;
      world.query(Mover).each((entity) => {
        const { x, speed } = world.get(entity, Mover);
        world.setField(entity, Mover, "x", x + speed + input / 8);
      });
    });
  for (const plugin of timeline.plugins) app.use(plugin);
  const built = buildTestApp(app);
  const { world } = built;
  const [entity, child] = [world.spawn(), world.spawn()];
  world.add(entity, Mover);
  addTransform(world, entity);
  addTransform(world, child, { x: 5 });
  world.relate(child, ChildOf, entity);
  prepare(built);
  timeline.begin(built);
  const speed = (value: number) =>
    ({ entity, component: Mover, field: "speed", value }) as unknown as Write;
  return { timeline, app: built, world, entity, child, speed };
}

type Game = Awaited<ReturnType<typeof game>>;

const look = ({ world, entity, app }: Game) => ({
  step: app.stepIndex,
  hash: world.stateHash(),
  ...world.get(entity, Mover),
});

/** Plays to `end` and remembers every state on the way. */
function play(of: Game, end: number) {
  const states = [];
  for (let step = of.app.stepIndex; step < end; step++) {
    of.timeline.next();
    if (of.app.stepIndex !== step + 1)
      throw new Error(`Playback stopped at step ${step} before ${end}`);
    states.push(look(of));
  }
  return states;
}

test("first jumps publish one signed delta from the live cursor, including a retained start", () => {
  for (const end of [10, 50]) {
    const timeline = new Timeline({ inputs: [], contentHash: "a", codeHash: "b", keepSteps: 10 });
    const builder = createApp();
    for (const plugin of timeline.plugins) builder.use(plugin);
    const app = buildTestApp(builder);
    timeline.begin(app);
    app.stepN(end);
    const start = end - 10;
    expect(timeline.first).toBe(start);
    const movements: number[][] = [];
    app.onTimelineSeek((delta) => movements.push([app.stepIndex, delta]));
    const epoch = app.timelineEpoch;
    timeline.seek(start);
    expect(movements).toEqual([[start, -10]]);
    expect(app.timelineEpoch).toBe(epoch + 1);
    timeline.seek(start);
    timeline.seek(end);
    timeline.seek(end);
    expect(movements).toEqual([
      [start, -10],
      [end, 10],
    ]);
    timeline.seek(end - 2);
    timeline.seek(end - 3);
    expect(movements.slice(2)).toEqual([
      [end - 2, -2],
      [end - 3, -1],
    ]);
  }
});

test("an input-free App can rewind and return to live play", () => {
  const timeline = new Timeline({ inputs: [], contentHash: "a", codeHash: "b" });
  const builder = createApp();
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  timeline.begin(app);
  app.stepN(3);
  timeline.seek(1);
  timeline.returnToLive();
  expect(timeline.next()).toBeNull();
  expect(timeline.step).toBe(4);
  expect(timeline.inputSpans).toBeUndefined();
});

test("retained input spans use player blocks and ignore unrelated recorded resources", () => {
  const actions = defineActions(
    { jump: button({ keys: ["Space"] }) },
    { players: 2, defaults: [{}, { jump: ["KeyJ"] }] },
  );
  const missing = defineRawResource("Absent", 8);
  const { input } = headlessForTests();
  const timeline = new Timeline({
    inputs: [missing, Input, actions.resource],
    contentHash: "a",
    codeHash: "b",
    keepSteps: 3,
  });
  const builder = createApp().resource(Input).use(inputPlugin(actions, input));
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  timeline.begin(app);
  app.world.rawResource(Input).fill(255);
  app.step();
  expect(timeline.inputSpans).toEqual([]);
  input.emit({ type: "keydown", code: "KeyJ" });
  app.stepN(3);
  input.emit({ type: "keydown", code: "Space" });
  app.stepN(2);
  expect(timeline.first).toBe(3);
  const kept = [
    { first: 4, end: 4, label: "P2 · jump" },
    { first: 5, end: 6, label: "P1 · jump / P2 · jump" },
  ];
  expect(timeline.inputSpans).toEqual(kept);
  timeline.loadReplayRecording(timeline.masterRecording());
  timeline.seek(4);
  expect(timeline.inputSpans).toEqual(kept);
});

test("disposing a timeline in replay releases only previously active samplers", async () => {
  const { timeline, app } = await game();
  app.registerStepHook("scenes.sample", () => {});
  app.setStepHookEnabled("scenes.sample", false);
  app.stepN(3);
  timeline.seek(1);
  expect(timeline.snapshotAtOrBefore(1)).not.toBeNull();
  timeline.dispose();
  timeline.dispose();
  expect(timeline.snapshotAtOrBefore(1)).toBeNull();
  expect(app.stepHookEnabled("input.sample")).toBe(true);
  expect(app.stepHookEnabled("scenes.sample")).toBe(false);
});

test("scrubbing shows what was played, with the values that were written on the way", async () => {
  const of = await game();
  const { timeline, speed } = of;
  timeline.write([speed(3)], { paused: true });
  const states = play(of, 130);
  timeline.write([speed(0.5)], { paused: true });
  states.splice(-1, 1, look(of));
  states.push(...play(of, 200));
  for (const step of [70, 199, 1, 130, 129, 131, 200]) {
    timeline.seek(step);
    expect(look(of)).toEqual(states[step - 1] as (typeof states)[0]);
  }
  expect([timeline.first, timeline.end]).toEqual([0, 200]);
});

test("R-6: paused writes keep masterInputs intact, and only explicit takeover branches recorded future", async () => {
  const of = await game();
  const { timeline, speed, world, entity } = of;
  play(of, 20);
  timeline.write([speed(9)], { paused: true });
  play(of, 40);
  timeline.seek(10);
  expect(world.get(entity, Mover).speed).toBe(1);
  timeline.write([speed(2)], { paused: true });
  // Paused write does NOT truncate timeline.end (masterInputs preserved).
  expect(timeline.end).toBe(40);
  // Stepping while still in replay uses recorded master inputs with speed=2 from step 10 onward.
  timeline.next();
  expect(world.get(entity, Mover).speed).toBe(2);
  expect(timeline.end).toBe(40);
  // Taking over from step 10 branches the future at 10.
  timeline.seek(10);
  timeline.takeOver();
  expect(timeline.end).toBe(10);
  const states = play(of, 40);
  expect(states.map((state) => state.speed)).toEqual(states.map(() => 2));
  timeline.seek(5);
  expect(world.get(entity, Mover).speed).toBe(1);
  for (const step of [40, 11, 25]) {
    timeline.seek(step);
    expect(look(of)).toEqual(states[step - 11] as (typeof states)[0]);
  }
  expect([timeline.first, timeline.end]).toEqual([0, 40]);
});

test("R-6: 300-step play + scrub + retroactive-initial & step-override never shorten timeline.end", async () => {
  const of = await game();
  const { timeline, speed, world, entity } = of;
  play(of, 300);
  expect(timeline.end).toBe(300);

  // Scrub back to 120 and apply a retroactive-initial edit (initialScenePatch).
  timeline.seek(120);
  timeline.write([{ ...speed(5), scope: { kind: "retroactive-initial" } }], { paused: true });
  expect([timeline.step, timeline.end]).toEqual([120, 300]);
  expect(world.get(entity, Mover).speed).toBe(5);

  // Scrub forward to 250 along preserved masterInputs: keeps retroactive-initial speed=5.
  timeline.seek(250);
  expect([timeline.step, timeline.end, world.get(entity, Mover).speed]).toEqual([250, 300, 5]);

  // Scrub back to 150 and inject a step-override keyframe at step 150.
  timeline.seek(150);
  timeline.write([{ ...speed(12), scope: { kind: "step-override", step: 150 } }], { paused: true });
  expect([timeline.step, timeline.end, timeline.overrideSteps()]).toEqual([150, 300, [150]]);
  expect(world.get(entity, Mover).speed).toBe(12);

  // Scrubbing before 150 preserves speed=5; scrubbing to 200 sees speed=12 from step 150.
  timeline.seek(100);
  expect(world.get(entity, Mover).speed).toBe(5);
  timeline.seek(200);
  expect(world.get(entity, Mover).speed).toBe(12);
  expect(timeline.end).toBe(300);
});

test("R-7: paused Transform2D write updates GlobalTransform2D immediately without patching PrevGlobalTransform2D", async () => {
  const { timeline, world, entity, child } = await game();
  timeline.next();
  const prevBefore = world.get(child, PrevGlobalTransform2D).tx;
  const x = { entity, component: Transform2D, field: "x", value: 100 } as unknown as Write;
  timeline.write([x], { paused: true });
  expect(world.get(child, GlobalTransform2D).tx).toBe(105);
  expect(world.get(child, PrevGlobalTransform2D).tx).toBe(prevBefore);
  timeline.seek(1);
  expect(world.get(child, GlobalTransform2D).tx).toBe(105);
  timeline.seek(0);
  timeline.seek(1);
  expect(world.get(child, GlobalTransform2D).tx).toBe(105);
  timeline.takeOver();
  timeline.next();
  for (const matrix of [GlobalTransform2D, PrevGlobalTransform2D]) {
    expect(world.get(child, matrix).tx).toBe(105);
  }
});

test("a write that is taken back while the game is paused leaves nothing behind", async () => {
  const { timeline, world, entity } = await game();
  timeline.next();
  world.setField(entity, Transform2D, "x", 7);
  timeline.next();
  // On its way: what is drawn lies between the two.
  const { tx } = world.get(entity, PrevGlobalTransform2D);
  expect([tx, world.get(entity, GlobalTransform2D).tx]).toEqual([0, 7]);
  const before = world.stateHash();
  const x = { entity, component: Transform2D, field: "x", value: 0.1 } as unknown as Write;
  timeline.write([x], { paused: true });
  expect(world.stateHash()).not.toBe(before);
  timeline.write([{ ...x, value: 7 }], { paused: true });
  expect(world.stateHash()).toBe(before);
});

test("the beginning is still there after scrubbing back and forth and resuming live play", async () => {
  const of = await game();
  const { timeline, speed } = of;
  const states = play(of, 200);
  for (const step of [130, 1, 150]) timeline.seek(step);
  timeline.write([speed(4)], { paused: true });
  expect(timeline.end).toBe(200);
  timeline.takeOver();
  states.splice(150, 50, ...play(of, 190));
  expect([timeline.first, timeline.end]).toEqual([0, 190]);
  for (const step of [3, 125, 190, 151]) {
    timeline.seek(step);
    expect(look(of)).toEqual(states[step - 1] as (typeof states)[0]);
  }
});

test("R-8: paused edit on static platform wakes overlapping sleeping dynamic body on step 1 via Editor Timeline", async () => {
  const timeline = new Timeline({ inputs: [], contentHash: "a", codeHash: "b" });
  const builder = createApp()
    .use(transformPlugin)
    .use(
      physics2dPlugin({
        backend: backendOf(newInstance()),
        settings: { gravityX: 0, gravityY: 980, sleepTime: 0.1 },
      }),
    )
    .beforeStep("input.sample", () => () => {});
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  const { world } = app;

  const floor = world.spawn();
  addTransform(world, floor, { x: 0, y: 18 });
  world.add(floor, Collider2D, { halfWidth: 64, halfHeight: 8 });

  const crate = world.spawn();
  addTransform(world, crate, { x: 0, y: 2 });
  world.add(crate, RigidBody2D, { type: BodyType.Dynamic, canSleep: true });
  world.add(crate, Velocity2D);
  world.add(crate, Collider2D, { halfWidth: 8, halfHeight: 8 });

  timeline.begin(app);
  for (let i = 0; i < 90; i++) timeline.next();
  expect(world.get(crate, RigidBody2D).sleeping).toBe(true);

  const moveFloor = {
    entity: floor,
    component: Transform2D,
    field: "x",
    value: 500,
    scope: { kind: "step-override", step: timeline.step },
  } as unknown as Write;
  timeline.write([moveFloor], { paused: true });

  expect(world.get(crate, RigidBody2D).sleeping).toBe(false);
  timeline.next();
  expect(world.get(crate, Velocity2D).vy).toBeGreaterThan(0);
});

test("Defect #1: running (paused: false) retroactive-initial edit keeps input.sample active and timeline.end advancing", async () => {
  const of = await game();
  const { timeline, speed, world, entity } = of;
  play(of, 15);
  expect([timeline.step, timeline.end]).toEqual([15, 15]);

  // Apply retroactive-initial edit while still running (`paused: false`).
  timeline.write([{ ...speed(3), scope: { kind: "retroactive-initial" } }], { paused: false });
  expect([timeline.step, timeline.end, world.get(entity, Mover).speed]).toEqual([15, 15, 3]);

  // Subsequent live steps via app.step() MUST keep sampling inputs (`input.sample`) and advancing `timeline.end`.
  const beforeX = world.get(entity, Mover).x;
  for (let i = 0; i < 10; i++) of.app.step();
  expect([timeline.step, timeline.end]).toEqual([25, 25]);
  // At steps 15..24 speed=3 + input/8 (> 3 per step, whereas disabled input stays frozen).
  expect(world.get(entity, Mover).x - beforeX).toBeGreaterThan(33);
});

/** Plays to `end`; at `step` something outside of the steps moves the entity, which no replay can repeat. */
function playWithOutsideChange(of: Game, end: number, step: number) {
  play(of, step);
  of.world.setField(of.entity, Mover, "x", 1000);
  play(of, end);
  return look(of);
}

test("going back to the last frame shows what the game was paused on, also when replaying cannot reproduce it", async () => {
  const of = await game();
  const { timeline } = of;
  const paused = playWithOutsideChange(of, 80, 50);

  timeline.seek(30);
  expect(timeline.divergence).toBeNull();
  timeline.seek(70);
  expect(timeline.divergence?.step).toBe(51);
  expect(look(of).x).toBeLessThan(1000);

  timeline.seek(80);
  expect(look(of)).toEqual(paused);
  expect(timeline.divergence).toBeNull();

  // The same when the pointer is followed in slices.
  timeline.seek(10);
  while (!timeline.seekSlice(80, 0).done);
  expect(look(of)).toEqual(paused);
});

test("returning to live play restores the captured tail after divergence", async () => {
  const of = await game();
  const { timeline } = of;
  const paused = playWithOutsideChange(of, 80, 50);
  const rewinds: number[] = [];
  timeline.onRewind = (step) => rewinds.push(step);

  timeline.seek(70);
  timeline.returnToLive();
  expect(look(of)).toEqual(paused);
  expect([timeline.end, rewinds]).toEqual([80, []]);

  // Before the divergence the frame is real, and taking over there can start an attempt.
  timeline.seek(30);
  timeline.takeOver();
  expect([timeline.step, timeline.end, rewinds]).toEqual([30, 30, [30]]);
});

test("an edit makes the replay another timeline, which is no divergence", async () => {
  const of = await game();
  const { timeline, speed } = of;
  play(of, 40);
  timeline.seek(10);
  timeline.write([speed(4)], { paused: true, scope: { kind: "retroactive-initial" } });
  timeline.seek(40);
  expect(timeline.divergence).toBeNull();
  expect(look(of).speed).toBe(4);
});

test("scrubbing back in a long game replays from a state that was kept while it was played, also after playing on", async () => {
  const of = await game();
  const { timeline, app } = of;
  const states = play(of, 600);
  let steps = 0;
  app.onAfterStep(() => {
    steps++;
  });
  const replayedFor = (target: number) => {
    steps = 0;
    timeline.seek(target);
    expect(look(of)).toEqual(states[target - 1] as (typeof states)[0]);
    return steps;
  };

  expect(replayedFor(590)).toBeLessThan(120);

  // Playing on only adds steps; what was kept of the ones before still holds.
  timeline.seek(600);
  timeline.returnToLive();
  states.push(...play(of, 700));
  expect(replayedFor(450)).toBeLessThan(120);

  // Branching drops only what came after the branch.
  timeline.takeOver();
  states.splice(450, 250, ...play(of, 500));
  expect(replayedFor(440)).toBeLessThan(120);
  expect(replayedFor(480)).toBeLessThan(120);
});

test("following the pointer onto a step whose state was kept while playing shows that step as it was recorded", async () => {
  const of = await game();
  const { timeline } = of;
  const states = play(of, 200);
  // States are kept at 60, 120 and 180; the input differs in every step.
  for (const step of [120, 60, 180]) {
    while (!timeline.seekSlice(step, 0).done);
    expect(look(of)).toEqual(states[step - 1] as (typeof states)[0]);
  }
});

test("returning from an attempt restores the original cursor, state and inputs", async () => {
  const of = await game();
  const { timeline } = of;
  play(of, 80);
  timeline.seek(20);
  const source = timeline.masterRecording();
  const cursor = look(of);
  timeline.takeOver();
  expect(timeline.inAttempt).toBeTrue();
  play(of, 35);
  timeline.returnToOriginal();
  expect(timeline.step).toBe(20);
  expect(timeline.inAttempt).toBeFalse();
  expect(look(of)).toEqual(cursor);
  expect(timeline.masterRecording()).toEqual(source);
});

test("an attempt can drop its own suffix without evicting the original checkpoints", async () => {
  const of = await game();
  const states = play(of, 600);
  of.timeline.seek(101);
  of.timeline.takeOver();
  play(of, 141);
  expect(of.timeline.end).toBe(141);
  of.timeline.returnToOriginal();
  let replayed = 0;
  of.app.onAfterStep(() => replayed++);
  of.timeline.seek(480);
  expect(look(of)).toEqual(states[479]!);
  expect(replayed).toBeLessThan(120);
});

test("an edit of one step keeps the states that were kept before it", async () => {
  const of = await game();
  const { timeline, speed, app } = of;
  const states = play(of, 600);
  timeline.seek(400);
  timeline.write([speed(5)], { paused: true, scope: { kind: "step-override", step: 400 } });
  let steps = 0;
  app.onAfterStep(() => {
    steps++;
  });

  timeline.seek(300);
  expect(steps).toBeLessThan(120);
  expect(look(of)).toEqual(states[299] as (typeof states)[0]);

  // After it the game is another one, also at its end.
  timeline.seek(600);
  expect(look(of).speed).toBe(5);
  expect(look(of).hash).not.toBe((states[599] as (typeof states)[0]).hash);
});

test("what the game stored between two steps is stored again when an edit replays the game from its beginning", async () => {
  const storage = createSandboxStorage();
  const of = await game((app) => app.sandbox.register(storage));
  const { timeline, speed } = of;
  const stored = () => Object.fromEntries(storage.entries());
  play(of, 20);
  Effect.runSync(storage.set("progress", "level 2"));
  play(of, 40);
  Effect.runSync(storage.set("settings", "loud"));

  timeline.seek(30);
  timeline.write([{ ...speed(5), scope: { kind: "retroactive-initial" } }], { paused: true });
  expect(stored()).toEqual({ progress: "level 2" });
  // Before the step it was stored at, the game had not stored it.
  timeline.seek(10);
  expect(stored()).toEqual({});
  timeline.seek(40);
  expect(stored()).toEqual({ progress: "level 2", settings: "loud" });
  timeline.takeOver();
  play(of, 45);
  expect(stored()).toEqual({ progress: "level 2", settings: "loud" });
});

test("Timeline labels v5 spatial pointer samples and rejects incompatible input recordings without mutating current state", () => {
  const planeActions = defineActions(
    { fire: button({ keys: ["Space"] }) },
    {
      worldPointer3D: {
        mode: "plane",
        plane: { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
      },
    },
  );
  const v4Actions = defineActions({ fire: button({ keys: ["Space"] }) }, { worldPointer: true });

  // Build an incompatible v4 recording first.
  const v4Recorder = createRecorder({
    inputs: [inputResource(v4Actions)],
    contentHash: "a",
    codeHash: "b",
  });
  const v4App = buildTestApp(
    createApp({ deterministic: true, rollback: true })
      .use(replayPlugin)
      .use(inputPlugin(v4Actions, headlessForTests().input))
      .use(v4Recorder.plugin),
  );
  v4App.stepN(4);
  const v4Recording = v4Recorder.recording();

  // Build a v5 Timeline session and step with synthetic spatial pointer samples.
  const timeline = new Timeline({
    inputs: [inputResource(planeActions)],
    contentHash: "a",
    codeHash: "b",
    checkpoints: { now: () => 0 },
  });
  const builder = createApp({ deterministic: true, rollback: true }).use(
    inputPlugin(planeActions, headlessForTests().input),
  );
  for (const plugin of timeline.plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  timeline.begin(app);

  // Write a valid point sample and a miss sample across two steps with input.sample suspended.
  app.setStepHookEnabled("input.sample", false);
  const raw = app.world.rawResource(inputResource(planeActions));
  raw.fill(0);
  writePointer3DSample(
    raw,
    new DataView(raw.buffer, raw.byteOffset, raw.byteLength),
    planeActions.layout.worldPointer3D,
    "plane",
    {
      kind: "point",
      position: { x: 3.5, y: 0, z: -2.25 },
    },
  );
  app.step();
  raw.fill(0);
  for (const tag of [POINTER3D_TAG.miss, POINTER3D_TAG.outside, POINTER3D_TAG.noView]) {
    raw[planeActions.layout.worldPointer3D] = tag;
    app.step();
  }

  const labels = (timeline.inputSpans ?? []).map((span) => span.label);
  expect(labels).toContain("pointer3d.point (3.5, 0, -2.25)");
  expect(labels).toContain("pointer3d.miss");
  expect(labels).toContain("pointer3d.outside");
  expect(labels).toContain("pointer3d.noView");

  const hashBefore = app.world.stateHash();
  const stepBefore = timeline.step;
  const endBefore = timeline.end;
  const damaged = timeline.masterRecording();
  const bytes = damaged.steps[0]!.input.slice();
  bytes[planeActions.layout.worldPointer3D + 1] = 1;
  expect(() =>
    timeline.loadReplayRecording({ ...damaged, steps: [{ input: bytes, hash: 0 }] }),
  ).toThrow(/invalid input/);

  let caught: unknown;
  try {
    timeline.loadReplayRecording(v4Recording);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ReplayError);
  expect((caught as ReplayError).code).toBe("LAYOUT_MISMATCH");
  expect((caught as ReplayError).message).toContain(inputResource(planeActions).name);
  expect((caught as ReplayError).message).toContain(inputResource(v4Actions).name);
  // Current World and Timeline state remain untouched!
  expect(app.world.stateHash()).toBe(hashBefore);
  expect(timeline.step).toBe(stepBefore);
  expect(timeline.end).toBe(endBefore);
});
