import type { Rect } from "@takten/math";
import type { LayerSeam } from "@takten/procgen/tilemap";
import {
  cellsIn,
  Tilemaps,
  withChanges,
  type CellChange,
  type CellPosition,
  type TilemapLayer,
} from "@takten/tilemap";
import { paintCommand } from "@takten/tilemap/editing";

import { PendingKeys, Store, t, UserError, type EditorService } from "../../client/api";
import { freeName, type LayerTarget } from "../tilemap/model";
import { ShownMaps } from "../tilemap/shown";
import { isIn } from "./cells";
import type { Answer, Block, Job, Why } from "./job";
import {
  basisOf,
  isSame,
  jobOf,
  keyOf,
  mapBox,
  PANEL,
  RULES_SUFFIX,
  rulesFor,
  squareTarget,
  TOOL,
  type Basis,
} from "./model";
import { pick, type Candidate } from "./pick";
import { ask as askWorker } from "./run";
import { editSampleDraft, type SampleDraft } from "./sampleModel";

export type { SampleDraft };

/** Results side by side. */
const RESULTS = 4;
/** So many seeds are tried at once, and so many in all to find results that differ. */
const LANES = 4;
const MOST_SEEDS = 16;
/** After this, what is there is enough. */
const ENOUGH_MS = 3000;
/** So many applied results can still be explained when undo or redo brings them back. */
const MOST_APPLIED = 20;
/** Changed cells in all earlier batches together, so that large maps don't fill the memory: hundreds of small ones. */
const MOST_CELLS = 2_000_000;

export type Mode = "region" | "keep" | "why";

/** What is chosen for one layer of a scene. */
export interface Choice {
  /** Null for all of the map. */
  readonly region: Rect | null;
  /** Cells that stay, also those outside of the region: it may be moved back. */
  readonly keep: readonly CellPosition[];
  /** Null for the first rules of the tile set. */
  readonly path: string | null;
}

const NO_CHOICE: Choice = { region: null, keep: [], path: null };

export interface Result extends Candidate {
  readonly changes: readonly CellChange[];
  /** Where it does not fit what is around the region. */
  readonly seams: readonly LayerSeam[];
}

/** Why there is no result. `block` and `why` come later. */
export interface Failure {
  readonly seed: number;
  readonly cells: readonly CellPosition[];
  readonly block: Block | null;
  readonly why: Why | null;
}

export interface Run {
  /** Counts up, so that batches stay in order. */
  readonly id: number;
  readonly basis: Basis;
  readonly job: Job;
  /** The only one to try; null to look for results that differ. */
  readonly seed: number | null;
  /** The scene it was made in, to go back to. */
  readonly scene: string;
  /** The result that was looked at last. */
  readonly chosen: number | null;
  readonly state: "running" | "made" | "failed" | "same";
  /** All different, those that fit best first. */
  readonly results: readonly Result[];
  /** Of a failed one. */
  readonly failure: Failure | null;
}

/** A result that was applied. It can be explained while its tiles are on the map. */
interface Applied {
  readonly key: string;
  readonly layer: TilemapLayer;
  readonly basis: Basis;
  readonly job: Job;
  readonly seed: number;
}

export interface WfcState {
  readonly mode: Mode;
  /** By `keyOf`. */
  readonly choices: ReadonlyMap<string, Choice>;
  /** Non-null while the region is being chosen as a sample; object identity tracks the active draft. */
  readonly sampleDraft: SampleDraft | null;
  readonly run: Run | null;
  /** Other batches than `run`. Only those of the same map and rules can be shown. */
  readonly earlier: readonly Run[];
  /** Seed of the result on the canvas. */
  readonly chosen: number | null;
  /** The one whose tiles are on the map now. */
  readonly applied: Applied | null;
  /** A cell that a text is about, after a click on it there. */
  readonly pointed: CellPosition | null;
  /** The layer from which the rules were opened. */
  readonly from: { readonly file: string; readonly entity: LayerTarget["entity"] } | null;
  /** The answer to "why this tile". */
  readonly asked: {
    readonly cell: CellPosition;
    readonly why: Why | null;
    readonly basis: Basis;
  } | null;
}

const isAt = (a: CellPosition) => (b: CellPosition) => a.x === b.x && a.y === b.y;

/** The region as it would be with the changes. */
function tilesOf({ basis, job: { region } }: Run, changes: readonly CellChange[]): Uint32Array {
  const cells = withChanges(basis.target.layer, changes);
  return Uint32Array.from(cellsIn(region), ({ x, y }) => cells.get(x, y));
}

