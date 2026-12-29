import { expect, test } from "bun:test";

import {
  defineComponent,
  defineRawResource,
  f32,
  f64,
  i32,
  type AnyComponentDef,
} from "@takten/ecs";
import { createApp, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import {
  DEFAULT_INPUT_HOOKS,
  REPLAY_CAPTURE_PHASE,
  REPLAY_CLEAR_PHASE,
  ReplayCheckpoints,
  ReplayError,
  ReplayPlayer,
  base64ToBytes,
  createRecorder,
  defineRecordedCommand,
  formatDivergence,
  recordingFromBytes,
  recordingFromJson,
  recordingToBytes,
  recordingToJson,
  replayPlugin,
  validateRecordingInputs,
  type Recorder,
  type Recording,
} from "./index";

const Input = defineRawResource("TestInput", 4);
const Position = defineComponent("Position", { x: f64(0) });
const Door = defineComponent("Door", { x: f64(50) });
const Speed = defineComponent("Speed", { v: f32(0) });
/** Same name and size as `Speed`, another field type. */
const IntSpeed = defineComponent("Speed", { v: i32(0) });

const STEPS = 200;

/** Right for 20 steps, then left for 10, and so on. */
const liveInput = (goesRight = (step: number) => step % 30 < 20): Plugin => ({
  name: "input",
  build(b) {
    b.beforeStep("input.sample", ({ world }) => {
      return (app) => {
        const bytes = world.rawResource(Input);
        bytes[0] = goesRight(app.stepIndex) ? 1 : 255;
        bytes[1] = 7;
      };
    });
  },
});

interface GameOptions {
  readonly door?: number;
  /** Adds a tiny error at this step, like an accidental `Math.sin`. */
  readonly bugAt?: number;
  readonly speed?: AnyComponentDef;
  readonly goesRight?: (step: number) => boolean;
  readonly recorder?: Recorder;
  readonly recorderFirst?: boolean;
}

/** A walker that a door stops; it also consumes part of the input and uses the RNG. */
function game(options: GameOptions = {}): App {
  const b = createApp({ maxEntities: 8, seed: 3 })
    .component(Position, Door, options.speed ?? Speed)
    .resource(Input)
    .use(replayPlugin);
  if (options.recorder && options.recorderFirst) b.use(options.recorder.plugin);
  b.use(liveInput(options.goesRight));
  if (options.recorder && !options.recorderFirst) b.use(options.recorder.plugin);
  b.system("update", "walk", (app) => {
    const walkers = app.world.query(Position);
    const doors = app.world.query(Door);
    return (world) => {
      const bytes = world.rawResource(Input);
      let limit = Infinity;
      doors.each((_, door) => (limit = door.x));
      walkers.each((_, p) => {
        const dx = (bytes[0] === 1 ? 1 : -1) * (1 + world.rng.nextFloat());
        p.x = Math.min(limit, p.x + dx);
        if (app.stepIndex === options.bugAt) p.x += 1e-9;
      });
      bytes[1] = 0;
    };
  });
  const app = buildTestApp(b);
  app.world.add(app.world.spawn(), Position);
  app.world.add(app.world.spawn(), Door, { x: options.door ?? 50 });
  return app;
}

const CONTENT = "room-v1";
const CODE = "build-1";

function record(recorderFirst = false): { recording: Recording; hashes: number[]; app: App } {
  const recorder = createRecorder({ inputs: [Input], contentHash: CONTENT, codeHash: CODE });
  const app = game({ recorder, recorderFirst });
  const hashes: number[] = [];
  for (let i = 0; i < STEPS; i++) {
    app.step();
    hashes.push(app.world.stateHash());
  }
  return { recording: recorder.recording(), hashes, app };
}

const same = { inputs: [Input], contentHash: CONTENT, codeHash: CODE };

test("a missing explicit sampler on the reference leaves both Apps' live input intact", () => {
  const { recording } = record();
  const app = game();
  const reference = game();
  app.registerStepHook("custom.sample", () => {});
  expect(
    () =>
      new ReplayPlayer(app, recording, {
        ...same,
        reference,
        inputHooks: ["input.sample", "custom.sample"],
      }),
  ).toThrow(/no step hook named "custom.sample"/);
  for (const target of [app, reference]) {
    target.step();
    expect(target.world.readRawResource(Input)[0]).toBe(1);
  }
});

test("overlapping players and failed setup release only their own input suspensions", () => {
  const { recording } = record();
  const app = game();
  const reference = game();
  reference.setStepHookEnabled("input.sample", false);
  expect(reference.stepHookEnabled("scenes.sample")).toBeUndefined();
  expect(
    () =>
      new ReplayPlayer(app, recording, {
        ...same,
        reference: game({ speed: IntSpeed }),
      }),
  ).toThrow(/LAYOUT_MISMATCH/);
  expect(app.stepHookEnabled("input.sample")).toBe(true);

  const first = new ReplayPlayer(app, recording, { ...same, reference });
  const replacement = new ReplayPlayer(app, recording, { ...same, reference });
  first.dispose();
  first.dispose();
  expect(app.stepHookEnabled("input.sample")).toBe(false);
  expect(reference.stepHookEnabled("input.sample")).toBe(false);
  replacement.dispose();
  for (const target of [app, reference]) target.step();
  expect(app.world.readRawResource(Input)[0]).toBe(1);
  expect(reference.world.readRawResource(Input)[0]).toBe(0);
});

test("a recording holds the hash after every step and replays without live input", () => {
  for (const recorderFirst of [false, true]) {
    const { recording, hashes } = record(recorderFirst);
    expect(recording.steps.map((s) => s.hash)).toEqual(hashes);
    expect(recording.steps.every((s) => s.beforeInput === undefined)).toBe(true);
    const app = game();
    const player = new ReplayPlayer(app, recording, same);
    expect(player.run()).toBeNull();
    expect(player.position).toBe(STEPS);
    expect(app.world.stateHash()).toBe(hashes.at(-1) as number);
  }
});

test("replay prepares the completed tick before supplying input to step hooks", () => {
  const observe = (app: App) => {
    const samples: number[][] = [];
    let previous = 0;
    app.onBeforeStepInputs(() => {
      previous = app.world.readRawResource(Input)[0]!;
    });
    app.registerStepHook("observe.input", () => {
      samples.push([previous, app.world.readRawResource(Input)[0]!]);
    });
    return samples;
  };
  const recorder = createRecorder(same);
  const source = game({ recorder, goesRight: (step) => step === 1 });
  const expected = observe(source);
  source.world.rawResource(Input)[0] = 4;
  source.stepN(2);
  source.setStepHookEnabled("input.sample", false);
  source.world.rawResource(Input)[0] = 3;
  source.step();
  expect(expected).toEqual([
    [4, 255],
    [255, 1],
    [3, 3],
  ]);

  const recording = recorder.recording();
  for (const copy of [
    recordingFromBytes(recordingToBytes(recording)),
    recordingFromJson(recordingToJson(recording)),
  ]) {
    const app = game();
    const reference = game();
    const samples = observe(app);
    const referenceSamples = observe(reference);
    const player = new ReplayPlayer(app, copy, { ...same, reference });
    expect(player.run()).toBeNull();
    expect(samples).toEqual(expected);
    expect(referenceSamples).toEqual(expected);
    player.seek(0);
    samples.length = 0;
    player.seek(3);
    expect(samples).toEqual(expected);
    player.dispose();
  }
});

test("failed preparation leaves the sampled input for the attempted step unapplied", () => {
  const recorder = createRecorder(same);
  const source = game({ recorder });
  source.step();
  const app = game({ goesRight: () => false });
  let fail = true;
  app.onBeforeStepInputs(() => {
    if (fail) throw new Error("preparation failed");
  });
  const player = new ReplayPlayer(app, recorder.recording(), same);
  expect(() => player.step()).toThrow("preparation failed");
  expect(app.world.readRawResource(Input)[0]).toBe(0);
  player.dispose();
  fail = false;
  app.step();
  expect(app.world.readRawResource(Input)[0]).toBe(255);
});

test("a recording continues from the step the World was restored to", () => {
  const recorder = createRecorder(same);
  let right = true;
  const app = game({ recorder, goesRight: () => right });
  app.stepN(40);
  const snapshot = app.world.snapshot();
  app.stepN(20);
  app.world.restore(snapshot);
  expect(recorder.length).toBe(40);
  expect(recorder.lastStepHash).toBe(app.world.stateHash());
  expect(recorder.recording().steps).toHaveLength(40);
  right = false;
  app.stepN(5);
  const recording = recorder.recording();
  expect(recording.steps).toHaveLength(45);
  expect(recording.steps.at(-1)?.hash).toBe(app.world.stateHash());
  expect(new ReplayPlayer(game(), recording, same).run()).toBeNull();
});

/** A client that played 5 steps alone, loads the World of a host at step 430 and goes back once within what follows. */
function join() {
  const host = game({ goesRight: (step) => step % 7 < 3 });
  host.stepN(430);
  const ofHost = host.world.snapshot();
  const recorder = createRecorder(same);
  let right = true;
  const app = game({ recorder, goesRight: () => right, door: 20 });
  app.stepN(5);
  app.world.restore(ofHost);
  app.stepN(8);
  app.world.restore(ofHost);
  right = false;
  app.stepN(30);
  return { recorder, app };
}

test("a jump ends the recording, and the next one starts with the state the World jumped to", () => {
  const { recorder, app } = join();
  const before = recorder.ended();
  expect(before?.steps).toHaveLength(5);
  expect(new ReplayPlayer(game({ door: 20 }), before as Recording, same).run()).toBeNull();

  const recording = recordingFromBytes(recordingToBytes(recorder.recording()));
  expect([recording.firstStep, recording.steps.length]).toEqual([430, 30]);
  const fresh = game();
  const player = new ReplayPlayer(fresh, recording, same);
  expect(player.run()).toBeNull();
  expect([player.position, fresh.world.stateHash()]).toEqual([460, app.world.stateHash()]);
  player.seek(430);
  expect(player.position).toBe(430);
  expect(() => player.seek(429)).toThrow("from 430 to 460");
});

test("a World that jumps before its first step is recorded from there", () => {
  const host = game();
  host.stepN(160);
  const recorder = createRecorder(same);
  const app = game({ recorder });
  app.world.restore(host.world.snapshot());
  expect([recorder.firstStep, recorder.length]).toEqual([160, 0]);
  app.stepN(20);
  const recording = recorder.recording();
  expect([recording.firstStep, recording.steps.length, recorder.ended()]).toEqual([160, 20, null]);
  expect(new ReplayPlayer(game(), recording, same).run()).toBeNull();
});

test("a World that goes back to before the jump continues the recording from there", () => {
  const recorder = createRecorder(same);
  const app = game({ recorder });
  app.stepN(20);
  const at20 = app.world.snapshot();
  app.stepN(20);
  const edited = game({ door: 10 });
  edited.stepN(30);
  app.world.restore(edited.world.snapshot());
  app.stepN(5);
  expect([recorder.firstStep, recorder.length]).toEqual([30, 5]);
  app.world.restore(at20);
  app.stepN(10);
  expect([recorder.firstStep, recorder.length, recorder.ended()]).toEqual([0, 30, null]);
  expect(new ReplayPlayer(game(), recorder.recording(), same).run()).toBeNull();
});

test("with keepSteps a long session keeps its last steps, which replay also after rollbacks", () => {
  const recorder = createRecorder({ ...same, keepSteps: 50 });
  let flip = 0;
  const app = game({ recorder, goesRight: (step) => (step + flip) % 30 < 20 });
  for (let i = 0; i < 150; i++) {
    const snapshot = app.world.snapshot();
    app.stepN(9);
    // Corrected input, every time from another step: before, at and after where a kept state is taken.
    app.world.restore(snapshot);
    flip++;
    app.stepN(7);
    expect(recorder.length).toBeLessThan(150);
  }
  const recording = recordingFromBytes(recordingToBytes(recorder.recording()));
  expect(recording.steps.length).toBeGreaterThanOrEqual(50);
  expect(recording.firstStep + recording.steps.length).toBe(1050);
  expect(new ReplayPlayer(game(), recording, same).run()).toBeNull();
});

test("a damaged state, or one for another World, is refused before it changes the World", () => {
  const recording = join().recorder.recording();
  const state = recording.state as NonNullable<Recording["state"]>;
  const flipped = state.packed.slice();
  flipped[flipped.length - 4] = (flipped[flipped.length - 4] as number) ^ 1;
  for (const [broken, message] of [
    [{ ...state, packed: flipped }, "has the hash"],
    [{ ...state, packed: state.packed.slice(0, -4) }, "is too large"],
    [{ ...state, packed: new Uint8Array(0) }, "is incomplete"],
    // A file can claim any size.
    [{ ...state, byteLength: 0xfffffff8 }, "this World has"],
  ] as const) {
    const app = game();
    const hash = app.world.stateHash();
    const received = recordingFromBytes(recordingToBytes({ ...recording, state: broken }));
    expect(() => new ReplayPlayer(app, received, same)).toThrow(message);
    expect(app.world.stateHash()).toBe(hash);
  }
});

test("a rejected initial image reports a damaged recording and restores live input hooks", () => {
  const app = game();
  const uninterrupted = game();
  const recording = join().recorder.recording();
  app.world.prepareRawRestore(Input, (_bytes, tick) => {
    throw new Error(`invalid checkpoint at ${tick}`);
  });
  expect(() => new ReplayPlayer(app, recording, same)).toThrow(
    /replay:BAD_FORMAT.*TestInput.*invalid checkpoint at 430/,
  );
  expect(app.world.restoreCount).toBe(0);
  expect(app.stepHookEnabled("input.sample")).toBe(true);
  app.step();
  uninterrupted.step();
  expect(app.world.snapshot()).toEqual(uninterrupted.world.snapshot());
});

test("a replay reports the first step that differs, and which component", () => {
  const { recording } = record();
  const player = new ReplayPlayer(game({ bugAt: 120 }), recording, {
    ...same,
    codeHash: "build-2",
    reference: game(),
  });
  const divergence = player.run();
  expect(divergence?.step).toBe(120);
  expect(divergence?.entities).toHaveLength(1);
  expect(divergence?.entities?.[0]?.fields).toMatchObject([{ component: "Position", field: "x" }]);
  expect(formatDivergence(player)).toMatch(/at step 120.*Position\.x.*the code changed/);
});

test("a recording from another component layout is refused before the first step", () => {
  const { recording } = record();
  const app = game({ speed: IntSpeed });
  const hash = app.world.stateHash();
  expect(() => new ReplayPlayer(app, recording, same)).toThrow(
    /LAYOUT_MISMATCH.*component layout.*Re-record.*recording format/,
  );
  expect(app.world.stateHash()).toBe(hash);
  expect(app.stepIndex).toBe(0);
});

test("checkpoints of one recording do not hide the divergence from another with the same input", () => {
  const { recording } = record();
  const checkpoints = new ReplayCheckpoints({ now: () => 0 });
  const first = new ReplayPlayer(game(), recording, { ...same, checkpoints });
  first.run();
  const steps = recording.steps.map((s, i) => (i === 30 ? { ...s, hash: s.hash ^ 1 } : s));
  const other = { ...recording, steps };
  const player = new ReplayPlayer(game(), other, { ...same, checkpoints });
  first.seek(0);
  first.run();
  player.seek(160);
  expect(player.divergence?.step).toBe(30);
});

test("seeking backwards and forwards reaches the recorded state, with and without checkpoints", () => {
  const { recording, hashes } = record();
  for (const checkpoints of [undefined, new ReplayCheckpoints({ now: () => 0 })]) {
    const app = game();
    const player = new ReplayPlayer(app, recording, {
      ...same,
      ...(checkpoints && { checkpoints }),
    });
    for (const step of [150, 149, 3, 200, 100]) {
      player.seek(step);
      expect(player.position).toBe(step);
      expect(app.world.stateHash()).toBe(hashes[step - 1] as number);
    }
    expect(player.divergence).toBeNull();
  }
});

test("a checkpoint is reused for the same content but never brings an old door back", () => {
  const { recording } = record();
  const checkpoints = new ReplayCheckpoints({ now: () => 0 });
  new ReplayPlayer(game(), recording, { ...same, checkpoints }).run();

  const countSteps = (app: App) => {
    let steps = 0;
    app.schedule.addSystem("last", "count", () => void steps++);
    return () => steps;
  };
  const again = game();
  const againSteps = countSteps(again);
  new ReplayPlayer(again, recording, { ...same, checkpoints }).seek(160);
  expect(againSteps()).toBe(40);

  // Same layout, so the World itself would accept the old snapshot.
  const moved = game({ door: 20 });
  const movedSteps = countSteps(moved);
  const options = { ...same, contentHash: "room-v2", checkpoints };
  const player = new ReplayPlayer(moved, recording, options);
  player.seek(160);
  expect(movedSteps()).toBe(160);
  const doors = moved.world.query(Door);
  doors.each((_, door) => expect(door.x).toBe(20));
  expect(player.contentChanged).toBe(true);
  expect(player.divergence?.step).toBe(-1);
});

test("between-step input has the same file and resource checks as sampled input", () => {
  const recorder = createRecorder(same);
  const app = game({ recorder });
  app.world.rawResource(Input)[0] = 4;
  app.step();
  const recording = recorder.recording();
  const bytes = recordingToBytes(recording);
  expect(() => recordingFromBytes(bytes.subarray(0, -1))).toThrow(/cut off/);
  const json = recordingToJson(recording).replace('"beforeInput":"04000000"', '"beforeInput":"04"');
  expect(() => recordingFromJson(json)).toThrow(/beforeInput must be 4 bytes/);
  const limited = defineRawResource("TestInput", 4, { isValid: (data) => data[0] === 1 });
  expect(() => validateRecordingInputs(recording, [limited])).toThrow(
    /invalid input at step 0 for TestInput/,
  );
});

test("a recording survives both file formats, and a damaged file is rejected", () => {
  for (const recording of [record().recording, join().recorder.recording()]) {
    const bytes = recordingToBytes(recording);
    const json = recordingToJson(recording);
    expect(recordingFromBytes(bytes)).toEqual(recording);
    expect(recordingFromJson(json)).toEqual(recording);
    expect(() => recordingFromBytes(bytes.subarray(0, bytes.length - 3))).toThrow(/cut off/);
    expect(() =>
      recordingFromJson(json.replace(/"formatVersion":\d+/, `"formatVersion":9`)),
    ).toThrow(/format 9 is not supported/);
  }
});

test("binary and JSON recordings share a repeated input across a long history", () => {
  const input = new Uint8Array(65_536).fill(83);
  const recording = {
    ...record().recording,
    inputs: [{ name: "wide", byteLength: input.length }],
    steps: Array.from({ length: 2_049 }, (_, hash) => ({ input, hash })),
  };
  for (const copy of [
    recordingFromBytes(recordingToBytes(recording)),
    recordingFromJson(recordingToJson(recording)),
  ]) {
    expect(copy.steps).toHaveLength(recording.steps.length);
    expect(copy.steps[0]!.input).toEqual(input);
    expect(
      copy.steps.every((step, i) => step.input === copy.steps[0]!.input && step.hash === i),
    ).toBe(true);
  }
});

test("wide input records use their declared layout and require complete payloads", () => {
  const input = new Uint8Array(1_048_577);
  input[input.length - 1] = 42;
  const recording = {
    ...record().recording,
    inputs: [{ name: "wide", byteLength: input.length }],
    steps: [{ input, hash: 17 }],
  };
  const bytes = recordingToBytes(recording);
  expect(recordingFromBytes(bytes).steps[0]!.input.at(-1)).toBe(42);
  expect(() => recordingFromBytes(bytes.subarray(0, -1))).toThrow(/cut off/);
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const countOffset = 16 + view.getUint32(4, true);
  view.setUint32(countOffset, 0xffffffff, true);
  expect(() => recordingFromBytes(bytes)).toThrow(/step data is cut off/);
  const invalid = { ...recording, inputs: [{ name: "short", byteLength: 1 }] };
  expect(() => recordingToBytes(invalid)).toThrow(/expected 1 input bytes/);
  expect(() => recordingToJson(invalid)).toThrow(/expected 1 input bytes/);
  const overflowing = { ...recording, firstStep: 0xffffffff };
  expect(() => recordingToBytes(overflowing)).toThrow(/step count/);
  expect(() => recordingToJson(overflowing)).toThrow(/step count/);
});

test("sparse input changes survive a round trip and require valid offsets and lengths", () => {
  const input = new Uint8Array(256);
  const changed = input.slice();
  changed[255] = 9;
  const recording = {
    ...record().recording,
    inputs: [{ name: "controls", byteLength: input.length }],
    steps: [
      { input, hash: 7 },
      { input: changed, hash: 8 },
    ],
  };
  const bytes = recordingToBytes(recording);
  expect(recordingFromBytes(bytes)).toEqual(recording);
  expect(() => recordingFromBytes(bytes.subarray(0, -1))).toThrow(/cut off/);
  // The final sparse run is an offset, a length and one changed byte.
  bytes[bytes.length - 1] = input[255]!;
  const repeated = recordingFromBytes(bytes);
  expect(repeated.steps[1]!.input).toBe(repeated.steps[0]!.input);
  new DataView(bytes.buffer, bytes.byteOffset).setUint16(bytes.length - 5, input.length, true);
  expect(() => recordingFromBytes(bytes)).toThrow(/delta run exceeds input/);
});

test("a live sequence can restore a world and sandbox together and continue without a recording", () => {
  const app = game();
  let marker = "opening";
  app.sandbox.register({
    id: "dialogue",
    capture: () => marker,
    restore: (value: string) => {
      marker = value;
    },
    inspect: () => marker,
  });
  const checkpoints = new ReplayCheckpoints({
    sameBeginning: true,
    recentWindowSteps: 60,
    archiveIntervalSteps: 60,
  });
  expect(checkpoints.restoreAtOrBefore(app, 0)).toBeNull();
  checkpoints.record(app);
  app.stepN(60);
  marker = "close-up";
  checkpoints.record(app);
  app.stepN(10);
  const expected = app.world.stateHash();
  app.stepN(60);
  marker = "exit";
  checkpoints.record(app);
  const other = game();
  expect(checkpoints.restoreAtOrBefore(other, 60)).toBeNull();
  expect(other.stepIndex).toBe(0);
  expect(checkpoints.restoreAtOrBefore(app, 119)).toBe(60);
  expect(marker).toBe("close-up");
  app.stepN(10);
  expect(app.world.stateHash()).toBe(expected);
  expect(checkpoints.restoreAtOrBefore(app, 130)).toBe(130);
  expect(marker).toBe("exit");
  checkpoints.dropAfter(0);
  expect(checkpoints.restoreAtOrBefore(app, 130)).toBe(0);
  expect(marker).toBe("opening");
  checkpoints.clear();
  app.step();
  expect(checkpoints.restoreAtOrBefore(app, 0)).toBeNull();
  expect(app.stepIndex).toBe(1);
});

test("a rolling recorder releases checkpoints before the retained inputs", () => {
  const recorder = createRecorder({ ...same, keepSteps: 50 });
  const app = game({ recorder });
  const checkpoints = new ReplayCheckpoints({ sameBeginning: true, recentWindowSteps: 60 });
  checkpoints.record(app, 0, recorder.firstStep);
  for (let i = 0; i < 400; i++) {
    app.step();
    checkpoints.record(app, 0, recorder.firstStep);
  }
  const recording = recorder.recording();
  expect(recording.firstStep).toBeGreaterThan(0);
  expect(checkpoints.latest("", recording.firstStep - 1)).toBeNull();
  const player = new ReplayPlayer(game(), recording, { ...same, checkpoints });
  expect(player.run()).toBeNull();
  expect(checkpoints.latest("", player.end)?.step).toBe(player.end);
});

test("seeking through archived history only captures retained checkpoints", () => {
  const recorder = createRecorder(same);
  const source = game({ recorder });
  for (let i = 0; i < 650; i++) source.step();
  const recording = recorder.recording();
  const checkpoints = new ReplayCheckpoints({
    hotCapacity: 0,
    recentWindowSteps: 100,
    archiveIntervalSteps: 300,
    now: () => 0,
  });
  const app = game();
  const captures: number[] = [];
  app.sandbox.register({
    id: "timeline",
    capture: () => captures.push(app.stepIndex),
    restore() {},
    inspect: () => null,
  });
  const player = new ReplayPlayer(app, recording, { ...same, checkpoints });
  player.seek(600);
  expect(checkpoints.archivedCount).toBe(2);
  const bytes = checkpoints.byteLength;
  captures.length = 0;
  player.seek(280);
  expect(app.world.stateHash()).toBe(recording.steps[279]!.hash);
  expect(captures).toEqual([]);
  expect(checkpoints.byteLength).toBe(bytes);
  expect(player.seekWithin(490, Infinity)).toBe(true);
  expect(app.world.stateHash()).toBe(recording.steps[489]!.hash);
  expect(captures).toEqual([]);
});

test("R-10: 10,800 steps, zero recomputation on 15 backward steps and recent seeks in <= 8 ms", () => {
  const LONG_STEPS = 10_800; // 3 minutes at 60Hz
  const recorder = createRecorder({ inputs: [Input], contentHash: CONTENT, codeHash: CODE });
  const recordedApp = game({ recorder });
  const hashes = new Uint32Array(LONG_STEPS);
  for (let i = 0; i < LONG_STEPS; i++) {
    recordedApp.step();
    hashes[i] = recordedApp.world.stateHash();
  }
  const recording = recorder.recording();

  const checkpoints = new ReplayCheckpoints();
  const app = game();
  let stepCalls = 0;
  app.schedule.addSystem("last", "r10.countSteps", () => {
    stepCalls++;
  });

  const player = new ReplayPlayer(app, recording, { ...same, checkpoints });
  expect(player.run()).toBeNull();
  expect(player.position).toBe(LONG_STEPS);
  expect(stepCalls).toBe(LONG_STEPS);

  // 1. The compressed archive holds older history.
  expect(checkpoints.byteLength).toBeGreaterThan(0);
  expect(checkpoints.archivedCount).toBeGreaterThan(0);

  // 2. 15 consecutive single-step backward seeks from the end (10,800 -> 10,785) execute 0 app.step() calls.
  stepCalls = 0;
  for (let i = 1; i <= 15; i++) {
    const target = LONG_STEPS - i;
    player.seek(target);
    expect(player.position).toBe(target);
    expect(app.world.stateHash()).toBe(hashes[target - 1] as number);
  }
  expect(stepCalls).toBe(0);

  // 3. Jumping to arbitrary points (even right after an L1 boundary) and stepping back 15 times executes 0 app.step() calls on all 15 backward steps.
  for (const anchor of [9_602, 5_401, 2_103]) {
    player.seek(anchor);
    expect(app.world.stateHash()).toBe(hashes[anchor - 1] as number);
    stepCalls = 0;
    for (let i = 1; i <= 15; i++) {
      const target = anchor - i;
      player.seek(target);
      expect(player.position).toBe(target);
      expect(app.world.stateHash()).toBe(hashes[target - 1] as number);
    }
    expect(stepCalls).toBe(0);
  }

  // 4. Random seeks within the recent 30s window ([9,000 .. 10,800]) finish in <= 8 ms each.
  const recentTargets = [10_750, 9_123, 10_411, 9_876, 10_005, 9_340, 10_690];
  for (const target of recentTargets) {
    const t0 = performance.now();
    player.seek(target);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThanOrEqual(8);
    expect(app.world.stateHash()).toBe(hashes[target - 1] as number);
  }

  // 5. Far seek into the first minute uses L2 packState sparse archive instead of replaying all 650 steps from 0.
  stepCalls = 0;
  player.seek(650);
  expect(app.world.stateHash()).toBe(hashes[649] as number);
  expect(stepCalls).toBeGreaterThan(0);
  expect(stepCalls).toBeLessThan(400);
});

test("large checkpoints share storage across tiers and preserve exact state on separate branches", () => {
  const HeavyArena = defineRawResource("HeavyArena", 256 * 1024);

  const makeHeavyApp = (recorder?: Recorder) => {
    const b = createApp({ maxEntities: 8, seed: 19 })
      .component(Position)
      .resource(Input)
      .resource(HeavyArena)
      .use(replayPlugin);
    if (recorder) b.use(recorder.plugin);
    b.use(liveInput((step) => step % 7 < 4));
    b.startup(({ world }) => {
      const e = world.spawn();
      world.add(e, Position, { x: 1 });
      const buf = world.rawResource(HeavyArena);
      // Fill with non-zero deterministic pattern so packState cannot compress to ~0 bytes.
      for (let i = 0; i < buf.length; i++) {
        buf[i] = (i * 131 + 17) & 0xff || 1;
      }
    });
    b.system("update", "mutate-heavy", () => (world) => {
      const buf = world.rawResource(HeavyArena);
      const idx = (world.tick * 997) % buf.length;
      buf[idx] = (buf[idx]! + 3) & 0xff || 1;
      world.query(Position).each((_, p) => {
        p.x += 1;
      });
    });
    return buildTestApp(b);
  };

  const recorder = createRecorder({ inputs: [Input], contentHash: "hc", codeHash: "hk" });
  const recApp = makeHeavyApp(recorder);
  const hashes: number[] = [];
  for (let i = 0; i < 80; i++) {
    recApp.step();
    hashes.push(recApp.world.stateHash());
  }
  const recording = recorder.recording();

  const checkpoints = new ReplayCheckpoints({
    sameBeginning: true,
    hotCapacity: 16,
    now: () => 0,
  });
  const app = makeHeavyApp();
  const player = new ReplayPlayer(app, recording, {
    inputs: [Input],
    contentHash: "hc",
    codeHash: "hk",
    checkpoints,
  });

  player.step();
  expect(checkpoints.byteLength).toBe(2 * app.world.snapshotByteLength);
  expect(player.run()).toBeNull();
  expect(player.position).toBe(80);

  for (const target of [79, 78, 35, 62, 61, 12, 80, 1, 50]) {
    player.seek(target);
    expect(player.position).toBe(target);
    expect(app.world.stateHash()).toBe(hashes[target - 1]!);
  }

  const retained = checkpoints.byteLength;
  const attempt = checkpoints.fork();
  expect(attempt.byteLength).toBe(retained);
  attempt.dropAfter(0);
  expect(attempt.byteLength).toBe(app.world.snapshotByteLength);
  expect(checkpoints.byteLength).toBe(retained);
  const app2 = makeHeavyApp();
  const player2 = new ReplayPlayer(app2, recording, {
    inputs: [Input],
    contentHash: "hc",
    codeHash: "hk",
    checkpoints: attempt,
  });
  expect(player2.run()).toBeNull();
  player2.seek(25);
  expect(app2.world.stateHash()).toBe(hashes[24] as number);
  attempt.clear();
  expect(attempt.byteLength).toBe(0);
  expect(checkpoints.byteLength).toBe(retained);
});

test("seekWithin arrives where seek does, however small the budget, and replays only what the target needs", () => {
  const { recording, hashes } = record();
  const checkpoints = new ReplayCheckpoints({ hotCapacity: 0, now: () => 0 });
  const app = game();
  const player = new ReplayPlayer(app, recording, { ...same, checkpoints });
  let stepCalls = 0;
  app.onAfterStep(() => {
    stepCalls++;
  });

  expect(() => player.seekWithin(-1, 1)).toThrow(RangeError);
  expect(() => player.seekWithin(STEPS + 1, 1)).toThrow(RangeError);
  expect(() => player.seekWithin(10.5, 1)).toThrow(RangeError);

  // A budget that is spent at once still gets one step further with every call, and never goes back.
  let calls = 0;
  let before = player.position;
  while (!player.seekWithin(90, 0)) {
    expect(player.position).toBe(before + 1);
    before = player.position;
    calls++;
  }
  expect(calls).toBe(89);
  expect(app.world.stateHash()).toBe(hashes[89] as number);

  // Back and forth: from the checkpoint before the target, not from the beginning.
  for (const [target, from] of [
    [75, 60],
    [12, 0],
    [88, 60],
  ] as const) {
    stepCalls = 0;
    expect(player.seekWithin(target, Infinity)).toBe(true);
    expect(player.position).toBe(target);
    expect(stepCalls).toBe(target - from);
    expect(app.world.stateHash()).toBe(hashes[target - 1] as number);
  }
});

test("#47: defineRecordedCommand captures one-shot commands in first phase, clears in last, and round-trips deterministically", () => {
  expect(REPLAY_CAPTURE_PHASE).toBe("first");
  expect(REPLAY_CLEAR_PHASE).toBe("last");
  expect(DEFAULT_INPUT_HOOKS).toEqual(["input.sample", "scenes.sample"]);

  const Command = defineRecordedCommand("OneShotCommand", { byteLength: 8 });
  const Wrapped = defineRecordedCommand(defineRawResource("WrappedCommand", 4));
  const sharedInputs = [Command.resource, Wrapped.resource];

  const makeCommandApp = (recorder?: Recorder, recorderFirst = false) => {
    const b = createApp({ maxEntities: 8, seed: 11 }).component(Position).use(replayPlugin);
    if (recorder && recorderFirst) b.use(recorder.plugin);
    b.use(Command.plugin).use(Wrapped.plugin);
    b.system("update", "apply-commands", (app) => () => {
      const code = Command.read(app.world);
      const bonus = Command.bytes(app.world)[4] ?? 0;
      const wrapped = Wrapped.read(app.world);
      app.world.query(Position).each((_, pos) => {
        if (code === 1) pos.x += 10 + bonus;
        if (code === 2) pos.x -= 3;
        if (wrapped === 5) pos.x += 100;
      });
    });
    if (recorder && !recorderFirst) b.use(recorder.plugin);
    const app = buildTestApp(b);
    app.world.add(app.world.spawn(), Position, { x: 0 });
    return app;
  };

  for (const recorderFirst of [false, true]) {
    const recorder = createRecorder({
      inputs: sharedInputs,
      contentHash: CONTENT,
      codeHash: CODE,
    });
    const app = makeCommandApp(recorder, recorderFirst);

    // Step 0 command sent before the first step (plus multi-byte payload).
    Command.send(app.world, 1);
    Command.bytes(app.world)[4] = 5;
    app.step();
    // Command was cleared in "last" and does not re-fire on step 1.
    expect(Command.read(app.world)).toBe(0);
    expect(Command.bytes(app.world)[4]).toBe(0);
    app.step();

    // Mid-run commands on step 2 and step 4.
    Command.send(app.world, 2);
    Wrapped.send(app.world, 5);
    app.step();
    expect(Wrapped.read(app.world)).toBe(0);

    app.step();
    Command.send(app.world, 1);
    app.step();

    let finalX = 0;
    app.world.query(Position).each((_, p) => {
      finalX = p.x;
    });
    // 10+5 (step 0) + 0 (step 1) - 3 + 100 (step 2) + 0 (step 3) + 10 (step 4) = 122
    expect(finalX).toBe(122);

    const recording = recordingFromBytes(recordingToBytes(recorder.recording()));
    const replayApp = makeCommandApp();
    const player = new ReplayPlayer(replayApp, recording, {
      inputs: sharedInputs,
      contentHash: CONTENT,
      codeHash: CODE,
    });
    expect(player.run({ stopAtDivergence: true })).toBeNull();
    expect(replayApp.world.stateHash()).toBe(app.world.stateHash());
  }

  // Validation guards for send/read/clear.
  const Tiny = defineRecordedCommand("TinyCommand", { byteLength: 2 });
  const tinyApp = buildTestApp(createApp().use(Tiny.plugin));
  expect(() => Tiny.send(tinyApp.world, 1)).toThrow(RangeError);
  expect(() => Tiny.read(tinyApp.world)).toThrow(RangeError);
  Tiny.bytes(tinyApp.world)[0] = 9;
  Tiny.clear(tinyApp.world);
  expect(Tiny.bytes(tinyApp.world)[0]).toBe(0);

  const validApp = buildTestApp(createApp().use(Command.plugin));
  expect(() => Command.send(validApp.world, -1)).toThrow(RangeError);
  expect(() => Command.send(validApp.world, 1.5)).toThrow(RangeError);
});

test("#48: shared input lists skip unregistered resources in minimal Apps while keeping full Apps strict and deterministic", () => {
  const ExtraInput = defineRawResource("UnusedSharedInput", 4);
  const Cmd = defineRecordedCommand("SharedCommand");
  const sharedInputs = [Input, ExtraInput, Cmd.resource];

  const makeMinimalApp = (
    options: { readonly withInput?: boolean; readonly recorder?: Recorder } = {},
  ) => {
    const b = createApp({ maxEntities: 8, seed: 7 }).component(Position).use(replayPlugin);
    if (options.withInput !== false) {
      b.resource(Input).use(liveInput((step) => step % 2 === 0));
    }
    if (options.recorder) b.use(options.recorder.plugin);
    b.system("update", "move", (app) => () => {
      const dx = options.withInput !== false && app.world.readRawResource(Input)[0] === 1 ? 2 : 1;
      app.world.query(Position).each((_, p) => {
        p.x += dx;
      });
    });
    const app = buildTestApp(b);
    app.world.add(app.world.spawn(), Position, { x: 0 });
    return app;
  };

  // 1. Minimal App registers only Input out of [Input, ExtraInput, Cmd.resource].
  const minRecorder = createRecorder({
    inputs: sharedInputs,
    contentHash: CONTENT,
    codeHash: CODE,
  });
  const minApp = makeMinimalApp({ recorder: minRecorder });
  minApp.stepN(10);
  const minRecording = minRecorder.recording();
  expect(minRecording.inputs).toEqual([{ name: Input.name, byteLength: Input.byteLength }]);

  const freshMinApp = makeMinimalApp();
  const minPlayer = new ReplayPlayer(freshMinApp, minRecording, {
    inputs: sharedInputs,
    contentHash: CONTENT,
    codeHash: CODE,
  });
  expect(minPlayer.run({ stopAtDivergence: true })).toBeNull();
  expect(freshMinApp.world.stateHash()).toBe(minApp.world.stateHash());

  // 2. Minimal App with zero registered inputs from sharedInputs records 0-byte steps and replays cleanly.
  const zeroRecorder = createRecorder({
    inputs: sharedInputs,
    contentHash: CONTENT,
    codeHash: CODE,
  });
  const zeroApp = makeMinimalApp({ withInput: false, recorder: zeroRecorder });
  zeroApp.stepN(6);
  const zeroRecording = recordingFromBytes(recordingToBytes(zeroRecorder.recording()));
  expect(zeroRecording.inputs).toEqual([]);
  const freshZeroApp = makeMinimalApp({ withInput: false });
  expect(
    new ReplayPlayer(freshZeroApp, zeroRecording, {
      inputs: sharedInputs,
      contentHash: CONTENT,
      codeHash: CODE,
    }).run(),
  ).toBeNull();
  expect(freshZeroApp.world.stateHash()).toBe(zeroApp.world.stateHash());

  // 3. Full App with all sharedInputs registered produces byte-for-byte identical recordings and playback.
  const makeFullApp = (recorder?: Recorder) => {
    const b = createApp({ maxEntities: 8, seed: 7 })
      .component(Position)
      .resource(Input, ExtraInput)
      .use(Cmd.plugin)
      .use(liveInput((step) => step % 2 === 0))
      .use(replayPlugin);
    if (recorder) b.use(recorder.plugin);
    b.system("update", "move-full", (app) => () => {
      const dx = app.world.readRawResource(Input)[0] === 1 ? 2 : 1;
      const bonus = Cmd.read(app.world);
      app.world.query(Position).each((_, p) => {
        p.x += dx + bonus;
      });
    });
    const app = buildTestApp(b);
    app.world.add(app.world.spawn(), Position, { x: 0 });
    return app;
  };
  const fullRec = createRecorder({ inputs: sharedInputs, contentHash: CONTENT, codeHash: CODE });
  const strictFullRec = createRecorder({
    inputs: sharedInputs,
    contentHash: CONTENT,
    codeHash: CODE,
    strictInputs: true,
  });
  const fullApp = makeFullApp(fullRec);
  const strictFullApp = makeFullApp(strictFullRec);
  for (let i = 0; i < 8; i++) {
    if (i === 3) {
      Cmd.send(fullApp.world, 4);
      Cmd.send(strictFullApp.world, 4);
    }
    fullApp.step();
    strictFullApp.step();
  }
  expect(recordingToBytes(fullRec.recording())).toEqual(
    recordingToBytes(strictFullRec.recording()),
  );
  expect(
    new ReplayPlayer(makeFullApp(), fullRec.recording(), {
      inputs: sharedInputs,
      contentHash: CONTENT,
      codeHash: CODE,
      strictInputs: true,
    }).run(),
  ).toBeNull();

  // 4. Replaying a full-App recording on a minimal App fails explicitly, and strictInputs rejects missing resources.
  expect(
    () =>
      new ReplayPlayer(makeMinimalApp(), fullRec.recording(), {
        inputs: sharedInputs,
        contentHash: CONTENT,
        codeHash: CODE,
      }),
  ).toThrow(/LAYOUT_MISMATCH|SETUP_MISMATCH/);

  const strictRec = createRecorder({
    inputs: sharedInputs,
    contentHash: CONTENT,
    codeHash: CODE,
    strictInputs: true,
  });
  expect(() => makeMinimalApp({ recorder: strictRec })).toThrow(/RESOURCE_NOT_REGISTERED/);
  expect(
    () =>
      new ReplayPlayer(makeMinimalApp(), minRecording, {
        inputs: sharedInputs,
        contentHash: CONTENT,
        codeHash: CODE,
        strictInputs: true,
      }),
  ).toThrow(/RESOURCE_NOT_REGISTERED/);
});

test("#49: ReplayPlayer auto-detects input.sample on minimal and standard Apps while honoring explicit inputHooks", () => {
  const makeNoHookApp = (recorder?: Recorder) => {
    const b = createApp({ maxEntities: 8, seed: 13 })
      .component(Position)
      .resource(Input)
      .use(replayPlugin);
    if (recorder) b.use(recorder.plugin);
    b.system("update", "step-x", (app) => () => {
      const dx = app.world.readRawResource(Input)[0] === 9 ? 5 : 1;
      app.world.query(Position).each((_, p) => {
        p.x += dx;
      });
    });
    const app = buildTestApp(b);
    app.world.add(app.world.spawn(), Position, { x: 0 });
    return app;
  };

  // Minimal App has NO input.sample step hook; ReplayPlayer succeeds without passing inputHooks: [].
  const rec = createRecorder({ inputs: [Input], contentHash: CONTENT, codeHash: CODE });
  const source = makeNoHookApp(rec);
  source.world.rawResource(Input)[0] = 9;
  source.step();
  source.world.rawResource(Input)[0] = 0;
  source.stepN(4);
  const recording = rec.recording();

  const replayNoHook = makeNoHookApp();
  const refNoHook = makeNoHookApp();
  const player = new ReplayPlayer(replayNoHook, recording, {
    inputs: [Input],
    contentHash: CONTENT,
    codeHash: CODE,
    reference: refNoHook,
  });
  expect(player.run({ stopAtDivergence: true })).toBeNull();
  expect(replayNoHook.world.stateHash()).toBe(source.world.stateHash());

  // Standard App WITH input.sample: ReplayPlayer auto-detects and disables input.sample.
  const stdRec = createRecorder({ inputs: [Input], contentHash: CONTENT, codeHash: CODE });
  const stdApp = game({ recorder: stdRec, goesRight: (step) => step % 2 === 0 });
  stdApp.stepN(20);
  // Flip liveInput to always-false on the replay App; auto-disabling input.sample prevents live overwriting.
  const stdReplayApp = game({ goesRight: () => false });
  const stdPlayer = new ReplayPlayer(stdReplayApp, stdRec.recording(), same);
  expect(stdPlayer.run({ stopAtDivergence: true })).toBeNull();
  expect(stdReplayApp.world.stateHash()).toBe(stdApp.world.stateHash());

  // Explicit inputHooks still throws when given a nonexistent hook name (including explicit ["input.sample"] on no-hook App).
  expect(
    () =>
      new ReplayPlayer(makeNoHookApp(), recording, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        inputHooks: ["input.sample"],
      }),
  ).toThrow(/no step hook named "input\.sample"/);
  expect(
    () =>
      new ReplayPlayer(makeNoHookApp(), recording, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        inputHooks: ["missing.customHook"],
      }),
  ).toThrow(/no step hook named "missing\.customHook"/);

  // Explicit custom inputHooks disables that custom hook.
  const makeCustomHookApp = (liveValue: number, recorder?: Recorder) => {
    const b = createApp({ maxEntities: 8, seed: 21 })
      .component(Position)
      .resource(Input)
      .use(replayPlugin)
      .beforeStep("custom.sample", ({ world }) => () => {
        world.rawResource(Input)[0] = liveValue;
      });
    if (recorder) b.use(recorder.plugin);
    b.system("update", "move-custom", (app) => () => {
      const dx = app.world.readRawResource(Input)[0] ?? 0;
      app.world.query(Position).each((_, p) => {
        p.x += dx;
      });
    });
    const app = buildTestApp(b);
    app.world.add(app.world.spawn(), Position, { x: 0 });
    return app;
  };
  const customRec = createRecorder({ inputs: [Input], contentHash: CONTENT, codeHash: CODE });
  const customSource = makeCustomHookApp(3, customRec);
  customSource.stepN(5);
  const customReplay = makeCustomHookApp(99);
  const customPlayer = new ReplayPlayer(customReplay, customRec.recording(), {
    inputs: [Input],
    contentHash: CONTENT,
    codeHash: CODE,
    inputHooks: ["custom.sample"],
  });
  expect(customPlayer.run({ stopAtDivergence: true })).toBeNull();
  expect(customReplay.world.stateHash()).toBe(customSource.world.stateHash());
});

