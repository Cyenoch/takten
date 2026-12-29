import { expect, describe, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { defineComponent, defineRawResource, f64, i32, type EntityId } from "@takten/ecs";
import { createApp, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessPlatform } from "@takten/platform/headless";
import {
  ReplayCheckpoints,
  ReplayError,
  createRecorder,
  layoutHash,
  recordingFromBytes,
  recordingToBytes,
  replayPlugin,
  type Recorder,
  type Recording,
} from "@takten/replay";
import { Tables, buildMainTableSnapshot, defineMainTable, tablesPlugin } from "@takten/tables";
import { Effect } from "effect";

import { goOnWith, HotReplayError, hotReplay } from "./runtime/hotReload";
import type { GameModule } from "./runtime/createGameApp";

const Input = defineRawResource("HotReplayInput", 4);
const AltInput = defineRawResource("HotReplayInput", 8);
const Position = defineComponent("HotPosition", { x: f64(0), y: f64(0) });
const Shield = defineComponent("HotShield", { hp: i32(10) });

interface TuningRow {
  readonly id: "walker";
  readonly speed: number;
}
const TuningTable = defineMainTable<"walker", TuningRow>({
  name: "tuning",
  schemaHash: "tuning-v1",
  ids: ["walker"],
});

const CONTENT = "content-v1";
const CODE = "code-v1";

function liveInputPlugin(
  pattern: (step: number) => readonly [number, number],
  inputDef: typeof Input | typeof AltInput = Input,
): Plugin {
  return {
    name: "test-input",
    build(b) {
      b.beforeStep("input.sample", ({ world }) => {
        return (app) => {
          const bytes = world.rawResource(inputDef);
          const [dx, dy] = pattern(app.stepIndex);
          bytes[0] = dx & 0xff;
          bytes[1] = dy & 0xff;
        };
      });
    },
  };
}

interface BuildHarnessOptions {
  readonly extraComponent?: boolean;
  readonly speed?: number;
  readonly seed?: number;
  readonly stepRate?: number;
  readonly maxEntities?: number;
  readonly recorder?: Recorder;
  readonly noInputHook?: boolean;
  readonly inputDef?: typeof Input | typeof AltInput;
  readonly pattern?: (step: number) => readonly [number, number];
  readonly onStep?: (stepIndex: number) => void;
}

function createHarness(options: BuildHarnessOptions = {}): {
  readonly app: App;
  readonly entity: EntityId;
} {
  const {
    extraComponent = false,
    speed = 2,
    seed = 7,
    stepRate = 60,
    maxEntities = 16,
    recorder,
    inputDef = Input,
    pattern = (step) => (step < 6 ? [1, 0] : [0, 2]),
    onStep,
  } = options;

  const builder = createApp({ maxEntities, seed, stepRate })
    .layer(headlessPlatform())
    .component(Position)
    .resource(inputDef)
    .use(assetsPlugin)
    .use(
      tablesPlugin({
        mainData: buildMainTableSnapshot(
          { tuning: TuningTable },
          { tuning: [{ id: "walker", speed }] },
        ),
      }),
    )
    .use(replayPlugin);
  if (extraComponent) {
    builder.component(Shield);
  }
  if (!options.noInputHook) builder.use(liveInputPlugin(pattern, inputDef));
  if (recorder) {
    builder.use(recorder.plugin);
  }
  builder.system("update", "move", (app) => {
    const query = app.world.query(Position);
    const bytes = app.world.readRawResource(inputDef);
    const tableSpeed = app.get(Tables).get(TuningTable, "walker").speed;
    return () => {
      onStep?.(app.stepIndex);
      query.each((_, pos) => {
        pos.x += (bytes[0] ?? 0) * tableSpeed;
        pos.y += (bytes[1] ?? 0) * tableSpeed;
      });
    };
  });

  const app = buildTestApp(builder);
  const entity = app.world.spawn();
  app.world.add(entity, Position, { x: 0, y: 0 });
  if (extraComponent) {
    app.world.add(entity, Shield, { hp: 25 });
  }
  return { app, entity };
}

function recordSession(
  steps: number,
  options: Omit<BuildHarnessOptions, "recorder"> & { readonly keepSteps?: number } = {},
): {
  readonly recording: Recording;
  readonly finalHash: number;
  readonly finalPos: { x: number; y: number };
} {
  const recorder = createRecorder({
    inputs: [options.inputDef ?? Input],
    contentHash: CONTENT,
    codeHash: CODE,
    ...(options.keepSteps !== undefined && { keepSteps: options.keepSteps }),
  });
  const { app, entity } = createHarness({ ...options, recorder });
  app.stepN(steps);
  const pos = app.world.get(entity, Position);
  return {
    recording: recorder.recording(),
    finalHash: app.world.stateHash(),
    finalPos: { x: pos.x, y: pos.y },
  };
}

test("hot reload restores the previous sampler states after success and failure on either layout", () => {
  const { recording } = recordSession(4);
  const options = {
    inputs: [Input],
    contentHash: CONTENT,
    codeHash: CODE,
    allowLayoutChange: true,
  };
  for (const extraComponent of [false, true]) {
    const { app } = createHarness({ extraComponent, noInputHook: true });
    app.registerStepHook("scenes.sample", () => {
      throw new Error("unexpected live sample");
    });
    app.setStepHookEnabled("scenes.sample", false);
    expect(hotReplay(recording, app, options).step).toBe(4);
    expect(app.stepHookEnabled("scenes.sample")).toBe(false);
    const { app: failing } = createHarness({
      extraComponent,
      onStep: () => {
        throw new Error("reload failed");
      },
    });
    const { app: reference } = createHarness();
    failing.setStepHookEnabled("input.sample", false);
    expect(() => hotReplay(recording, failing, { ...options, reference })).toThrow("reload failed");
    expect(failing.stepHookEnabled("input.sample")).toBe(false);
    expect(reference.stepHookEnabled("input.sample")).toBe(true);
  }
});

test("dev snapshot resume notifies listeners once at the final step", async () => {
  const { recording, finalHash } = recordSession(15, { keepSteps: 5 });
  expect(recording.firstStep).toBeGreaterThan(0);
  const before: number[][] = [];
  const during: number[][] = [];
  const { app } = createHarness({
    onStep: (step) => {
      if (step === recording.firstStep) {
        app.onTimelineSeek((delta) => during.push([app.stepIndex, delta]));
      }
    },
  });
  app.onTimelineSeek((delta) => before.push([app.stepIndex, delta]));
  app.setStepHookEnabled("input.sample", false);

  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement: () => ({ style: {}, remove() {} }), body: { append() {} } },
  });
  try {
    const game: GameModule = { inputs: [Input], configure: () => Effect.succeed(createApp()) };
    await Effect.runPromise(
      goOnWith(recording, app, game, { contentHash: CONTENT, codeHash: CODE }),
    );
    const short = recordSession(3).recording;
    for (const extraComponent of [false, true]) {
      const { app: broken } = createHarness({
        extraComponent,
        noInputHook: true,
        onStep: () => {
          throw new Error("dev resume failed");
        },
      });
      broken.registerStepHook("scenes.sample", () => {
        throw new Error("live sampler ran");
      });
      await expect(
        Effect.runPromise(
          goOnWith(
            short,
            broken,
            game,
            { contentHash: CONTENT, codeHash: CODE },
            { allowLayoutChange: true },
          ),
        ),
      ).rejects.toThrow("dev resume failed");
      expect(broken.stepHookEnabled("scenes.sample")).toBe(true);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  }

  expect(app.stepHookEnabled("input.sample")).toBe(false);
  expect(app.world.stateHash()).toBe(finalHash);
  expect(before).toEqual([[15, 15]]);
  expect(during).toEqual([[15, 15]]);
});