/** Makes results in workers and shows one of them on the map, which changes only when it is applied. */
export class Generator {
  readonly store = new Store<WfcState>({
    mode: "region",
    choices: new Map(),
    sampleDraft: null,
    run: null,
    earlier: [],
    chosen: null,
    applied: null,
    pointed: null,
    from: null,
    asked: null,
  });
  /** Destination rule files currently being written, kept outside `SampleForm`'s lifetime. */
  readonly pendingWrites = new PendingKeys();
  private readonly shown: ShownMaps;
  /** Whether the tool is in use, so that the result is on the canvas. */
  private isShowing = false;
  private stops: (() => void)[] = [];
  private stopAsking = () => {};
  private seed = 1;
  private runs = 0;
  /** The latest last. */
  private made: readonly Applied[] = [];
  /** What `applied` was found for. */
  private layer: TilemapLayer | null = null;
  /** The layer that was worked on last, by `keyOf`. */
  private key: string | null = null;

  constructor(private readonly editor: EditorService) {
    this.shown = new ShownMaps(editor);
  }

  private get choice(): Choice {
    const target = squareTarget(this.editor);
    return (target && this.store.state.choices.get(keyOf(this.editor, target))) ?? NO_CHOICE;
  }

  /** The rules to use for the selected layer. */
  get path(): string | null {
    const target = squareTarget(this.editor);
    const all = target ? rulesFor(this.editor, target) : [];
    const { path } = this.choice;
    return path !== null && all.includes(path) ? path : (all[0] ?? null);
  }

  /** The cells to make. */
  get region(): Rect | null {
    const target = squareTarget(this.editor);
    return target && (this.choice.region ?? mapBox(target));
  }

  /** Whether it is only a part of the map. */
  get isPart(): boolean {
    return this.choice.region !== null;
  }

  get keep(): readonly CellPosition[] {
    return this.choice.keep;
  }

  /** Of the results being made or shown; null without any. */
  get runState(): Run["state"] | null {
    return this.store.state.run?.state ?? null;
  }

  /** The result on the canvas. */
  get result(): Result | null {
    const { run, chosen } = this.store.state;
    return run?.results.find(({ seed }) => seed === chosen) ?? null;
  }

  /** What can be explained: the result on the canvas, or the last one that was applied while its tiles are there. */
  private get explained(): Pick<Applied, "basis" | "job" | "seed"> | null {
    const { run, applied } = this.store.state;
    const { result } = this;
    if (run && result) return { basis: run.basis, job: run.job, seed: result.seed };
    const target = squareTarget(this.editor);
    return !run && target && applied?.key === keyOf(this.editor, target) ? applied : null;
  }

  /** The cells that can be asked about. */
  get explainable(): Rect | null {
    return this.explained?.job.region ?? null;
  }

  setMode(mode: Mode): void {
    if (mode === "why" && !this.explained) throw new UserError(t.wfc.nothingMade);
    this.editor.viewport.set({ tool: TOOL });
    this.closeAnswer();
    this.store.set({ mode });
  }

  /** Changes what is to be made. What was made before is of no use then. */
  change(change: Partial<Choice>): void {
    const target = squareTarget(this.editor);
    if (!target) return;
    this.discard();
    this.closeAnswer();
    const { choices, sampleDraft } = this.store.state;
    const key = keyOf(this.editor, target);
    const nextChoices = new Map(choices).set(key, { ...this.choice, ...change });
    this.store.set({ choices: nextChoices });
    if (sampleDraft !== null) {
      const nextRegion = this.region;
      if (!nextRegion) {
        this.store.set({ sampleDraft: null });
      } else {
        const nextDraft = editSampleDraft(sampleDraft, {
          region: nextRegion,
          ...(change.path !== undefined && { targetRules: this.path }),
        });
        if (nextDraft !== sampleDraft) this.store.set({ sampleDraft: nextDraft });
      }
    }
  }

  /** Shows the map as it is, to choose a part of it as a sample. */
  sample(isSampling: boolean): void {
    if (!isSampling) {
      this.store.set({ sampleDraft: null });
      return;
    }
    this.discard();
    this.closeAnswer();
    this.setMode("region");
    const target = squareTarget(this.editor);
    const region = this.region;
    if (!target || !region) {
      this.store.set({ sampleDraft: null });
      return;
    }
    const isTaken = (other: string) =>
      this.editor.connection.state.data.has(this.editor.assetFileOf(other + RULES_SUFFIX));
    const name = freeName(target.path.replace(/\.tilemap\.json$/, ""), isTaken);
    this.store.set({ sampleDraft: { name, region: { ...region }, targetRules: this.path } });
  }