test("codec rejects embedded base64 padding and invalid UTF-8 sequences with structured ReplayError", () => {
  for (const malformedB64 of ["AA==AAAA", "A===", "AA=A", "===="]) {
    let caught: unknown;
    try {
      base64ToBytes(malformedB64);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReplayError);
    expect((caught as ReplayError).code).toBe("BAD_FORMAT");
  }

  // Pass malformed UTF-8 sequences inside JSON recording bytes (`{...}`) so decodeUtf8 validates them
  // cleanly with ReplayError("BAD_FORMAT") instead of raw RangeError from String.fromCodePoint.
  for (const badUtf8 of [
    [0xf4, 0x90, 0x80, 0x80], // U+110000 (> 0x10FFFF)
    [0xed, 0xa0, 0x80, 0x41], // U+D800 surrogate + 'A'
    [0xc0, 0x80, 0x41, 0x41], // overlong NUL
  ]) {
    const jsonBytes = new Uint8Array([0x7b, 0x22, ...badUtf8, 0x22, 0x3a, 0x31, 0x7d]);
    let caught: unknown;
    try {
      recordingFromBytes(jsonBytes);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReplayError);
    expect((caught as ReplayError).code).toBe("BAD_FORMAT");
  }
});

test("ReplayPlayer auto-disables scenes.sample alongside input.sample during non-scrub playback", () => {
  const SceneInputStub = defineRawResource("SceneInputStub", 4);
  const makeApp = (liveSceneCode: () => number, recorder?: Recorder) => {
    const b = createApp({ maxEntities: 8, seed: 5 })
      .component(Position)
      .resource(Input)
      .resource(SceneInputStub)
      .use(replayPlugin);
    if (recorder) b.use(recorder.plugin);
    b.beforeStep("input.sample", () => () => {});
    b.beforeStep("scenes.sample", ({ world }) => () => {
      const code = liveSceneCode();
      if (code !== 0) world.rawResource(SceneInputStub)[0] = code;
    });
    b.system("update", "apply-scene-input", ({ world }) => () => {
      const code = world.readRawResource(SceneInputStub)[0] ?? 0;
      world.query(Position).each((_, p) => {
        p.x += code;
      });
      world.rawResource(SceneInputStub)[0] = 0;
    });
    const app = buildTestApp(b);
    app.world.add(app.world.spawn(), Position, { x: 0 });
    return app;
  };

  let srcCode = 0;
  const recorder = createRecorder({
    inputs: [Input, SceneInputStub],
    contentHash: CONTENT,
    codeHash: CODE,
  });
  const srcApp = makeApp(() => srcCode, recorder);
  for (let i = 0; i < 6; i++) {
    srcCode = i === 2 ? 7 : 0;
    srcApp.step();
  }
  const recording = recorder.recording();

  // During non-scrub replay, live scenes.sample attempts to inject 99 on every step; ReplayPlayer must disable it.
  const replayApp = makeApp(() => 99);
  const player = new ReplayPlayer(replayApp, recording, {
    inputs: [Input, SceneInputStub],
    contentHash: CONTENT,
    codeHash: CODE,
  });
  expect(player.run({ stopAtDivergence: true })).toBeNull();
  expect(replayApp.world.stateHash()).toBe(srcApp.world.stateHash());
});
