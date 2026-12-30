import type {
  ActionTrial2D,
  ActionInput2D,
  ActionSubject2D,
  ActionGeometry2D,
  ActionResult2D,
} from "@takten/animation";
import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { defineRecordedCommand, suspendInputHooks } from "@takten/replay";

const command = defineRecordedCommand("editor.trial.command");
export interface TrialSelection extends ActionSubject2D {
  readonly fixture: ActionTrial2D;
  readonly inputs: readonly ActionInput2D[];
}
export interface ActionSample extends ActionResult2D, ActionGeometry2D {
  readonly step: number;
  readonly input?: string;
}

export function trialInputs(fixture: ActionTrial2D, inputs: readonly ActionInput2D[]) {
  const result = new Map<number, number>();
  for (const { step, action } of inputs) {
    const code = fixture.actions.indexOf(action) + 1;
    if (!code || !Number.isSafeInteger(step) || step < 1 || result.has(step))
      throw new Error(`Invalid or duplicate trial input at step ${step} (${action})`);
    result.set(step, code);
  }
  return result;
}

/** Commands live in the recording. A replay supplies its own bytes after onBeforeStepInputs. */
export class ActionTrial {
  readonly resource = command.resource;
  private inputs: Map<number, number>;
  private readonly samples = new Map<number, ActionSample>();
  private original?: {
    samples: Map<number, ActionSample>;
    inputs: Map<number, number>;
    change: number;
  };
  private session?: ReturnType<ActionTrial2D["open"]>;
  private pending?: ActionGeometry2D & { input?: string };
  constructor(readonly selection: TrialSelection) {
    const { actor, target, scene, seed, fixture } = selection;
    if (
      !fixture.actors.includes(actor) ||
      !fixture.targets.includes(target) ||
      !fixture.scenes.includes(scene) ||
      !Number.isSafeInteger(seed) ||
      seed < 0 ||
      seed > 0xffffffff
    )
      throw new Error("Choose a trial actor, target, scene and 32-bit seed");
    this.inputs = trialInputs(fixture, selection.inputs);
  }
  readonly plugin: Plugin = {
    name: "editor.actionTrial",
    build: (b) => {
      b.use(command.plugin);
      b.presentationFrame(
        "editor.trial.pose",
        (app) => () => this.session?.present?.(this.get(app.stepIndex)),
        FRAME_ORDER.poseInput,
      );
      b.system("preUpdate", "editor.trial.prepare", (app) => () => {
        const code = command.read(app.world);
        const input = this.selection.fixture.actions[code - 1];
        if (code && !input) throw new Error("Unknown recorded action " + code);
        this.pending = {
          ...this.session!.prepare(app.stepIndex + 1, input),
          ...(input && { input }),
        };
      });
    },
  };
  open(app: App) {
    app.onDispose(suspendInputHooks(app));
    this.session = this.selection.fixture.open(app, this.selection);
    app.onBeforeStepInputs(() => command.send(app.world, this.inputs.get(app.stepIndex + 1) ?? 0));
    app.onDispose(
      app.onAfterStep(
        () => {
          const step = app.stepIndex;
          const sample = {
            step,
            ...this.pending,
            ...this.session!.observe(step, this.samples.get(step - 1)),
          };
          this.samples.set(step, structuredClone(sample));
        },
        { committed: true },
      ),
    );
  }
  get(step: number) {
    return this.samples.get(step);
  }
  source(step: number) {
    return this.original?.samples.get(step);
  }
  get scheduledInputs(): readonly ActionInput2D[] {
    const { actions } = this.selection.fixture;
    return Array.from(this.inputs, ([step, code]) => ({ step, action: actions[code - 1]! }));
  }
  branch(inputs: Map<number, number>, at: number) {
    this.original ??= { samples: new Map(this.samples), inputs: this.inputs, change: at + 1 };
    this.inputs = inputs;
    for (const step of this.samples.keys()) if (step > at) this.samples.delete(step);
  }
  restore() {
    if (!this.original) return;
    this.inputs = this.original.inputs;
    this.samples.clear();
    for (const [step, sample] of this.original.samples) this.samples.set(step, sample);
    this.original = undefined;
  }
  get firstChange() {
    return this.original?.change;
  }
}