  /** Updates the open sampling draft's name, replacing the draft object so earlier submits no longer own it. */
  editSampleName(name: string): void {
    const current = this.store.state.sampleDraft;
    if (!current) return;
    const next = editSampleDraft(current, { name });
    if (next !== current) this.store.set({ sampleDraft: next });
  }

  /** Claims the active sampling draft for a submit by replacing its object identity; null if not sampling. */
  beginSampleSubmit(): SampleDraft | null {
    const current = this.store.state.sampleDraft;
    if (!current) return null;
    const next: SampleDraft = { ...current, region: { ...current.region } };
    this.store.set({ sampleDraft: next });
    return next;
  }

  /** Selects `path` and closes sampling only if `draft` is still the active sampling draft. */
  finishSampleSubmit(draft: SampleDraft, path: string): void {
    if (this.store.state.sampleDraft !== draft) return;
    this.store.set({ sampleDraft: null });
    this.change({ path });
  }

  /** Cells of the region may change again, and it is made once more. */
  free(cells: readonly CellPosition[]): void {
    this.change({ keep: this.keep.filter((cell) => !cells.some(isAt(cell))) });
    this.start();
  }

  /** Makes other results for what is selected now, or the one of `seed`. */
  start(seed?: number): void {
    this.discard();
    this.closeAnswer();
    this.editor.showPanel(PANEL);
    this.editor.viewport.set({ tool: TOOL });
    const target = squareTarget(this.editor);
    const { path, region } = this;
    const basis = target && path !== null ? basisOf(this.editor, target, path) : null;
    const scene = this.editor.ui.state.file;
    if (!basis || !region || scene === null) return;
    let job: Job;
    try {
      job = jobOf(basis, region, this.keep);
    } catch (error) {
      this.editor.report(error);
      return;
    }
    const run: Run = {
      id: this.runs++,
      basis,
      job,
      seed: seed ?? null,
      scene,
      chosen: null,
      state: "running",
      results: [],
      failure: null,
    };
    this.store.set({ run, chosen: null, sampleDraft: null });
    this.look(job, seed);
  }

  /** Opens the rules, from where `back` leads to this layer again. */
  openRules(path: string): void {
    const { file } = this.editor.ui.state;
    const target = squareTarget(this.editor);
    if (file !== null && target) this.store.set({ from: { file, entity: target.entity } });
    this.editor.open(this.editor.assetFileOf(path));
  }

  /** To the layer from which the rules were opened. */
  back(): void {
    const { from } = this.store.state;
    if (!from) return;
    this.editor.goTo(from.file, [from.entity]);
    this.editor.viewport.set({ tool: TOOL });
    this.editor.showPanel(PANEL);
  }

  /** The batches of the map and rules as they are, the earliest first, also the one that is shown. */
  get batches(): readonly Run[] {
    const { run, earlier } = this.store.state;
    const target = squareTarget(this.editor);
    const { path } = this;
    const basis =
      run?.basis ?? (target && path !== null ? basisOf(this.editor, target, path) : null);
    if (!basis) return [];
    const all = run ? [...earlier, run] : earlier;
    return all.filter((one) => isSame(one.basis, basis)).toSorted((a, b) => a.id - b.id);
  }

  /** Shows a batch from before again, with its region and the cells that stayed. */
  showBatch(batch: Run): void {
    const { run } = this.store.state;
    if (batch === run) return;
    this.keepBatch();
    this.stop();
    this.closeAnswer();
    const { choices, earlier } = this.store.state;
    const { target, path } = batch.basis;
    const { region, keep } = batch.job;
    const box = mapBox(target);
    const isWhole = box !== null && JSON.stringify(box) === JSON.stringify(region);
    const choice: Choice = { region: isWhole ? null : region, keep, path };
    this.store.set({
      run: batch,
      earlier: earlier.filter((one) => one !== batch),
      choices: new Map(choices).set(keyOf(this.editor, target), choice),
    });
    this.choose(batch.chosen ?? batch.results[0]?.seed ?? null);
  }

  /** The batch that is shown, among the earlier ones. */
  private keepBatch(): void {
    const { run, earlier, chosen } = this.store.state;
    if (!run || run.results.length === 0) return;
    const kept: Run = { ...run, state: "made", chosen };
    const all = [...earlier, kept].toSorted((a, b) => a.id - b.id);
    const sizeOf = ({ results }: Run) => results.reduce((n, { changes }) => n + changes.length, 0);
    let size = all.reduce((n, one) => n + sizeOf(one), 0);
    while (size > MOST_CELLS && all.length > 1) size -= sizeOf(all.shift() as Run);
    this.store.set({ earlier: all });
  }

