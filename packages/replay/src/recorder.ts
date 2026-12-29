import { defineRuntimeResource, type RawResourceDef, type World } from "@takten/ecs";
import { Time, type App, type Plugin } from "@takten/core";
import { logger } from "@takten/log";

import { REPLAY_CAPTURE_PHASE } from "./command";
import { layoutHash, replayPlugin } from "./layout";
import {
  FORMAT_VERSION,
  bytesEqual,
  readInputs,
  resolveInputs,
  writeInputs,
  type RecordedStep,
  type Recording,
} from "./recording";
import { packState, unrestorable } from "./state";

const log = logger("replay");

export interface RecorderOptions {
  /** Every raw resource the game reads as input, e.g. `actions.resource` of `@takten/input`. */
  readonly inputs: readonly RawResourceDef[];
  readonly contentHash: string;
  readonly codeHash: string;
  /**
   * Keeps at least this many of the last steps and at most twice as many, however long the session is. Choose more
   * than a rollback goes back. It takes memory for three copies of the World. Without it, or with a backend that
   * cannot restore a state, all steps are kept.
   */
  readonly keepSteps?: number;
  /**
   * When false (default), unregistered resources in `inputs` are skipped cleanly so minimal test Apps can share a
   * project's input list without registering every input plugin. Set true to throw `RESOURCE_NOT_REGISTERED` if any
   * resource in `inputs` is missing from the World.
   */
  readonly strictInputs?: boolean;
  /** Publish only after every step observer and cleanup hook succeeds. */
  readonly committed?: true;
}

export interface Recorder {
  /** Add it to the App; it records from the first step. */
  readonly plugin: Plugin;
  /** `app.stepIndex` where the recording starts. Not 0 after a jump, or once `keepSteps` dropped the beginning. */
  readonly firstStep: number;
  /** Steps recorded up to where the World is now. */
  readonly length: number;
  /** The complete last step, including any input edited before the live samplers ran. */
  readonly lastStep: RecordedStep | undefined;
  /** Last completed boundary, for tools observing the same step without hashing the World twice. */
  readonly lastStepHash: number | undefined;
  /** Shared input of the last completed step. Observers must treat these bytes as immutable. */
  readonly lastStepInput: Uint8Array | undefined;
  /** Captured input while a step is incomplete. Cleared by restore or successful completion. */
  readonly pendingInput: Uint8Array | undefined;
  /** The recording up to now; call it between steps. Recording goes on. */
  recording(): Recording;
  /** The recording that ended when the World last jumped. Null if it never did, or went back to before the jump. */
  ended(): Recording | null;
}

interface State {
  readonly step: number;
  readonly bytes: Uint8Array;
}

/** A recording that can still grow. */
interface Track {
  firstStep: number;
  initialHash: number;
  /** Null: the scene as it was spawned. */
  state: Uint8Array | null;
  readonly steps: RecordedStep[];
  /** Where it can start later, oldest first. */
  later: State[];
}

/** Whether the World, now with `hash` and at `step`, is in a state that `track` went through. */
function wentThrough({ firstStep, initialHash, steps }: Track, step: number, hash: number) {
  return step === firstStep ? initialHash === hash : steps[step - firstStep - 1]?.hash === hash;
}

/**
 * Records the input bytes each step saw and the state hash it ended with. When the World is restored to a state the
 * recording went through, it continues from there. Any other state, like a loaded game or the World of the host in a
 * network game, ends the recording, and a new one starts with that state.
 */
