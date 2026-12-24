import type { EntityId, QueryTerm } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App, AppOptions, Plugin } from "@takten/core";
import { actionsForResource, assertValidInputBlock, playerInput } from "@takten/input";
import { logStepsFrom } from "@takten/log";
import { Platform, type PlatformApi } from "@takten/platform";
import type { HeadlessPlatform } from "@takten/platform/headless";
import {
  base64ToBytes,
  createRecorder,
  recordingToBytes,
  suspendInputHooks,
  type Recorder,
} from "@takten/replay";
import type { SceneLaunch } from "@takten/scene/runtime";
import { Effect, type Scope } from "effect";

import {
  createGameApp,
  resolveGameLaunch,
  type GameModule,
  type StartOptions,
} from "./createGameApp";
import { HeldActions } from "./holdAction";
import { withLaunch, type RunHashes } from "./runHashes";

/** Steps between the states that `goTo` starts from, and how many are kept besides the first. */
const STATE_EVERY = 300;
const MAX_STATES = 20;
/** The same for states that something else than a step made. Steps alone do not lead to them. */
const MAX_CHANGED = 100;

type Inputs = GameModule["inputs"];

/** As in a recording: one resource after the other. */
function readInput({ world }: App, inputs: Inputs): Uint8Array {
  const all = inputs.map((def) => world.readRawResource(def));
  const bytes = new Uint8Array(all.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of all) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

export function writeInput({ world }: App, inputs: Inputs, bytes: Uint8Array): void {
  let at = 0;
  for (const def of inputs) {
    world.rawResource(def).set(bytes.subarray(at, at + def.byteLength));
    at += def.byteLength;
  }
}

interface PastStep {
  /** As its systems found it. */
  readonly input: Uint8Array;
  /** Of the World after it. */
  readonly hash: number;
}

interface PastState {
  readonly bytes: Uint8Array;
  /** Something else than the step before it made it. */
  readonly changed: boolean;
}

/**
 * States to go back to, each as the next step found it: a test, a menu or the lobby may have changed the World since
 * the step before. And the steps between them.
 */
class StateHistory {
  /** By the number of steps before it, oldest first. */
  private readonly states = new Map<number, PastState>();
  /** By their index. Those are missing that do not follow from the state before them. */
  private readonly steps: (PastStep | undefined)[] = [];
  /** Of the step that runs. */
  private stepInput: Uint8Array = new Uint8Array(0);
  /** Of the World after the last step. */
  private input: Uint8Array = new Uint8Array(0);
  private hash = -1;

  constructor(private readonly inputs: Inputs) {}

  readonly plugin: Plugin = {
    name: "run.history",
    build: (b) => {
      b.startup((app) => {
        this.input = readInput(app, this.inputs);
        app.onAfterStep(() => {
          this.input = readInput(app, this.inputs);
          this.hash = app.world.stateHash();
          this.steps[app.stepIndex - 1] = { input: this.stepInput, hash: this.hash };
        });
      });
      // Systems may consume input, so it is read before them and after every step hook.
      b.system("first", "run.captureInput", (app) => () => {
        this.stepInput = readInput(app, this.inputs);
      });
      b.beforeStep("run.history", () => (app) => {
        // The input of this step may have been sampled already. It is not part of the state before it.
        const sampled = readInput(app, this.inputs);
        writeInput(app, this.inputs, this.input);
        const { stepIndex, world } = app;
        this.forgetAfter(stepIndex);
        const changed = world.stateHash() !== this.hash;
        if (changed || stepIndex % STATE_EVERY === 0) this.keep(app, changed);
        writeInput(app, this.inputs, sampled);
      });
    },
  };

  /** Restores the last state that is not after `step`. Returns the steps from there to `step`. */
  restore(app: App, step: number): PastStep[] {
    const from = Math.max(...[...this.states.keys()].filter((at) => at <= step));
    const between = Array.from({ length: step - from }, (_, i) => {
      const past = this.steps[from + i];
      if (past) return past;
      throw new Error(
        `[run] cannot go to step ${step}: something else than a step changed the World at step ${from + i}, and that state is not kept`,
      );
    });
    this.forgetAfter(step);
    app.world.restore((this.states.get(from) as PastState).bytes);
    this.input = readInput(app, this.inputs);
    this.hash = app.world.stateHash();
    return between;
  }

  private forgetAfter(step: number): void {
    for (const at of this.states.keys()) if (at > step) this.states.delete(at);
    if (this.steps.length > step) this.steps.length = step;
  }

  private keep({ world, stepIndex }: App, changed: boolean): void {
    this.states.set(stepIndex, { bytes: world.snapshot(), changed });
    // The first one stays, so that the run can always start over.
    const alike = [...this.states].filter(([at, state]) => at > 0 && state.changed === changed);
    const oldest = alike[0]?.[0];
    if (oldest === undefined || alike.length <= (changed ? MAX_CHANGED : MAX_STATES)) return;
    this.states.delete(oldest);
    if (changed) this.steps[oldest] = undefined;
  }
}

interface Past {
  readonly recorder: Recorder;
  readonly history: StateHistory;
}

interface GameRunParts<P> {
  readonly app: App;
  readonly platform: P;
  readonly launch: SceneLaunch;
  /** With plugins that are part of the app. Undefined if nothing is recorded. */
  readonly past: Past | undefined;
  readonly inputs: Inputs;
  readonly injection: InputInjection;
  readonly onClose?: (() => Promise<void> | void) | undefined;
}

/** With a clock and input that only do what they are told. */
type SteppedPlatform = PlatformApi & Pick<HeadlessPlatform, "clock" | "input">;

/** Validated per-seat action bytes injected directly into the normal recorded step boundary. */
export interface InjectedInputBlock {
  readonly seat: number;
  readonly layout: string;
  /** Encoded seat block bytes (Uint8Array, base64, or even-length lowercase hex). */
  readonly bytes: Uint8Array | string;
}

interface InputInjection {
  apply?: () => void;
}

function decodeInjectedBytes(raw: Uint8Array | string, stride: number): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (typeof raw !== "string") throw new Error("[run] expected input bytes as hex or base64");
  if (raw.length === stride * 2 && /^[0-9a-f]+$/i.test(raw)) {
    const out = new Uint8Array(raw.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  if (raw.length !== Math.ceil(stride / 3) * 4)
    throw new Error("[run] invalid encoded input length");
  return base64ToBytes(raw);
}

/** A game that somebody steps: a test, without a screen, or an agent that tries its change, in a page. */
export class GameRun<P extends SteppedPlatform = HeadlessPlatform> {
  readonly app: App;
  /** With `input.emit` and `setGamepads` for single devices, `setViewport` and more. */
  readonly platform: P;
  readonly launch: SceneLaunch;
  private readonly recorded: Past | undefined;
  private readonly inputs: Inputs;
  private readonly actions: HeldActions;
  private readonly injection: InputInjection;
  private readonly onClose: (() => Promise<void> | void) | undefined;

  /** @internal */
  constructor({ app, platform, past, inputs, injection, onClose, launch }: GameRunParts<P>) {
    this.app = app;
    this.launch = launch;
    this.platform = platform;
    this.recorded = past;
    this.inputs = inputs;
    this.injection = injection;
    this.actions = new HeldActions(app, platform.input);
    this.onClose = onClose;
  }

  /** Steps that have run; 0 before the first one. */
  get stepIndex(): number {
    return this.app.stepIndex;
  }

  /** Equal for equal states of the simulation. */
  get stateHash(): number {
    return this.app.world.stateHash();
  }

  /** The entities that a query with these terms has now. Read them with `app.world.get(entity, Component)`. */
  entities(...terms: readonly QueryTerm[]): EntityId[] {
    const found: EntityId[] = [];
    this.app.world.query(...terms).each((entity) => void found.push(entity));
    return found;
  }

  /**
   * Presses the key that a player has for an action, until it is called with `false`. Directions have names like
   * "move.left". Menus and the game see the key as if somebody pressed it.
   */
  hold(action: string, down = true, player = 0): void {
    this.actions.set(action, down, player);
  }

  /** Runs simulation steps and nothing else: no frame callbacks, `onceEvent` or UI. */
  step(steps = 1): void {
    this.app.stepN(steps);
  }

  /** Runs display frames that each last as long as a step, with what a player would see and hear. */
  frame(frames = 1): void {
    const { app, platform } = this;
    for (let i = 0; i < frames; i++) {
      platform.clock.advance(app.stepDt * 1000);
      app.frame(app.stepDt);
    }
  }

  /** Validate the entire request before emitting events. Override only the first step that runs. */
  withInputBlocks(blocks: readonly InjectedInputBlock[], run: () => void): void {
    if (!Array.isArray(blocks)) throw new Error("[run] expected an array of input blocks");
    if (!blocks.length) return run();
    const actions = this.inputs
      .filter((def) => this.app.world.hasResource(def))
      .map(actionsForResource)
      .find((item) => item !== undefined);
    if (!actions)
      throw new Error(
        "[run] cannot inject input blocks: the game registers no @takten/input actions",
      );
    if (blocks.length > actions.players) throw new Error("[run] too many input blocks");
    const seats = new Set<number>();
    for (const { seat, layout } of blocks) {
      if (!Number.isInteger(seat) || seat < 0 || seat >= actions.players)
        throw new RangeError(`[run] invalid seat ${seat}`);
      if (seats.has(seat)) throw new Error(`[run] duplicate input seat ${seat}`);
      seats.add(seat);
      if (typeof layout !== "string" || layout.length > 65536)
        throw new Error("[run] missing or oversized input layout");
    }
    const validated = blocks.map(({ seat, bytes, layout }) => {
      const block = decodeInjectedBytes(bytes, actions.layout.stride);
      assertValidInputBlock(actions, block, layout);
      return { seat, block: bytes instanceof Uint8Array ? block.slice() : block };
    });
    this.injection.apply = () => {
      delete this.injection.apply;
      for (const { seat, block } of validated) playerInput(this.app, actions, seat).set(block);
    };
    try {
      run();
    } finally {
      delete this.injection.apply;
    }
  }

  injectInputBlocks(blocks: readonly InjectedInputBlock[], mode: "frame" | "step" = "frame"): void {
    if (blocks.length === 0) return;
    this.withInputBlocks(blocks, () => {
      if (mode === "frame") this.frame();
      else if (this.app.time.scale > 0) this.step();
    });
  }

  holdActions(actions: Readonly<Record<string, boolean>>): void {
    this.actions.setAll(actions);
  }

  /**
   * Back to how the step after step number `step` found the World. Later steps are forgotten. Input that is held now
   * stays held.
   */
  goTo(step: number): void {
    const { app, inputs } = this;
    const { history } = this.past();
    const { world } = app;
    if (!Number.isInteger(step) || step < 0 || step > app.stepIndex) {
      throw new RangeError(`[run] cannot go to step ${step}; the run is at step ${app.stepIndex}`);
    }
    if (step === app.stepIndex) return;
    const fixed = app
      .providedContracts()
      .find(({ capabilities: c }) => !c.presentationOnly && !c.rollback);
    if (fixed) {
      throw new Error(
        `[run] cannot go back: "${fixed.backend}" for "${fixed.service.key}" cannot restore a state; start a new run`,
      );
    }
    const steps = history.restore(app, step);
    const resume = suspendInputHooks(app);
    try {
      for (const { input, hash } of steps) {
        writeInput(app, inputs, input);
        app.step();
        if (world.stateHash() === hash) continue;
        throw new Error(
          `[run] step ${app.stepIndex} computes something else when it runs again: the game keeps state outside the World, which "takten run --synctest" finds, or something else than steps keeps changing the World`,
        );
      }
    } finally {
      resume();
    }
    logStepsFrom(app, step);
  }

  /**
   * Everything up to now, for `takten replay`. It starts later if the World was restored to a state that the run did
   * not step through, which includes `goTo` to a step before which something else changed the World.
   */
  recording(): Uint8Array<ArrayBuffer> {
    return new Uint8Array(recordingToBytes(this.past().recorder.recording()));
  }

  close(): Promise<void> | void {
    return this.onClose?.();
  }

  private past(): Past {
    if (this.recorded) return this.recorded;
    throw new Error("[run] this run was started with `record: false`");
  }
}

/** The game at step 0, tied to the caller's `Scope`. */
export const openRun = Effect.fn("Run.open")(function* <P extends SteppedPlatform>(
  game: GameModule,
  platform: P,
  start: StartOptions,
  hashes: RunHashes,
  {
    record = true,
    onClose,
    ...options
  }: AppOptions & { readonly record?: boolean; readonly onClose?: () => Promise<void> | void } = {},
): Effect.fn.Return<GameRun<P>, unknown, Scope.Scope> {
  const { inputs } = game;
  const launch = yield* Effect.try({
    try: () => resolveGameLaunch(game, start),
    catch: (error) => error,
  });
  const past = record
    ? {
        recorder: createRecorder({ inputs, ...withLaunch(hashes, launch) }),
        history: new StateHistory(inputs),
      }
    : undefined;
  const injection: InputInjection = {};
  const plugins: Plugin[] = [
    {
      name: "run.inject",
      build(b) {
        b.beforeStep("run.inject", () => () => injection.apply?.());
      },
    },
  ];
  if (past) plugins.push(past.recorder.plugin, past.history.plugin);
  const { app } = yield* createGameApp(game, { ...start, app: options, plugins }, launch).pipe(
    Effect.provideService(Platform, platform),
  );
  // Players can do without an image that did not load; here it is a mistake in the project.
  const assets = app.tryGet(Assets);
  if (assets) yield* assets.whenLoaded();
  return new GameRun({ app, platform, past, inputs, injection, onClose, launch });
});
