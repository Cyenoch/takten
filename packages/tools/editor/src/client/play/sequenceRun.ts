import { Animations, assertSpatialPlayhead, type SpatialSequenceDoc } from "@takten/animation";
import { compileTimelineData } from "@takten/animation/documents";
import type { App } from "@takten/core";
import { ReplayCheckpoints, suspendInputHooks } from "@takten/replay";

/** A changed interpolation endpoint can affect the path well before the edited key. */
export function simulationInputs(doc: SpatialSequenceDoc) {
  const simulated = ({ target }: { target: { kind: string } }) =>
    target.kind !== "camera3d" && target.kind !== "subtitle" && target.kind !== "audio";
  return JSON.stringify([
    doc.spatial.scene,
    doc.spatial.stepRate,
    doc.duration,
    doc.loop,
    doc.markers,
    doc.cues?.filter(simulated),
    doc.tracks?.filter(simulated),
    doc.subclips?.filter(simulated),
  ]);
}

/** One bound scene, with no recorded input. Only complete seeks and forward playback present a frame. */
export class SequenceRun {
  private readonly checkpoints = new ReplayCheckpoints({ sameBeginning: true });
  private readonly releaseInput: () => void;
  private target = 0;
  private presented = 0;
  private steps = 0;
  private readonly inputs: string;

  constructor(
    private readonly app: App,
    private readonly file: string,
    private doc: SpatialSequenceDoc,
  ) {
    if (app.stepIndex !== 0) throw new Error(file + ": expected step zero");
    assertSpatialPlayhead(app, file, doc.spatial.stepRate);
    this.inputs = simulationInputs(doc);
    app.setExecutionPhase("scrub_resim");
    this.releaseInput = suspendInputHooks(app);
    this.checkpoints.record(app);
    app.setStepper(() => {
      for (let i = 0; i < this.steps; i++) this.step();
      return { steps: this.steps, alpha: 1 };
    });
  }

  dispose() {
    this.checkpoints.clear();
    this.releaseInput();
    this.app.setStepper(undefined);
  }

  /** The first checkpoint already includes onEnter. Only presentation edits can keep this run. */
  replacePresentation(next: SpatialSequenceDoc): boolean {
    if (next === this.doc) return true;
    if (simulationInputs(next) !== this.inputs) return false;
    const data = compileTimelineData(next, this.file);
    this.app.setExecutionPhase("scrub_resim");
    this.app.get(Animations).replaceTimeline(this.file, data);
    this.doc = next;
    return true;
  }

  private restore(step: number) {
    const backward = step < this.app.stepIndex;
    const at = this.checkpoints.restoreAtOrBefore(
      this.app,
      step,
      backward ? -1 : this.app.stepIndex,
    );
    if (backward && at === null) throw new Error(this.file + ": missing initial snapshot");
  }

  private step() {
    const start = this.checkpoints.nowMs();
    this.app.step();
    this.checkpoints.record(this.app, this.checkpoints.nowMs() - start);
  }

  seek(step: number) {
    if (!Number.isInteger(step) || step < 0 || step >= this.doc.duration) {
      throw new RangeError(this.file + ": step outside sequence: " + step);
    }
    this.app.setExecutionPhase("scrub_resim");
    this.target = step;
  }

  advance(budgetMs: number) {
    const { app, target } = this;
    const start = this.checkpoints.nowMs();
    if (target < app.stepIndex || target - app.stepIndex > 1) this.restore(target);
    while (app.stepIndex < target) {
      this.step();
      if (app.stepIndex < target && this.checkpoints.nowMs() - start >= budgetMs) return false;
    }
    app.notifyTimelineSeek(target - this.presented);
    this.draw(0);
    return true;
  }

  play(steps: number) {
    this.app.setExecutionPhase("playing");
    this.draw(Math.min(steps, this.doc.duration - 1 - this.app.stepIndex));
  }

  redraw() {
    this.draw(0);
  }

  private draw(steps: number) {
    this.steps = steps;
    this.app.frame(steps * this.app.stepDt);
    assertSpatialPlayhead(this.app, this.file, this.doc.spatial.stepRate);
    this.presented = this.app.stepIndex;
  }
}