  /** Tries seeds until there are enough results that differ, or only `only`. */
  private look(job: Job, only?: number): void {
    const first = this.seed;
    let isLate = false;
    let isCertain = false;
    const found: Result[] = [];
    let isEnough = false;
    const take = (seed: number, answer: Answer) => {
      const { run } = this.store.state;
      if (!run) return;
      const { failure } = run;
      if (answer.kind === "made") {
        const { changes, seams } = answer;
        // Nothing would change.
        if (changes.length === 0) return;
        found.push({ seed, changes, seams, tiles: tilesOf(run, changes) });
        const { picked, isEnough: isDone } = pick(found, RESULTS, this.result);
        isEnough = isDone;
        this.update({ results: picked });
      } else if (answer.kind === "failed") {
        isCertain ||= answer.isCertain;
        if (failure && failure.seed < seed) return;
        this.update({ failure: { seed, cells: answer.cells, block: null, why: null } });
      }
    };
    const hasSome = () => (this.store.state.run?.results.length ?? 0) > 0;
    const next = () => {
      const seeds =
        only === undefined ? Array.from({ length: LANES }, (_, i) => this.seed + i) : [only];
      if (only === undefined) this.seed += LANES;
      let left = seeds.length;
      this.stops.push(
        ...seeds.map((seed) =>
          askWorker(job, { kind: "fill", seed }, (answer) => {
            // The same would happen with every seed.
            if (answer.kind === "error") return this.fail(answer.message);
            take(seed, answer);
            left--;
            if (isLate && hasSome()) this.settle();
            else if (left === 0) {
              const isLast = only !== undefined || this.seed - first >= MOST_SEEDS;
              if (isEnough || isCertain || isLate || isLast) this.settle();
              else next();
            }
          }),
        ),
      );
    };
    const timer = setTimeout(() => {
      isLate = true;
      if (hasSome()) this.settle();
    }, ENOUGH_MS);
    this.stops.push(() => clearTimeout(timer));
    next();
  }

  /** Ends the search with what was found. */
  private settle(): void {
    this.stop();
    const { run, chosen } = this.store.state;
    if (!run) return;
    const [first] = run.results;
    if (first) {
      this.update({ state: "made" });
      if (chosen === null) this.choose(first.seed);
      return;
    }
    const { failure, job } = run;
    if (!failure) return this.update({ state: "same" });
    this.update({ state: "failed" });
    this.stops = [
      askWorker(job, { kind: "block", seed: failure.seed }, (answer) => {
        if (answer.kind === "error") return this.fail(answer.message);
        if (answer.kind !== "block") return;
        const { block, why } = answer;
        this.update({ failure: { ...failure, block, why } });
      }),
    ];
  }

  private fail(message: string): void {
    this.discard();
    this.editor.report(new Error(message));
  }

  /** Ends what is still running and keeps what is there. */
  cancel(): void {
    if (this.store.state.run?.results.length) this.settle();
    else this.discard();
  }

  choose(seed: number | null): void {
    this.closeAnswer();
    this.store.set({ chosen: seed });
    this.update({ chosen: seed });
    this.showChosen();
  }

  /** The result on the canvas while the tool is in use, so that other tools work on the map as it is. */
  showing(isShowing: boolean): void {
    this.isShowing = isShowing;
    this.showChosen();
  }

  private showChosen(): void {
    const { run } = this.store.state;
    const { result } = this;
    const view = this.editor.view.state.current;
    this.shown.reset();
    if (this.isShowing && run && view && result) {
      const { target } = run.basis;
      this.shown.show(view.app, target, target.layer, result.changes);
    }
  }

  async apply(): Promise<void> {
    const { run } = this.store.state;
    const { result } = this;
    if (!run || !result) return;
    const { basis, job } = run;
    const { target } = basis;
    const command = paintCommand(target.file, target.layer.name, result.changes);
    if (!command || !this.editor.hasCommand(command.name)) return;
    this.stop();
    const applied: Applied = {
      key: keyOf(this.editor, target),
      layer: withChanges(target.layer, result.changes),
      basis,
      job,
      seed: result.seed,
    };
    // Known before the map changes, which may be before the command is done.
    this.made = [...this.made, applied].slice(-MOST_APPLIED);
    // The preview stays until the map has changed, which ends it.
    const isDone = await this.editor.run(command.name, command.input);
    if (isDone && this.store.state.run === run) this.discard();
  }