export function createRecorder(options: RecorderOptions): Recorder {
  const { inputs, keepSteps, strictInputs } = options;
  if (keepSteps !== undefined && !(Number.isInteger(keepSteps) && keepSteps > 0)) {
    throw new RangeError(`[replay] keepSteps must be a whole number above 0, not ${keepSteps}`);
  }
  let app: App | null = null;
  let canRestore = false;
  let activeInputs: readonly RawResourceDef[] = inputs;
  /** What the next step continues. Null before the first step. */
  let track: Track | null = null;
  /** What the last step continued, and the recording that ended before it. */
  let last: Track | null = null;
  let ended: Track | null = null;
  /** The last committed bytes may differ from the sampled input after gameplay consumed it. */
  let committedInput: Uint8Array = new Uint8Array(0);
  let committedEpoch = -1;
  let beforeInput: Uint8Array | undefined;
  /** Input of the step that is running. */
  let input: Uint8Array = new Uint8Array(0);
  let pendingInput: Uint8Array | undefined;

  const rememberInput = (world: World) => {
    readInputs(world, activeInputs, committedInput);
    committedEpoch = world.mutationEpoch;
    beforeInput = undefined;
  };

  // Tools restore several times in a row, so nothing is dropped before the next step.
  const onRestore = (world: World) => {
    pendingInput = undefined;
    if (app) rememberInput(world);
    const { step } = world.resource(Time);
    const hash = world.stateHash();
    track = [last, ended].find((each) => each && wentThrough(each, step, hash)) ?? {
      firstStep: step,
      initialHash: hash,
      state: world.snapshot(),
      steps: [],
      later: [],
    };
  };

  const spawned = (world: World): Track => {
    // Input may have been sampled already, which a replay has not: hash without it.
    const sampled = readInputs(world, activeInputs);
    writeInputs(world, activeInputs, committedInput);
    const initialHash = world.stateHash();
    writeInputs(world, activeInputs, sampled);
    return { firstStep: 0, initialHash, state: null, steps: [], later: [] };
  };

  const beginStep = ({ world, stepIndex }: App) => {
    track ??= spawned(world);
    if (track !== last) {
      if (track === ended) ended = null;
      else if (last && last.steps.length > 0) {
        ended = last;
        log.warn(
          "the World jumped to a state that was not recorded: the recording ends with step {last}, a new one starts with step {first}",
          { last: last.firstStep + last.steps.length - 1, first: stepIndex },
        );
      }
      if (!last && track.state) {
        log.info(
          "the World jumped to step {first} before any step was recorded: the recording starts there",
          { first: stepIndex },
        );
      }
      last = track;
    }
    track.steps.length = stepIndex - track.firstStep;
    // Steps that run again take theirs again.
    track.later = track.later.filter(({ step }) => step <= stepIndex);
  };

  const endStep = ({ world, stepIndex }: App, of: Track) => {
    const hash = world.stateHash();
    if (beforeInput) {
      of.steps.push({
        input,
        hash,
        beforeInput: bytesEqual(beforeInput, input) ? input : beforeInput,
      });
    } else of.steps.push({ input, hash });
    rememberInput(world);
    pendingInput = undefined;
    if (!keepSteps || !canRestore || (stepIndex - of.firstStep) % keepSteps !== 0) return;
    of.later.push({ step: stepIndex, bytes: world.snapshot() });
    const [next, after] = of.later;
    if (!next || !after) return;
    // Enough steps follow `next` now: the beginning goes.
    const dropped = of.steps.splice(0, next.step - of.firstStep);
    of.initialHash = (dropped.at(-1) as RecordedStep).hash;
    of.firstStep = next.step;
    of.state = next.bytes;
    of.later = [after];
  };

  const plugin: Plugin = {
    name: "replay.recorder",
    build(b) {
      if (app) throw new Error("[replay] a recorder records one App; create another one");
      b.use(replayPlugin);
      b.resource(
        defineRuntimeResource("ReplayRecorder", {
          create: () => null,
          onRestore: (_, world) => onRestore(world),
        }),
      );
      b.startup((built) => {
        app = built;
        canRestore = !unrestorable(built);
        activeInputs = resolveInputs(built.world, inputs, strictInputs);
        committedInput = readInputs(built.world, activeInputs);
        committedEpoch = built.world.mutationEpoch;
        built.onBeforeStepInputs(() => {
          beforeInput = undefined;
          if (built.world.mutationEpoch === committedEpoch) return;
          const bytes = readInputs(built.world, activeInputs);
          if (!bytesEqual(bytes, committedInput)) beforeInput = bytes;
        });
        built.onAfterStep(
          () => endStep(built, track as Track),
          options.committed ? { committed: true } : undefined,
        );
      });
      // Scenes are spawned after `build`, so the first step is the earliest moment the initial state is known.
      b.beforeStep("replay.beginStep", () => beginStep);
      // Capture in REPLAY_CAPTURE_PHASE ("first") after all beforeStep hooks and before gameplay systems consume or clear inputs.
      b.system(REPLAY_CAPTURE_PHASE, "replay.captureInput", ({ world }) => () => {
        const bytes = readInputs(world, activeInputs);
        if (!bytesEqual(input, bytes)) input = bytes;
        pendingInput = input;
      });
    },
  };

  const recordingOf = (of: App, { firstStep, initialHash, state, steps }: Track): Recording => ({
    formatVersion: FORMAT_VERSION,
    contentHash: options.contentHash,
    codeHash: options.codeHash,
    layoutHash: layoutHash(of),
    seed: of.options.seed ?? 1,
    stepRate: of.options.stepRate ?? 60,
    inputs: activeInputs.map(({ name, byteLength }) => ({ name, byteLength })),
    firstStep,
    initialHash,
    state: state && packState(state),
    steps: steps.slice(),
  });

  const lastStep = () =>
    app && track ? track.steps[app.stepIndex - track.firstStep - 1] : undefined;
  return {
    plugin,
    get pendingInput() {
      return pendingInput?.slice();
    },
    get lastStepHash() {
      return lastStep()?.hash;
    },
    get lastStep() {
      return lastStep();
    },
    get lastStepInput() {
      return lastStep()?.input;
    },
    get firstStep() {
      return track?.firstStep ?? 0;
    },
    get length() {
      return app && track ? Math.min(track.steps.length, app.stepIndex - track.firstStep) : 0;
    },
    recording() {
      if (!app) throw new Error("[replay] the recorder's plugin was never added to an App");
      const of = track ?? spawned(app.world);
      const steps = of.steps.slice(0, app.stepIndex - of.firstStep);
      return recordingOf(app, { ...of, steps });
    },
    ended: () => (app && ended ? recordingOf(app, ended) : null),
  };
}