describe("R-15 hotReplay allowLayoutChange", () => {
  test("unchanged layout keeps fast snapshot and checkpoint recovery path", () => {
    const { recording, finalHash, finalPos } = recordSession(20);
    const checkpoints = new ReplayCheckpoints({ now: () => 0 });

    // First pass populates checkpoints; second pass with same layout should jump from checkpoint without re-running step 0.
    const { app: firstApp } = createHarness();
    const first = hotReplay(recording, firstApp, {
      inputs: [Input],
      contentHash: CONTENT,
      codeHash: CODE,
      checkpoints,
    });
    expect(first).toMatchObject({
      kind: "snapshot-replay",
      step: 20,
      end: 20,
      divergence: null,
      contentChanged: false,
      codeChanged: false,
    });
    expect(firstApp.world.stateHash()).toBe(finalHash);

    const executedSteps: number[] = [];
    const { app: secondApp, entity } = createHarness({
      onStep: (step) => executedSteps.push(step),
    });
    const second = hotReplay(recording, secondApp, {
      inputs: [Input],
      contentHash: CONTENT,
      codeHash: CODE,
      checkpoints,
      targetStep: 12,
    });
    expect(second.kind).toBe("snapshot-replay");
    expect(second.step).toBe(12);
    expect(second.end).toBe(20);
    // Restored directly from L0 hot checkpoint at step 12, so 0 steps re-executed (never replayed from step 0).
    expect(executedSteps).toEqual([]);
    expect(second.masterInputs.steps).toHaveLength(20);
    expect(secondApp.world.get(entity, Position)).toEqual({ x: 12, y: 24 });

    // Also verifies state-snapshot recordings (`keepSteps` -> `recording.state !== null`, `firstStep > 0`) restore cleanly.
    const windowed = recordSession(15, { keepSteps: 5 });
    expect(windowed.recording.state).not.toBeNull();
    expect(windowed.recording.firstStep).toBeGreaterThan(0);
    const { app: snapApp } = createHarness();
    const snapResult = hotReplay(windowed.recording, snapApp, {
      inputs: [Input],
      contentHash: CONTENT,
      codeHash: CODE,
    });
    expect(snapResult.kind).toBe("snapshot-replay");
    expect(snapResult.step).toBe(15);
    expect(snapApp.world.stateHash()).toBe(windowed.finalHash);
    expect(finalPos).toEqual({ x: 12, y: 56 });
  });

  test("layout change with allowLayoutChange: false (and default) fails explicitly with diagnostic context", () => {
    const { recording } = recordSession(10);
    const { app: changedApp } = createHarness({ extraComponent: true });
    const nextLayout = layoutHash(changedApp);
    expect(nextLayout).not.toBe(recording.layoutHash);

    for (const allowLayoutChange of [undefined, false] as const) {
      let caught: unknown;
      try {
        hotReplay(recording, changedApp, {
          inputs: [Input],
          contentHash: CONTENT,
          codeHash: "code-v2",
          ...(allowLayoutChange !== undefined && { allowLayoutChange }),
          targetStep: 6,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ReplayError);
      expect(caught).toBeInstanceOf(HotReplayError);
      const err = caught as HotReplayError;
      expect(err.code).toBe("LAYOUT_MISMATCH");
      expect(err.message).toContain(recording.layoutHash);
      expect(err.message).toContain(nextLayout);
      expect(err.message).toContain("allowLayoutChange");
      expect(err.diagnostics).toEqual({
        recordedLayoutHash: recording.layoutHash,
        actualLayoutHash: nextLayout,
        step: 6,
        firstStep: 0,
        end: 10,
        allowLayoutChange: false,
      });
    }
  });

  test("layout change with allowLayoutChange: true executes Input-Only replay to targetStep and preserves full future masterInputs", () => {
    const { recording } = recordSession(12);
    const originalStepsSnapshot = recording.steps.map((s) => ({
      input: s.input.slice(),
      hash: s.hash,
    }));

    // Pause/scrub at step 5 while layout changes (new Shield component added).
    const { app: reloadedApp, entity } = createHarness({ extraComponent: true });
    const result = hotReplay(recording, reloadedApp, {
      inputs: [Input],
      contentHash: "content-v2",
      codeHash: "code-v2",
      allowLayoutChange: true,
      targetStep: 5,
    });

    expect(result).toEqual({
      kind: "input-only-replay",
      step: 5,
      end: 12,
      previousLayoutHash: recording.layoutHash,
      layoutHash: layoutHash(reloadedApp),
      replayedSteps: 5,
      masterInputs: expect.objectContaining({
        firstStep: 0,
      }),
      contentChanged: true,
      codeChanged: true,
    });
    expect(reloadedApp.stepIndex).toBe(5);
    expect(reloadedApp.world.get(entity, Position)).toEqual({ x: 10, y: 0 });
    expect(reloadedApp.world.get(entity, Shield)).toEqual({ hp: 25 });

    // Full masterInputs (including future steps 5..11 after cursor) are preserved without truncation or corruption.
    expect(result.masterInputs.steps).toHaveLength(12);
    expect(result.masterInputs.steps[1]!.input).toBe(result.masterInputs.steps[0]!.input);
    expect(result.masterInputs.steps[7]!.input).toBe(result.masterInputs.steps[6]!.input);
    for (let i = 0; i < 12; i++) {
      expect(result.masterInputs.steps[i]!.input).toEqual(originalStepsSnapshot[i]!.input);
    }

    // Replaying all the way to the end along preserved masterInputs produces the exact deterministic final state.
    const { app: fullReplayApp, entity: fullEntity } = createHarness({ extraComponent: true });
    const fullResult = hotReplay(result.masterInputs, fullReplayApp, {
      inputs: [Input],
      contentHash: "content-v2",
      codeHash: "code-v2",
      allowLayoutChange: true,
    });
    expect(fullResult.kind).toBe("input-only-replay");
    if (fullResult.kind !== "input-only-replay") throw new Error("expected input-only-replay");
    expect(fullResult.step).toBe(12);
    expect(fullResult.replayedSteps).toBe(12);
    // Steps 0..5: dx=1,dy=0 (*2) -> x=12, y=0. Steps 6..11: dx=0,dy=2 (*2) -> y=24.
    expect(fullReplayApp.world.get(fullEntity, Position)).toEqual({ x: 12, y: 24 });

    // Must match an independent clean run fed the exact same inputs on the new layout.
    const { app: referenceApp } = createHarness({ extraComponent: true });
    referenceApp.setStepHookEnabled("input.sample", false);
    for (const step of recording.steps) {
      referenceApp.world.rawResource(Input).set(step.input);
      referenceApp.step();
    }
    expect(fullReplayApp.world.stateHash()).toBe(referenceApp.world.stateHash());

    // Mutating caller recording step buffers after hotReplay must not pollute returned masterInputs.
    const origByte0 = originalStepsSnapshot[0]!.input[0]!;
    const origByte7 = originalStepsSnapshot[7]!.input[1]!;
    recording.steps[0]!.input[0] = origByte0 ^ 0xff;
    recording.steps[7]!.input[1] = origByte7 ^ 0xff;
    expect(result.masterInputs.steps[0]!.input[0]).toBe(origByte0);
    expect(result.masterInputs.steps[7]!.input[1]).toBe(origByte7);
  });

  test("a hot reload owns future between-step input from a binary recording", () => {
    const recorder = createRecorder({ inputs: [Input], contentHash: CONTENT, codeHash: CODE });
    const { app } = createHarness({ recorder });
    app.step();
    app.world.rawResource(Input)[0] = 4;
    app.step();
    const bytes = recordingToBytes(recorder.recording());
    for (const extraComponent of [false, true]) {
      const recording = recordingFromBytes(Buffer.from(bytes));
      const result = hotReplay(recording, createHarness({ extraComponent }).app, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        allowLayoutChange: true,
        targetStep: 1,
      });
      recording.steps[1]!.beforeInput![0] = 9;
      expect(result.masterInputs.steps[1]!.beforeInput![0]).toBe(4);
      expect(result.masterInputs.steps[1]!.input[0]).toBe(1);
    }
  });

  test("cross-layout input-only hotReplay invalidates stale ReplayCheckpoints and allows safe reuse on new layout", () => {
    const cases = [
      {
        steps: 20,
        createCheckpoints: () => new ReplayCheckpoints({ now: () => 0 }),
        expectArchived: false,
      },
      {
        steps: 20,
        createCheckpoints: () => new ReplayCheckpoints({ now: () => 0, sameBeginning: true }),
        expectArchived: false,
      },
      {
        steps: 2000,
        createCheckpoints: () => new ReplayCheckpoints(),
        expectArchived: true,
      },
    ] as const;

    for (const { steps, createCheckpoints, expectArchived } of cases) {
      const { recording: recL1 } = recordSession(steps);
      const checkpoints = createCheckpoints();
      const { app: populateAppL1 } = createHarness();
      hotReplay(recL1, populateAppL1, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        checkpoints,
      });
      expect(checkpoints.byteLength).toBeGreaterThan(0);
      if (expectArchived) {
        expect(checkpoints.archivedCount).toBeGreaterThan(0);
      }

      // Cross-layout input-only hotReplay must clear all stale L1 snapshots before stepping.
      const { app: appL2, entity: entityL2 } = createHarness({ extraComponent: true });
      const crossResult = hotReplay(recL1, appL2, {
        inputs: [Input],
        contentHash: "content-v2",
        codeHash: "code-v2",
        allowLayoutChange: true,
        targetStep: 5,
        checkpoints,
      });
      expect(crossResult.kind).toBe("input-only-replay");
      expect(checkpoints.byteLength).toBe(0);
      expect(checkpoints.archivedCount).toBe(0);
      expect(appL2.world.get(entityL2, Shield)).toEqual({ hp: 25 });

      // Subsequent recording and checkpointed replay on L2 reuse the cleared instance cleanly without L1 contamination.
      const { recording: recL2, finalHash: hashL2 } = recordSession(20, { extraComponent: true });
      const { app: populateAppL2 } = createHarness({ extraComponent: true });
      const popL2 = hotReplay(recL2, populateAppL2, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        checkpoints,
      });
      expect(popL2.kind).toBe("snapshot-replay");
      expect(populateAppL2.world.stateHash()).toBe(hashL2);
      expect(checkpoints.byteLength).toBeGreaterThan(0);

      const executedSteps: number[] = [];
      const { app: seekAppL2, entity: seekEntityL2 } = createHarness({
        extraComponent: true,
        onStep: (step) => executedSteps.push(step),
      });
      const seekL2 = hotReplay(recL2, seekAppL2, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        checkpoints,
        targetStep: 12,
      });
      expect(seekL2.kind).toBe("snapshot-replay");
      expect(seekL2.step).toBe(12);
      expect(executedSteps.length).toBeLessThan(12);
      expect(seekAppL2.world.get(seekEntityL2, Position)).toEqual({ x: 12, y: 24 });
      expect(seekAppL2.world.get(seekEntityL2, Shield)).toEqual({ hp: 25 });
    }

    // Even if a step throws mid-loop during cross-layout input-only replay, stale checkpoints are already cleared.
    const { recording: shortL1 } = recordSession(10);
    const throwingCheckpoints = new ReplayCheckpoints({ now: () => 0 });
    const { app: popApp } = createHarness();
    hotReplay(shortL1, popApp, {
      inputs: [Input],
      contentHash: CONTENT,
      codeHash: CODE,
      checkpoints: throwingCheckpoints,
    });
    expect(throwingCheckpoints.byteLength).toBeGreaterThan(0);

    const { app: throwingAppL2 } = createHarness({
      extraComponent: true,
      onStep: (step) => {
        if (step === 2) throw new Error("step boom");
      },
    });
    expect(() =>
      hotReplay(shortL1, throwingAppL2, {
        inputs: [Input],
        contentHash: "content-v2",
        codeHash: "code-v2",
        allowLayoutChange: true,
        targetStep: 5,
        checkpoints: throwingCheckpoints,
      }),
    ).toThrow(/step boom/);
    expect(throwingCheckpoints.byteLength).toBe(0);
    expect(throwingCheckpoints.archivedCount).toBe(0);
  });

  test("boundary conditions: step 0 reload, parameter changes with layout reload, and invalid/corrupted inputs fail explicitly", () => {
    // 1. Step 0 reload with future masterInputs preserved.
    const { recording: futureRecording } = recordSession(8);
    const { app: step0App, entity: step0Entity } = createHarness({ extraComponent: true });
    const step0Result = hotReplay(futureRecording, step0App, {
      inputs: [Input],
      contentHash: CONTENT,
      codeHash: "code-v2",
      allowLayoutChange: true,
      targetStep: 0,
    });
    expect(step0Result.kind).toBe("input-only-replay");
    if (step0Result.kind !== "input-only-replay") throw new Error("expected input-only-replay");
    expect(step0Result.step).toBe(0);
    expect(step0Result.end).toBe(8);
    expect(step0Result.replayedSteps).toBe(0);
    expect(step0Result.masterInputs.steps).toHaveLength(8);
    expect(step0App.world.get(step0Entity, Position)).toEqual({ x: 0, y: 0 });

    // Empty recording at step 0 with layout change: fails when strict, succeeds when allowLayoutChange: true.
    const { recording: emptyRecording } = recordSession(0);
    const { app: strictEmptyApp } = createHarness({ extraComponent: true });
    expect(() =>
      hotReplay(emptyRecording, strictEmptyApp, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: "code-v2",
      }),
    ).toThrow(/LAYOUT_MISMATCH/);
    const { app: allowedEmptyApp } = createHarness({ extraComponent: true });
    const emptyRes = hotReplay(emptyRecording, allowedEmptyApp, {
      inputs: [Input],
      contentHash: CONTENT,
      codeHash: "code-v2",
      allowLayoutChange: true,
    });
    expect(emptyRes.kind).toBe("input-only-replay");
    if (emptyRes.kind !== "input-only-replay") throw new Error("expected input-only-replay");
    expect(emptyRes.step).toBe(0);
    expect(emptyRes.replayedSteps).toBe(0);

    // 2. Simultaneous layout change + simulation parameter/table value change (`speed: 2 -> 5`).
    const { app: tunedApp, entity: tunedEntity } = createHarness({
      extraComponent: true,
      speed: 5,
    });
    const tunedResult = hotReplay(futureRecording, tunedApp, {
      inputs: [Input],
      contentHash: "tables-v2",
      codeHash: "code-v2",
      allowLayoutChange: true,
      targetStep: 8,
    });
    expect(tunedResult.kind).toBe("input-only-replay");
    // Steps 0..5: dx=1 * 5 * 6 = 30. Steps 6..7: dy=2 * 5 * 2 = 20.
    expect(tunedApp.world.get(tunedEntity, Position)).toEqual({ x: 30, y: 20 });

    // 3. Corrupted input byteLength fails explicitly (even when layout changed & allowLayoutChange: true).
    const corrupted: Recording = {
      ...futureRecording,
      steps: futureRecording.steps.map((s, idx) =>
        idx === 4 ? { ...s, input: new Uint8Array([1, 2]) } : s,
      ),
    };
    const { app: badInputApp } = createHarness({ extraComponent: true });
    expect(() =>
      hotReplay(corrupted, badInputApp, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        allowLayoutChange: true,
      }),
    ).toThrow(/BAD_FORMAT.*step 4/);

    // 4. Snapshot-backed recording (`state !== null` / `firstStep > 0`) cannot input-only replay across layout change.
    const windowed = recordSession(15, { keepSteps: 5 });
    const { app: cannotRestoreApp } = createHarness({ extraComponent: true });
    expect(() =>
      hotReplay(windowed.recording, cannotRestoreApp, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        allowLayoutChange: true,
      }),
    ).toThrow(/CANNOT_RESTORE/);

    // 5. Input resource layout mismatch (`HotReplayInput:4` vs `HotReplayInput:8`) fails explicitly.
    const { app: altInputApp } = createHarness({ inputDef: AltInput, extraComponent: true });
    expect(() =>
      hotReplay(futureRecording, altInputApp, {
        inputs: [AltInput],
        contentHash: CONTENT,
        codeHash: CODE,
        allowLayoutChange: true,
      }),
    ).toThrow(/SETUP_MISMATCH/);

    // 6. Seed mismatch and out-of-range targetStep fail explicitly.
    const { app: wrongSeedApp } = createHarness({ seed: 99, extraComponent: true });
    expect(() =>
      hotReplay(futureRecording, wrongSeedApp, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        allowLayoutChange: true,
      }),
    ).toThrow(/SETUP_MISMATCH/);

    const { app: rangeApp } = createHarness({ extraComponent: true });
    expect(() =>
      hotReplay(futureRecording, rangeApp, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        allowLayoutChange: true,
        targetStep: 99,
      }),
    ).toThrow(RangeError);

    // 7. Non-zero App stepIndex fails explicitly on input-only replay.
    const { app: steppedApp } = createHarness({ extraComponent: true });
    steppedApp.stepN(2);
    expect(() =>
      hotReplay(futureRecording, steppedApp, {
        inputs: [Input],
        contentHash: CONTENT,
        codeHash: CODE,
        allowLayoutChange: true,
      }),
    ).toThrow(/SETUP_MISMATCH/);
  });
});