  /** Back to the map as it is. What was made can still be shown again while the map and rules stay the same. */
  discard(): void {
    this.stop();
    if (!this.store.state.run) return;
    this.keepBatch();
    this.closeAnswer();
    this.store.set({ run: null, chosen: null });
    this.shown.reset();
    this.leaveWhy();
  }

  /** Says why the result has its tile there. */
  ask(cell: CellPosition): void {
    const { explained } = this;
    if (!explained || !isIn(explained.job.region, cell)) return this.closeAnswer();
    const { basis, job, seed } = explained;
    this.stopAsking();
    this.store.set({ asked: { cell, why: null, basis } });
    this.stopAsking = askWorker(job, { kind: "why", seed, cell }, (answer) => {
      if (answer.kind === "why") this.store.set({ asked: { cell, why: answer.why, basis } });
      if (answer.kind === "error") {
        this.store.set({ asked: null });
        this.editor.report(new Error(answer.message));
      }
    });
  }

  closeAnswer(): void {
    this.stopAsking();
    this.store.set({ asked: null, pointed: null });
  }

  /** Shows on the canvas which cell is meant, and all of the layer if the cell is out of view or under a panel. */
  point(cell: CellPosition): void {
    this.store.set({ pointed: cell });
    const view = this.editor.view.state.current;
    const target = squareTarget(this.editor);
    const entity = target && view?.entity(target.entity);
    const layer =
      entity !== undefined && entity !== null && view?.app.get(Tilemaps).tryLayer(entity);
    if (!view || !layer) return;
    const { x, y } = view.toPage(layer.cellToWorld(cell.x, cell.y));
    if (!(document.elementFromPoint(x, y) instanceof HTMLCanvasElement)) view.frameSelection();
  }

  /** Drops what no longer fits the map, the tile set, the rules or the selected layer. */
  check(): void {
    const { run } = this.store.state;
    const target = squareTarget(this.editor);
    // While the rules or another file are open, or nothing is selected, it waits for the layer to come back.
    const isAway =
      this.editor.ui.state.file !== run?.scene || this.editor.ui.state.selection.length === 0;
    // Now, as the entities of the scene are gone when the tool ends.
    if (isAway) this.shown.reset();
    const rules =
      run && this.editor.connection.state.data.get(this.editor.assetFileOf(run.basis.path));
    const isOld =
      run &&
      (isAway
        ? rules !== run.basis.rules
        : !isSame(run.basis, target && basisOf(this.editor, target, run.basis.path)));
    if (isOld) this.discard();
    const { earlier } = this.store.state;
    // Batches of rules that are no more, or of a layer that has changed, cannot be shown again.
    const current = earlier.filter(({ basis }) => {
      const now = this.editor.connection.state.data.get(this.editor.assetFileOf(basis.path));
      return now === basis.rules;
    });
    if (current.length !== earlier.length) this.store.set({ earlier: current });
    if (target && target.layer !== this.layer) {
      const { layer } = target;
      this.layer = layer;
      const key = keyOf(this.editor, target);
      const isThere = (one: Applied) =>
        one.key === key &&
        [...cellsIn(one.job.region)].every(({ x, y }) => layer.get(x, y) === one.layer.get(x, y));
      this.store.set({ applied: this.made.findLast(isThere) ?? null });
    }
    const { asked } = this.store.state;
    if (asked && this.explained?.basis !== asked.basis) this.closeAnswer();
    const key = target && keyOf(this.editor, target);
    // Work on another layer starts with its region.
    if (key !== null && key !== this.key) {
      this.key = key;
      this.store.set({ mode: "region", sampleDraft: null });
    }
    if (!target) {
      this.store.set({ sampleDraft: null });
    } else {
      const { sampleDraft } = this.store.state;
      if (
        sampleDraft !== null &&
        sampleDraft.targetRules !== null &&
        !rulesFor(this.editor, target).includes(sampleDraft.targetRules)
      ) {
        const next = editSampleDraft(sampleDraft, { targetRules: this.path });
        if (next !== sampleDraft) this.store.set({ sampleDraft: next });
      }
    }
    this.leaveWhy();
  }

  /** There is nothing left to explain. */
  private leaveWhy(): void {
    if (this.store.state.mode === "why" && !this.explained) this.store.set({ mode: "region" });
  }

  private stop(): void {
    for (const stop of this.stops) stop();
    this.stops = [];
    this.stopAsking();
  }

  private update(change: Partial<Run>): void {
    const { run } = this.store.state;
    if (run) this.store.set({ run: { ...run, ...change } });
  }
}
