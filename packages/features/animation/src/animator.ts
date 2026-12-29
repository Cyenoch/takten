import type { App } from "@takten/core";
import { ParallelMachines, type Binding } from "./parallel";
import { Without, NULL_ENTITY, type Cursor, type EntityId, type World } from "@takten/ecs";
import { emitSound } from "@takten/audio";
import { logger } from "@takten/log";
import { detAtan2, mat2d, v2 } from "@takten/math";
import { emitEffect } from "@takten/particles/emit";
import { worldMatrixNow, worldPositionNow } from "@takten/transform";
import type { TweenPlayer } from "@takten/tween";

import { latestClips, type Channel, type Clip, type Cue } from "./clip";
import {
  AnimationCapture,
  AnimationFinished,
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateChanged,
  AnimationStateMachine,
  AnimationLayerState3D,
  MAX_LAYERS,
  MAX_CAPTURED,
  MAX_QUEUE,
  PENDING_SHOW,
  PENDING_START,
  type LayerStack,
} from "./components";
import {
  advanceFades,
  beginFade,
  captureShare,
  layerWeights,
  releaseCovered,
  pushLayer,
  type LayerStart,
} from "./layers";
import type { AnimationsApi } from "./library";
import {
  Leaves,
  MIXED_LENGTH,
  advanceFading,
  chooseTransition,
  firstHop,
  lengthOfMotion,
  loopModeOfState,
  startValue,
  type Machine,
  type Motion,
  type State,
  type Transition,
} from "./machine";
import {
  ModelHold,
  ModelPlayback,
  releaseCapture,
  type ModelControls,
  type ModelContacts,
} from "./modelPlayback";
import { RootMotion3D } from "./modelRoot";
import { Mixer } from "./mixer";
import { oneShotCount, removeOneShot, type OneShots, type OneShotsView } from "./oneShots";
import { PartFinder } from "./parts";
import { PhysicalBone2D, PhysicalBoneMotion2D } from "./physicalBone";
import { AXES, RootMotion2D, measureMotion, type Motion2D } from "./rootMotion";
import { dressSkinSet, SkinSet } from "./skinSet";
import { clipOver } from "./soundEnd";
import {
  MAX_TICKS,
  TICKS_PER_STEP,
  advanceTime,
  clipTimeAt,
  eachCue,
  periodOf,
  reachesEnd,
  toFadeSteps,
  toTicks,
  type LoopMode,
} from "./time";

export type PlayerCursor = Cursor<(typeof AnimationPlayer)["schema"]>;
export type MachineCursor = Cursor<(typeof AnimationStateMachine)["schema"]>;

export interface StartOptions {
  readonly fade?: number;
  readonly ease?: number;
  readonly speed?: number;
  readonly from?: number;
  readonly capture?: boolean;
}

export interface AnimationMarker {
  readonly actor: EntityId;
  readonly layer: string;
  readonly generation: number;
  readonly crossing: number;
  readonly entity: EntityId;
  readonly name: string;
}

interface PendingSeek {
  readonly actor: EntityId;
  readonly binding?: Binding | undefined;
  readonly generation: number;
  readonly clip: Clip;
  readonly source: Clip | State;
  readonly from: number;
  readonly to: number;
  readonly emitMarkers: boolean;
}

type TimedMarker = Pick<AnimationMarker, "entity" | "name"> & { readonly at: number };
type Playback = "active" | "poseOnly" | "idle";

const NO_CUES: readonly Cue[] = [];
const log = logger("animation");

/** Speeds also come from component fields and parameters, which hold anything. */
function deltaTicks(e: EntityId, speed: number, elapsed = TICKS_PER_STEP): number {
  const ticks = Math.round(speed * elapsed);
  if (!(Math.abs(ticks) <= MAX_TICKS)) {
    throw new Error(`[animation] entity ${e} plays at an impossible speed of ${speed}`);
  }
  return ticks;
}

/** Advances clip playback and writes poses in one World. */
export class Animator {
  private readonly mixer = new Mixer((channel) => this.outputOf(channel));
  private clockTicks = TICKS_PER_STEP;
  private clockSteps = 1;
  private frameFraction = 0;
  private frameEnd = TICKS_PER_STEP;
  private readonly leaves: Leaves;
  private readonly parts: PartFinder;
  private readonly weights: number[] = [];
  private readonly previousWeights: number[] = [];
  private readonly loopModes = new Map<State, LoopMode>();
  /** `AnimationsApi.revision` that `loopModes` was made of. */
  private revision = 0;
  private readonly hops = new WeakMap<State, Map<number, Transition | undefined>>();
  readonly models: ModelPlayback;
  readonly parallel: ParallelMachines;
  private readonly travelBySlot = new Map<
    EntityId,
    { from: number; delta: number; period: number }
  >();
  private activeLayer: Binding | undefined;
  private readonly roots3D;
  private readonly extracting = new Set<EntityId>();
  private readonly covered = new Set<EntityId>();
  private readonly roots;
  private readonly rootPart;
  private readonly moved: Motion2D = { x: 0, y: 0, rotation: 0 };
  private readonly captures;
  private readonly physical;
  private readonly physicalPose;
  private readonly physicalBones;
  private readonly place = mat2d.identity();
  private readonly stored = new Map<number, number>();
  /** The part of the entity being posed whose motion is not written. */
  private skippedPart: number | undefined;
  private readonly players;
  private readonly machines;
  private readonly oneShots;
  /** Tween output of each channel's field, -1 if it cannot be tweened. */
  private readonly tweenOutputs = new Map<Channel, number>();
  /** Entity and field of every conflict with a tween reported so far. */
  private readonly reported = new Set<string>();
  private tweens: TweenPlayer | undefined;

  // Collected while advancing and empty between steps.
  /** Playback at extraction time and the machine cursor used for late transitions. */
  private readonly advanced = new Map<
    EntityId,
    { playback: Playback; wasAtEnd: boolean; wasTime: number }
  >();
  private readonly posed = new Set<EntityId>();
  private readonly idleOneShots: EntityId[] = [];
  private readonly poseDeltas: {
    clip: Clip;
    time: number;
    weight: number;
    slot?: number;
    previousWeight?: number;
  }[] = [];
  private evalSteps = 0;
  private evalAtEnd = false;
  private evalHop: Transition | undefined;
  private evalParams: MachineCursor["parameters"] | undefined;
  private readonly evalApplies = (t: Transition): boolean =>
    (!t.atEnd || this.evalAtEnd) &&
    this.evalSteps >= t.afterSteps &&
    // On the way somewhere only what is more important than the next hop can interfere.
    (t === this.evalHop ||
      ((!this.evalHop || t.priority > this.evalHop.priority) &&
        (t.when === undefined || t.when(this.evalParams!))));
  private readonly cues: {
    readonly entity: EntityId;
    readonly actor: EntityId;
    readonly binding: Binding | undefined;
    readonly order: number;
    readonly cue: Cue;
    readonly until: (() => boolean) | undefined;
    readonly at: number;
  }[] = [];
  private pendingSeeks: Map<EntityId, PendingSeek> | undefined;
  private readonly entityMarkers = new Map<EntityId, Set<(marker: AnimationMarker) => void>>();
  private unwatchDestroy: (() => void) | undefined;
  private readonly starts: {
    readonly entity: EntityId;
    readonly clip: number;
    readonly at: number;
  }[] = [];
  private readonly clipOf = (handle: number) => this.library.clipOf(handle);
  private readonly passCue = (cue: Cue, position: number, ascending: boolean) => {
    const { from, delta } = this.passing;
    const at = this.frameEnd - this.clockTicks * (1 - (position - from) / delta);
    this.collectCue(cue, at, ascending);
  };
  /** What passes the cues that are being collected: see `clipOver`. */
  private readonly passing = {
    entity: NULL_ENTITY,
    source: 0,
    isOneShot: false,
    from: 0,
    delta: 0,
  };

  constructor(
    app: App,
    private readonly world: World,
    private readonly library: AnimationsApi,
    private readonly stepDt: number,
    /** Looked up when stepping: the tween plugin may provide it after this is built. */
    private readonly tweensOf: () => TweenPlayer | undefined,
    controls: ModelControls | undefined,
    contacts?: ModelContacts,
    private readonly presentation = false,
    private readonly onMarker?: (marker: AnimationMarker) => void,
  ) {
    this.leaves = new Leaves(this.clipOf, stepDt);
    this.models = new ModelPlayback(
      app,
      world,
      library,
      (e) => this.pose(e, "rebuild"),
      controls,
      contacts,
    );
    this.parallel = new ParallelMachines(app, world, library, this);
    this.roots3D = world.query(RootMotion3D);
    this.roots = world.query(RootMotion2D);
    this.rootPart = world.field(RootMotion2D, "part");
    this.captures = world.query(AnimationCapture);
    this.physical = world.field(PhysicalBone2D, "active");
    this.physicalPose = world.field(PhysicalBoneMotion2D, "pose");
    this.physicalBones = world.query(PhysicalBone2D);
    const player = world.field(AnimationPlayer, "clip");
    const machine = world.field(AnimationStateMachine, "machine");
    this.parts = new PartFinder(world, (e) => player.has(e) || machine.has(e));
    this.players = world.query(AnimationPlayer);
    this.machines = world.query(AnimationStateMachine, Without(AnimationLayerState3D));
    this.oneShots = world.query(AnimationOneShot);
  }

  /** Advances a presentation clock, retaining fractions below the clip tick and fade step units. */
  frame(seconds: number): void {
    this.prepareModels();
    const before = this.frameFraction;
    const elapsed = before + (seconds / this.stepDt) * TICKS_PER_STEP;
    this.clockSteps = Math.floor(elapsed / TICKS_PER_STEP);
    this.clockTicks = Math.floor(elapsed) - Math.floor(before);
    this.frameEnd = this.clockTicks;
    this.frameFraction = elapsed - this.clockSteps * TICKS_PER_STEP;
    const seeks = this.pendingSeeks;
    this.pendingSeeks = undefined;
    this.step(seeks);
  }

  outputOf(channel: Channel): Channel["output"] {
    return this.presentation ? channel.presentationOutput : channel.output;
  }

  /** A synchronized blend advances one clock, even when its root leaf currently has zero weight. */
  private extracts(motion: Motion): boolean {
    if (motion.kind === "clip")
      return motion.at < 0 && !!(motion.take ?? this.clipOf(motion.clip)).model?.rootMotion;
    if (motion.kind === "add") return this.extracts(motion.base) || this.extracts(motion.delta);
    for (const point of motion.motions) if (this.extracts(point)) return true;
    return false;
  }

  /**
   * Resolve ownership and extraction before any playhead advances.
   */
  private prepareModels() {
    this.parallel.bind();
    if (!this.library.hasModelClips) return;
    const { world, models, library, players, machines, oneShots } = this;
    models.beginStep();
    const requireRoot = (e: EntityId, advancing: boolean) => {
      if (this.presentation) return;
      if (!world.has(e, RootMotion3D)) world.add(e, RootMotion3D);
      if (advancing) this.extracting.add(e);
    };
    const [p] = players.cursors;
    for (let i = 0, n = players.count(); i < n; i++) {
      const e = players.seek(i);
      if (!p.clip) continue;
      const clip = p.playing ? library.clipOf(p.clip) : library.peekClip(p.clip);
      if (clip && models.checkClip(e, clip)) requireRoot(e, true);
      for (let layer = 0; layer < p.depth; layer++) {
        const handle = p.source.get(layer);
        if (handle !== p.clip && models.checkClip(e, library.clipOf(handle))) requireRoot(e, true);
      }
    }
    const [m] = machines.cursors;
    for (let i = 0, n = machines.count(); i < n; i++) {
      const e = machines.seek(i);
      if (!m.machine || (!m.playing && !m.depth)) continue;
      const machine = library.machineOf(m.machine);
      if (!models.checkMachine(e, machine)) continue;
      const running = m.running === m.machine && m.depth > 0;
      if (!running) {
        // The first frame establishes blend weights, even for a newly selected machine.
        requireRoot(e, false);
        continue;
      }
      for (let layer = 0; layer < m.depth; layer++) {
        const state = machine.states[m.source.get(layer)]!;
        if (this.extracts(state.motion)) {
          requireRoot(e, true);
          break;
        }
      }
    }
    const [o] = oneShots.cursors;
    for (let i = 0, n = oneShots.count(); i < n; i++) {
      const e = oneShots.seek(i);
      for (let j = 0; j < oneShotCount(o); j++)
        if (models.checkClip(e, library.clipOf(o.clip.get(j))))
          requireRoot(e, !o.ended.get(j) && o.left.get(j) !== 0);
    }
  }

  /** An active clip can own a stationary stride. Undefined means extraction did not run. */
  rootPlayback(e: EntityId) {
    return this.advanced.get(e)?.playback;
  }

  /** Controllers consume these deltas later in update, before physics. */
  advance(): void {
    const { advanced, roots } = this;
    this.forget();
    this.prepareModels();
    const [motion] = this.roots3D.cursors;
    for (let i = 0, n = this.roots3D.count(); i < n; i++) {
      this.roots3D.seek(i);
      motion.x = motion.y = motion.z = motion.yaw = 0;
    }
    const [r] = roots.cursors;
    for (let i = 0, n = roots.count(); i < n; i++) {
      const e = roots.seek(i);
      r.x = r.y = r.rotation = 0;
      this.advanceRoot(e);
    }
    for (let i = 0, n = this.roots3D.count(); i < n; i++) {
      const e = this.roots3D.seek(i);
      if (this.extracting.has(e) && !advanced.has(e)) this.advanceRoot(e);
    }
  }

  private advanceRoot(e: EntityId) {
    const { world, posed, advanced } = this;
    let wasAtEnd = false;
    let wasTime = 0;
    let playback: Playback = "idle";
    if (world.has(e, AnimationPlayer)) {
      playback = world.mutate(e, AnimationPlayer, (p) => this.advancePlayer(e, p));
    } else if (world.has(e, AnimationStateMachine)) {
      playback = world.mutate(e, AnimationStateMachine, (m) => {
        wasAtEnd = m.ended;
        if (m.depth > 0) wasTime = m.time.get(m.depth - 1);
        return this.advanceMachine(e, m);
      });
    }
    if (world.has(e, AnimationOneShot)) {
      world.mutate(e, AnimationOneShot, (o) => this.advanceOneShots(e, o, "movement"));
    }
    if (playback !== "idle") posed.add(e);
    advanced.set(e, { playback, wasAtEnd, wasTime });
  }

  private showBase(entity: EntityId, shown: boolean, refreshIdle = false) {
    if (!shown) {
      this.posed.delete(entity);
      // The Arena may have received a new clock while playback was paused.
      if (refreshIdle) this.models.invalidateLayers(entity);
      return;
    }
    if (this.library.hasModelClips && this.world.has(entity, ModelHold))
      this.world.remove(entity, ModelHold);
    this.posed.add(entity);
  }

  /** Moves everything else on, starts what the game has started since `advance`, and writes the poses. */
  step(seeks?: Map<EntityId, PendingSeek>): void {
    const { world, players, machines, oneShots, posed, starts, advanced } = this;
    this.tweens = this.tweensOf();
    if (!this.presentation) this.parallel.bind();
    const refreshIdle = this.models.inputsChanged;
    const [p] = players.cursors;
    for (let i = 0, n = players.count(); i < n; i++) {
      const e = players.seek(i);
      if (world.has(e, AnimationStateMachine)) {
        throw new Error(
          `[animation] entity ${e} has an AnimationPlayer and an AnimationStateMachine; use one`,
        );
      }
      const shown = advanced.has(e) ? this.updatePlayer(e, p) : this.advancePlayer(e, p) !== "idle";
      this.showBase(e, shown, refreshIdle);
    }
    const [m] = machines.cursors;
    for (let i = 0, n = machines.count(); i < n; i++) {
      const e = machines.seek(i);
      const sample = advanced.get(e);
      const shown =
        sample === undefined
          ? this.advanceMachine(e, m) !== "idle"
          : this.updateMachine(e, m, sample.wasAtEnd, sample.wasTime);
      this.showBase(e, shown, refreshIdle);
      const layers = this.parallel.of(e);
      if (!layers) continue;
      if (!m.playing) {
        if (shown)
          for (const { slot } of layers)
            world.mutate(slot, AnimationStateMachine, (layer) => this.showPaused(layer));
        continue;
      }
      for (const b of layers) {
        const source = b.plan.sync === 0 ? e : layers[b.plan.sync - 1]?.slot;
        this.activeLayer = b;
        try {
          world.mutate(b.slot, AnimationStateMachine, (layer) =>
            this.advanceMachine(
              e,
              layer,
              source === undefined ? undefined : this.travelBySlot.get(source),
            ),
          );
        } finally {
          this.activeLayer = undefined;
        }
      }
    }
    // Removed at once and not by a command: what the game starts later in this step would go with it.
    const idle = this.idleOneShots;
    idle.length = 0;
    const [o] = oneShots.cursors;
    for (let i = 0, n = oneShots.count(); i < n; i++) {
      const e = oneShots.seek(i);
      this.advanceOneShots(e, o, advanced.has(e) ? "remaining" : "all");
      // Not in `advance`: the game may have started another one since.
      if (oneShotCount(o) === 0) idle.push(e);
      posed.add(e);
    }
    for (let i = 0, n = idle.length; i < n; i++) world.remove(idle[i]!, AnimationOneShot);
    // After everyone has advanced, so it does not matter whether a part or its owner came first. Grows as it runs.
    for (let i = 0; i < starts.length; i++) {
      if (this.presentation) {
        let first = i;
        for (let j = i + 1; j < starts.length; j++) {
          if (starts[j]!.at < starts[first]!.at) first = j;
        }
        if (first !== i) starts.splice(i, 0, starts.splice(first, 1)[0]!);
      }
      const start = starts[i]!;
      const next = this.presentation
        ? starts
            .slice(i + 1)
            .reduce(
              (end, other) => (other.entity === start.entity ? Math.min(end, other.at) : end),
              this.frameEnd,
            )
        : this.frameEnd;
      this.startPart(start, next);
    }
    for (const e of posed) if (world.isAlive(e)) this.pose(e, "step");
    if (this.library.hasModelClips) this.models.solveControls();
    for (const e of this.covered) {
      if (world.has(e, AnimationPlayer)) world.mutate(e, AnimationPlayer, releaseCovered);
      else if (world.has(e, AnimationStateMachine))
        world.mutate(e, AnimationStateMachine, releaseCovered);
    }
    idle.length = 0;
    for (let i = 0, n = this.captures.count(); i < n; i++) {
      const e = this.captures.seek(i);
      if (!this.usesCapture(e)) idle.push(e);
    }
    for (const e of idle) releaseCapture(world, e);
    // Last, so sounds and effects come from where the parts are now.
    if (seeks) this.deliverSeeks(seeks);
    if (this.presentation || world.componentCount(AnimationLayerState3D))
      this.cues.sort((a, b) => a.at - b.at || a.order - b.order);
    for (const { entity, cue, until, actor, binding } of this.cues) {
      if (!world.isAlive(entity) || !world.isAlive(actor)) continue;
      if (cue.kind === "marker") this.notify(actor, entity, cue.name, binding);
      else this.sendCue(entity, cue, until);
    }
    this.forget();
  }

  private forget(): void {
    this.travelBySlot.clear();
    this.extracting.clear();
    this.covered.clear();
    this.advanced.clear();
    this.posed.clear();
    this.cues.length = 0;
    this.starts.length = 0;
  }

  /** While paused only a time that was set from outside is shown, and nothing moves on. */
  private showPaused(l: LayerStack): boolean {
    if (l.pending !== PENDING_SHOW) return false;
    l.pending = 0;
    return true;
  }

  // ---- Player ----

  startClip(e: EntityId, p: PlayerCursor, handle: number, options: StartOptions = {}): void {
    const clip = this.library.clipOf(handle);
    const rate = options.speed ?? 1;
    const backwards = rate * p.speed < 0;
    const time =
      options.from === undefined
        ? backwards
          ? clip.length
          : 0
        : Math.min(clip.length, toTicks(options.from, this.stepDt, "start time"));
    const previous = p.depth > 0 ? this.library.clipOf(p.source.get(p.depth - 1)).name : "";
    const pair = options.fade === undefined ? clip.fadeFrom.get(previous) : undefined;
    const fadeSteps = pair ?? toFadeSteps(options.fade ?? p.fade, this.stepDt);
    const { ease = 0, capture } = options;
    if (capture && fadeSteps) this.beginCapture(e);
    pushLayer(p, { source: handle, time, rate, fadeSteps, ease, capture });
    p.clip = handle;
    this.models.invalidateLayers(e, p.depth - 1);
  }

  /** Whether the current clip has come to its end and stays there. */
  isAtEnd(p: PlayerCursor): boolean {
    return p.depth > 0 && p.ended && this.library.clipOf(p.source.get(p.depth - 1)).loop === "none";
  }

  private advancePlayer(e: EntityId, p: PlayerCursor): Playback {
    if (!p.playing) return this.showPaused(p) ? "poseOnly" : "idle";
    if (p.clip !== (p.depth > 0 ? p.source.get(p.depth - 1) : 0)) {
      if (p.clip === 0) {
        p.depth = 0;
        p.captureLength = p.captureElapsed = 0;
        this.models.clear(e);
      } else this.startClip(e, p, p.clip);
    } else if (p.ended && p.pending === 0 && p.queue.get(0) !== 0) {
      const next = p.queue.get(0);
      for (let i = 1; i < MAX_QUEUE; i++) p.queue.set(i - 1, p.queue.get(i));
      p.queue.set(MAX_QUEUE - 1, 0);
      this.startClip(e, p, next);
    }
    if (p.depth === 0) return "idle";
    // Finished and nothing left to fade: the fields are free for others to write.
    if (p.depth === 1 && p.captureLength === 0 && p.pending === 0 && this.isAtEnd(p)) {
      const rate = p.speed * p.rate.get(0);
      if (p.time.get(0) === 0 ? rate <= 0 : rate >= 0) return "idle";
    }

    const displayFade = !this.presentation && p.depth > 1 && !!this.library.clipOf(p.clip).model;
    if (advanceFades(p, this.clockSteps, displayFade) && displayFade) this.covered.add(e);
    const top = p.depth - 1;
    const weights = layerWeights(p, this.weights);
    for (let i = 0; i <= top; i++) {
      const handle = p.source.get(i);
      const clip = this.library.clipOf(handle);
      const { length, loop } = clip;
      const delta = deltaTicks(e, p.speed * p.rate.get(i), this.clockTicks);
      const time = p.time.get(i);
      const advances = i < top || p.pending === 0;
      if (i < top) p.time.set(i, advanceTime(time, delta, length, loop));
      else if (this.advanceTop(e, p, clip.cues, 1, length, loop, delta)) this.finish(e, handle, "");
      if (advances)
        this.move(e, clip, length, loop, time, delta, weights[i]! * captureShare(p), false, i);
    }
    return "active";
  }

  /** Shows what has been set since `advance` moved the player on. Returns whether there is a pose to write. */
  private updatePlayer(e: EntityId, p: PlayerCursor): boolean {
    if (p.playing && p.clip !== (p.depth > 0 ? p.source.get(p.depth - 1) : 0)) {
      if (p.clip === 0) {
        p.depth = 0;
        p.captureLength = p.captureElapsed = 0;
        this.models.clear(e);
      } else this.startClip(e, p, p.clip);
    }
    if (p.depth === 0) return false;
    if (p.pending === 0) return this.posed.has(e);
    if (!p.playing) return this.showPaused(p);
    const { cues, length, loop } = this.library.clipOf(p.source.get(p.depth - 1));
    this.showNewest(e, p, cues, 1, length, loop, p.speed * p.rate.get(p.depth - 1));
    return true;
  }

  // ---- State machine ----

  /** Makes sure the component runs its `machine`: start state and default parameters. */
  prepareMachine(entity: EntityId, m: MachineCursor): Machine {
    const machine = this.library.machineOf(m.machine);
    if (m.running === m.machine) return machine;
    m.running = m.machine;
    m.depth = 0;
    m.parameters.fill(0);
    m.fading.fill(0);
    machine.parameterNames.forEach((name, i) => m.parameters.set(i, startValue(machine, name)));
    this.enterState(m, machine, machine.start, { time: 0, fadeSteps: 0, ease: 0 });
    this.models.invalidateLayers(entity, 0);
    return machine;
  }

  /** Forgets where `travel` was going. */
  enterState(
    m: MachineCursor,
    machine: Machine,
    state: number,
    start: Omit<LayerStart, "source" | "rate">,
    synced = false,
  ): void {
    const selected = machine.states[state]!;
    const speed =
      selected.speedParameter < 0 ? selected.speed : m.parameters.get(selected.speedParameter);
    const time = !synced && speed * m.speed < 0 ? this.lengthOf(selected) : start.time;
    pushLayer(m, { ...start, time, source: state, rate: 1 });
    m.stateSteps = 0;
    m.taken = 0;
    m.destination = 0;
    this.fadePoints(m, machine, m.depth - 1);
  }

  /** Goes to a state by the transitions that lead there. False if none do. */
  travel(m: MachineCursor, machine: Machine, state: number): boolean {
    const from = m.source.get(m.depth - 1);
    if (from !== state && !this.hopTo(machine, from, state)) return false;
    m.destination = from === state ? 0 : state + 1;
    return true;
  }

  private hopTo(machine: Machine, from: number, to: number): Transition | undefined {
    const state = machine.states[from] as State;
    let hops = this.hops.get(state);
    if (!hops) this.hops.set(state, (hops = new Map()));
    if (!hops.has(to)) hops.set(to, firstHop(machine, from, to));
    return hops.get(to);
  }

  /** Moves the fading blend spaces of a layer on. A state that has just been entered starts at its point. */
  private fadePoints(m: MachineCursor, machine: Machine, layer: number): void {
    const source = m.source.get(layer);
    for (let i = 0; i < layer; i++) if (m.source.get(i) === source) return;
    const atOnce = layer === m.depth - 1 && m.pending === PENDING_START;
    for (const blend of (machine.states[source] as State).fading) {
      advanceFading(blend, m.parameters, m.fading, atOnce, this.clockSteps);
    }
  }

  private advanceMachine(
    e: EntityId,
    m: MachineCursor,
    sync?: { from: number; delta: number; period: number },
  ): Playback {
    const binding = this.activeLayer;
    if (m.machine === 0) {
      this.models.clear(e);
      return "idle";
    }
    if (!m.playing) return this.showPaused(m) ? "poseOnly" : "idle";
    const machine = this.prepareMachine(e, m);
    if (!this.presentation || (m.pending !== PENDING_SHOW && this.clockTicks > 0)) {
      this.evaluate(
        e,
        m,
        machine,
        m.stateSteps + (this.presentation && m.pending === 0 ? this.clockSteps : 0),
        m.ended,
      );
    }
    if (m.pending !== PENDING_START && (!this.presentation || m.pending === 0))
      m.stateSteps += this.clockSteps;

    const displayFade =
      !this.presentation &&
      this.library.hasModelClips &&
      m.depth > 1 &&
      !!this.models.modelOf(machine);
    if (advanceFades(m, this.clockSteps, displayFade) && displayFade)
      this.covered.add(binding?.slot ?? e);
    const top = m.depth - 1;
    const weights = layerWeights(m, this.weights);
    for (let i = 0; i <= top; i++) {
      const state = machine.states[m.source.get(i)] as State;
      const loop = this.loopOf(state, machine);
      this.fadePoints(m, machine, i);
      const leaves = this.leaves.collect(state.motion, m.parameters, m.fading);
      const mixed = state.motion.kind !== "clip";
      const speed = state.speedParameter < 0 ? state.speed : m.parameters.get(state.speedParameter);
      const ticks = deltaTicks(e, m.speed * speed, this.clockTicks);
      const length = this.lengthOf(state);
      let delta = mixed ? Math.round((ticks * MIXED_LENGTH) / leaves.length()) : ticks;
      const period = periodOf(length, loop);
      if (sync) {
        const start = Math.round((sync.from * period) / sync.period);
        delta = Math.round(((sync.from + sync.delta) * period) / sync.period) - start;
        m.time.set(i, start);
        if (i === top && m.pending !== 0) m.time.set(i, advanceTime(start, delta, length, loop));
      }
      const time = m.time.get(i);
      const advances = i < top || m.pending === 0;
      if (i < top) {
        m.time.set(i, advanceTime(time, delta, length, loop));
      } else {
        if (binding || machine.layers?.length) {
          const travel = advances
            ? loop === "none"
              ? advanceTime(time, delta, length, loop) - time
              : delta
            : 0;
          this.travelBySlot.set(binding?.slot ?? e, { from: time, delta: travel, period });
        }
        const main = leaves.main();
        const clip = leaves.clips[main] as Clip;
        const muted =
          binding && (binding.plan.source.events === "none" || !this.parallel.weight(binding));
        const cues = !muted && (leaves.fixed[main] as number) < 0 ? clip.cues : NO_CUES;
        if (this.advanceTop(e, m, cues, length / clip.length, length, loop, delta)) {
          this.finish(e, state.motion.kind === "clip" ? state.motion.clip : 0, state.name);
        }
      }
      for (let k = 0; advances && k < leaves.clips.length; k++) {
        if ((leaves.fixed[k] as number) >= 0) continue;
        const share = (weights[i] as number) * (leaves.weights[k] as number);
        this.move(
          e,
          leaves.clips[k] as Clip,
          length,
          loop,
          time,
          delta,
          share * captureShare(m),
          false,
          i + (binding?.order ?? 0) * MAX_LAYERS,
        );
      }
    }
    return "active";
  }

  /**
   * Like `updatePlayer`. Transitions are evaluated with the parameters set since `advance`, as of before it; not if
   * that has entered the state, so that no state is passed unseen.
   */
  private updateMachine(
    e: EntityId,
    m: MachineCursor,
    wasAtEnd: boolean,
    wasTime?: number,
  ): boolean {
    if (m.machine === 0) {
      this.models.clear(e);
      return false;
    }
    if (!m.playing) return m.pending === 0 ? this.posed.has(e) : this.showPaused(m);
    const machine = this.prepareMachine(e, m);
    if (m.stateSteps > 0) this.evaluate(e, m, machine, m.stateSteps - 1, wasAtEnd, wasTime);
    if (m.pending === 0) return this.posed.has(e);
    const state = machine.states[m.source.get(m.depth - 1)] as State;
    const leaves = this.leaves.collect(state.motion, m.parameters, m.fading);
    const main = leaves.main();
    const clip = leaves.clips[main] as Clip;
    const cues = (leaves.fixed[main] as number) < 0 ? clip.cues : NO_CUES;
    const length = this.lengthOf(state);
    const speed = state.speedParameter < 0 ? state.speed : m.parameters.get(state.speedParameter);
    if (machine.layers?.length) {
      this.travelBySlot.set(e, {
        from: m.time.get(m.depth - 1),
        delta: 0,
        period: periodOf(length, this.loopOf(state, machine)),
      });
    }
    this.showNewest(
      e,
      m,
      cues,
      length / clip.length,
      length,
      this.loopOf(state, machine),
      m.speed * speed,
    );
    return true;
  }

  /** Takes a transition if one applies. Triggers are on for this evaluation only. */
  private evaluate(
    e: EntityId,
    m: MachineCursor,
    machine: Machine,
    steps: number,
    atEnd: boolean,
    evalTicks?: number,
  ): void {
    this.takeTransition(e, m, machine, steps, atEnd, evalTicks);
    const paramNames = machine.parameterNames;
    const parameters = machine.parameters;
    for (let i = 0, n = paramNames.length; i < n; i++) {
      if (parameters[paramNames[i]!] === "trigger") m.parameters.set(i, 0);
    }
  }

  private takeTransition(
    e: EntityId,
    m: MachineCursor,
    machine: Machine,
    steps: number,
    atEnd: boolean,
    evalTicks?: number,
  ): void {
    const top = m.depth - 1;
    const from = machine.states[m.source.get(top)] as State;
    const { destination } = m;
    const hop =
      destination === 0 ? undefined : this.hopTo(machine, m.source.get(top), destination - 1);
    this.evalSteps = steps;
    this.evalAtEnd = atEnd;
    this.evalHop = hop;
    this.evalParams = m.parameters;
    let taken: Transition | undefined;
    if (machine.beginEval) {
      const stateLength = this.lengthOf(from);
      const loop = this.loopOf(from, machine);
      const clipTime = clipTimeAt(evalTicks ?? m.time.get(top), stateLength, loop);
      const normalizedTime =
        stateLength > 0 ? (atEnd && loop === "none" ? 1 : clipTime / stateLength) : atEnd ? 1 : 0;
      machine.beginEval(m.parameters, steps * this.stepDt, normalizedTime, atEnd, from.name);
      try {
        taken = chooseTransition(machine, from, this.evalApplies);
      } finally {
        machine.endEval?.();
      }
    } else {
      taken = chooseTransition(machine, from, this.evalApplies);
    }
    if (!taken) return;
    const to = machine.states[taken.to] as State;
    let time = 0;
    if (taken.sync) {
      const oldPeriod = periodOf(this.lengthOf(from), this.loopOf(from, machine));
      const newPeriod = periodOf(this.lengthOf(to), this.loopOf(to, machine));
      time = Math.round((m.time.get(top) / oldPeriod) * newPeriod);
    }
    this.enterState(
      m,
      machine,
      taken.to,
      { time, fadeSteps: taken.fadeSteps, ease: taken.ease },
      taken.sync,
    );
    m.taken = taken.index + 1;
    if (taken === hop && taken.to !== destination - 1) m.destination = destination;
    if (
      this.presentation ||
      (this.activeLayer &&
        (this.activeLayer.plan.source.events === "none" || !this.parallel.weight(this.activeLayer)))
    )
      return;
    const ev = this.world.events.alloc(AnimationStateChanged);
    ev.entity = e;
    ev.from = from.name;
    ev.to = to.name;
  }

  private lengthOf({ motion }: State): number {
    return lengthOfMotion(motion, this.clipOf);
  }

  private loopOf(state: State, machine: Machine): LoopMode {
    if (this.revision !== this.library.revision) {
      this.revision = this.library.revision;
      this.loopModes.clear();
    }
    let loop = this.loopModes.get(state);
    if (loop === undefined) {
      loop = loopModeOfState(machine, state, this.clipOf);
      this.loopModes.set(state, loop);
    }
    return loop;
  }

  // ---- One-shots ----

  private advanceOneShots(e: EntityId, o: OneShots, phase: "movement" | "remaining" | "all"): void {
    for (let i = 0; i < oneShotCount(o); i++) {
      // Independent gestures remain cancellable in game update even on a moving actor.
      if (phase !== "all") {
        const early = this.rootPart.has(e) || !!this.clipOf(o.clip.get(i)).model?.rootMotion;
        if (phase === "movement" ? !early : early && o.elapsed.get(i) > 0) continue;
      }
      // Its last pose was shown in the previous step; this step shows what is below it again.
      if (o.ended.get(i) === 1) removeOneShot(o, i--);
      else this.advanceOneShot(e, o, i);
    }
  }

  private advanceOneShot(e: EntityId, o: OneShots, i: number): void {
    const clip = this.library.clipOf(o.clip.get(i));
    const delta = deltaTicks(e, o.speed.get(i), this.clockTicks);
    const time = o.time.get(i);
    const advances = o.elapsed.get(i) > 0;
    const previousWeight = advances && clip.model ? this.oneShotWeight(e, o, i, clip) : 0;
    let ended = false;
    this.beginCues(e, o.clip.get(i), true, time, delta);
    if (advances) {
      if (o.left.get(i) < 0)
        eachCue(clip.cues, clip.length, clip.loop, time, delta, 1, this.passCue);
      ended = clip.loop === "none" && reachesEnd(time, delta, clip.length, clip.loop);
      o.time.set(i, advanceTime(time, delta, clip.length, clip.loop));
    } else {
      for (const cue of clip.cues)
        if (o.left.get(i) < 0 && cue.time === time) this.collectCue(cue, this.frameEnd, delta >= 0);
    }
    o.elapsed.set(i, o.elapsed.get(i) + (advances ? this.clockSteps : 1));
    const left = o.left.get(i);
    if (left >= 0) {
      o.left.set(i, Math.max(0, left - this.clockSteps));
      ended ||= left <= this.clockSteps;
    } else if (ended) {
      this.finish(e, o.clip.get(i), "");
    }
    o.ended.set(i, ended ? 1 : 0);
    // A new shot can fade in while its clock still holds the entry sample.
    if (advances || (clip.model && o.fadeIn.get(i) > 0)) {
      const weight = this.oneShotWeight(e, o, i, clip);
      this.move(
        e,
        clip,
        clip.length,
        clip.loop,
        time,
        advances ? delta : 0,
        weight,
        o.additive.get(i) === 0,
        -o.clip.get(i),
        previousWeight,
      );
    }
  }

  oneShotWeight(e: EntityId, o: OneShotsView, i: number, clip: Clip): number {
    const fadeIn = o.fadeIn.get(i);
    const fadeOut = o.fadeOut.get(i);
    const left = o.left.get(i);
    let weight = fadeIn > 0 ? Math.min(1, o.elapsed.get(i) / fadeIn) : 1;
    if (left === 0) return 0;
    if (fadeOut === 0) return weight;
    if (left >= 0) weight = Math.min(weight, left / fadeOut);
    if (clip.loop === "none") {
      const rate = deltaTicks(e, o.speed.get(i));
      if (rate === 0) return weight;
      const stepsLeft = ((rate < 0 ? 0 : clip.length) - o.time.get(i)) / rate;
      weight = Math.min(weight, stepsLeft / fadeOut);
    }
    return weight;
  }

  // ---- Shared ----

  /** Advances the newest layer and collects its cues. Returns whether it has just come to its final end. */
  private advanceTop(
    e: EntityId,
    l: LayerStack,
    cues: readonly Cue[],
    /** From cue times to the unit of `length`. */
    scale: number,
    length: number,
    loop: LoopMode,
    delta: number,
  ): boolean {
    const top = l.depth - 1;
    const time = l.time.get(top);
    const { pending } = l;
    l.pending = 0;
    if (pending === PENDING_SHOW) return false;
    this.beginCues(e, l.source.get(top), false, time, delta);
    if (pending === PENDING_START) {
      const start = clipTimeAt(time, length, loop);
      const ascending = time <= length ? delta >= 0 : delta < 0;
      for (const cue of cues)
        if (cue.time * scale === start) this.collectCue(cue, this.frameEnd, ascending);
      return false;
    }
    if (delta === 0) return false;
    const wasAtEnd = loop === "none" && l.ended;
    eachCue(cues, length, loop, time, delta, scale, this.passCue);
    l.time.set(top, advanceTime(time, delta, length, loop));
    l.ended = reachesEnd(time, delta, length, loop);
    return loop === "none" && l.ended && !wasAtEnd;
  }

  /** Shows the newest layer, which was started or sought after the others had been moved on. */
  private showNewest(
    e: EntityId,
    l: LayerStack,
    cues: readonly Cue[],
    scale: number,
    length: number,
    loop: LoopMode,
    speed: number,
  ): void {
    if (
      l.pending === PENDING_START &&
      beginFade(l, !this.presentation && this.library.hasModelClips)
    )
      this.covered.add(e);
    this.models.invalidateLayers(e, l.depth - 1);
    this.advanceTop(e, l, cues, scale, length, loop, Math.sign(speed));
  }

  /** Adds what a clip's root does during an advance to the entity's `RootMotion2D`, or lets it cover the rest. */
  private move(
    e: EntityId,
    clip: Clip,
    length: number,
    loop: LoopMode,
    from: number,
    delta: number,
    weight: number,
    cover: boolean,
    slot: number,
    previousWeight?: number,
  ): void {
    if (clip.model)
      this.models.move(
        e,
        slot,
        clip.model,
        length,
        loop,
        from,
        delta,
        weight,
        cover,
        previousWeight,
      );
    if (!this.rootPart.has(e) || delta === 0 || weight === 0) return;
    const { moved } = this;
    const axes = measureMotion(clip, this.rootPart.get(e), length, loop, from, delta, moved);
    if (!axes) return;
    this.world.mutate(e, RootMotion2D, (r) => {
      for (const axis of AXES) {
        if (axes[axis]) r[axis] = r[axis] * (cover ? 1 - weight : 1) + moved[axis] * weight;
      }
    });
  }

  private finish(entity: EntityId, clip: number, state: string): void {
    if (
      this.presentation ||
      (this.activeLayer &&
        (this.activeLayer.plan.source.events === "none" || !this.parallel.weight(this.activeLayer)))
    )
      return;
    const ev = this.world.events.alloc(AnimationFinished);
    ev.entity = entity;
    ev.clip = clip;
    ev.state = state;
  }

  private beginCues(
    entity: EntityId,
    source: number,
    isOneShot: boolean,
    from: number,
    delta: number,
  ): void {
    this.parts.begin(entity);
    Object.assign(this.passing, { entity, source, isOneShot, from, delta });
  }

  private collectCue(cue: Cue, at: number, ascending: boolean): void {
    if (
      cue.kind === "event" &&
      cue.direction &&
      cue.direction !== "both" &&
      ascending !== (cue.direction === "forward")
    )
      return;
    const entity = this.parts.find(cue.part);
    if (entity === undefined) return;
    if (this.presentation ? cue.kind !== "clip" && cue.kind !== "marker" : cue.kind === "marker")
      return;
    if (cue.kind === "clip") {
      this.starts.push({ entity, clip: cue.clip, at });
      return;
    }
    const { world, library, passing } = this;
    const until =
      cue.kind === "sound" && cue.stopWithClip
        ? clipOver(
            world,
            library,
            this.activeLayer?.slot ?? passing.entity,
            passing.source,
            passing.isOneShot,
          )
        : undefined;
    const binding = this.activeLayer;
    this.cues.push({
      entity,
      cue,
      until,
      at,
      actor: passing.entity,
      binding,
      order: passing.isOneShot ? 3 : (binding?.order ?? 0),
    });
  }

  private startPart({ entity, clip, at }: (typeof this.starts)[number], end: number): void {
    if (!this.world.isAlive(entity)) return;
    this.withPlayer(entity, clip, (p) => {
      p.playing = true;
      if (clip === 0) return;
      this.startClip(entity, p, clip);
      if (!this.presentation) {
        this.showBase(entity, this.advancePlayer(entity, p) !== "idle");
        return;
      }
      const { clockTicks, clockSteps, frameEnd } = this;
      try {
        this.frameEnd = at;
        this.clockTicks = this.clockSteps = 0;
        this.showBase(entity, this.advancePlayer(entity, p) !== "idle");
        if (end > at) {
          this.frameEnd = end;
          this.clockTicks = end - at;
          this.clockSteps = Math.floor(this.clockTicks / TICKS_PER_STEP);
          this.advancePlayer(entity, p);
        }
      } finally {
        this.frameEnd = frameEnd;
        this.clockTicks = clockTicks;
        this.clockSteps = clockSteps;
      }
    });
  }

  /** The player of a part that a clip starts `clip` on (0 stops it), without its queue. */
  private withPlayer(entity: EntityId, clip: number, start: (p: PlayerCursor) => void): void {
    if (!this.world.has(entity, AnimationPlayer)) {
      throw new Error(
        `[animation] a clip starts "${clip}" on entity ${entity}, which has no AnimationPlayer`,
      );
    }
    this.world.mutate(entity, AnimationPlayer, (p) => {
      p.queue.fill(0);
      if (clip === 0) {
        this.models.clear(entity);
        p.clip = 0;
        p.depth = 0;
        p.captureLength = p.captureElapsed = 0;
      }
      start(p);
    });
  }

  private hasMarkerListeners(): boolean {
    return this.onMarker !== undefined || this.entityMarkers.size > 0;
  }

  private notify(actor: EntityId, entity: EntityId, name: string, binding?: Binding) {
    if (!this.world.isActive(actor)) return;
    const first = this.parallel.of(actor)?.[0];
    if (binding && binding.generation !== first?.generation) return;
    const slot = binding?.slot ?? first?.slot;
    const crossing =
      slot === undefined
        ? 0
        : this.world.mutate(slot, AnimationLayerState3D, (data) =>
            binding ? data.crossing++ : data.baseCrossing++,
          );
    const marker: AnimationMarker = {
      actor,
      entity,
      name,
      layer: binding?.plan.source.id ?? "base",
      generation: first?.generation ?? actor,
      crossing,
    };
    if (!this.world.isActive(entity)) return;
    this.onMarker?.(marker);
    if (!this.world.isActive(entity)) return;
    const listeners = this.entityMarkers.get(entity);
    if (!listeners || listeners.size === 0) return;
    for (const handler of Array.from(listeners)) {
      if (!this.world.isActive(entity) || !listeners.has(handler)) continue;
      handler(marker);
    }
  }

  private detachDestroyWatcherIfUnused(): void {
    if (this.entityMarkers.size === 0 && this.unwatchDestroy) {
      this.unwatchDestroy();
      this.unwatchDestroy = undefined;
    }
  }

  onEntityMarker(entity: EntityId, handler: (marker: AnimationMarker) => void): () => void {
    if (!this.presentation) {
      throw new Error(
        "[animation] onEntityMarker requires a presentation target: pass presentationAnimation(app)",
      );
    }
    if (!this.world.isActive(entity)) {
      throw new Error(`[animation] onEntityMarker: entity ${entity} is not alive`);
    }
    let listeners = this.entityMarkers.get(entity);
    if (!listeners) {
      listeners = new Set();
      this.entityMarkers.set(entity, listeners);
    }
    listeners.add(handler);
    if (!this.unwatchDestroy) {
      this.unwatchDestroy = this.world.onDestroy((_world, destroyed) => {
        this.entityMarkers.delete(destroyed);
        this.detachDestroyWatcherIfUnused();
      });
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const set = this.entityMarkers.get(entity);
      if (!set) return;
      set.delete(handler);
      if (set.size === 0) {
        this.entityMarkers.delete(entity);
        this.detachDestroyWatcherIfUnused();
      }
    };
  }

  // ---- Seeking ----

  /** Shows the current clip or state `ticks` from its start in the next step, or immediately when `sampleNow` is true. */
  seek(e: EntityId, ticks: number, emitMarkers = false, sampleNow = false): void {
    const trackSeek =
      this.presentation &&
      (emitMarkers || this.hasMarkerListeners() || this.pendingSeeks?.has(e) === true);
    const touchedParts = sampleNow ? ([] as EntityId[]) : undefined;
    if (this.world.has(e, AnimationStateMachine)) {
      this.parallel.bind();
      const phases: number[] = [];
      const seekMachine = (binding?: Binding) =>
        this.world.mutate(binding?.slot ?? e, AnimationStateMachine, (m) => {
          const machine = this.prepareMachine(e, m);
          const top = m.depth - 1;
          const state = machine.states[m.source.get(top)] as State;
          const leaves = this.leaves.collect(state.motion, m.parameters, m.fading);
          const length = leaves.length();
          const phase =
            binding && binding.plan.sync >= 0
              ? phases[binding.plan.sync]!
              : Math.min(ticks, length) / length;
          phases.push(phase);
          const time = phase * length;
          const stateLength = this.lengthOf(state);
          const previous = m.time.get(top);
          const position = Math.round((time / length) * stateLength);
          m.time.set(top, position);
          m.pending = PENDING_SHOW;
          m.ended = false;
          const main = leaves.main();
          const clip = leaves.clips[main] as Clip;
          if ((leaves.fixed[main] as number) < 0) {
            const target = (time / length) * clip.length;
            if (trackSeek) {
              const from = clipTimeAt(previous, stateLength, this.loopOf(state, machine));
              this.rememberSeek(
                e,
                clip,
                state,
                (from * clip.length) / stateLength,
                (position * clip.length) / stateLength,
                emitMarkers &&
                  (!binding ||
                    (binding.plan.source.events === "active" && this.parallel.weight(binding) > 0)),
                binding,
              );
            }
            this.seekParts(e, clip, target, touchedParts);
          } else this.pendingSeeks?.delete(binding?.slot ?? e);
        });
      seekMachine();
      for (const b of this.parallel.of(e) ?? []) seekMachine(b);
    } else {
      this.world.mutate(e, AnimationPlayer, (p) => {
        if (
          (this.presentation || sampleNow) &&
          p.clip !== 0 &&
          (p.depth === 0 || p.clip !== p.source.get(p.depth - 1))
        ) {
          this.startClip(e, p, p.clip, { fade: 0 });
        }
        if (p.depth === 0) throw new Error(`[animation] entity ${e} plays no clip to seek in`);
        const clip = this.library.clipOf(p.source.get(p.depth - 1));
        const time = Math.min(ticks, clip.length);
        const top = p.depth - 1;
        if (trackSeek) {
          const from = clipTimeAt(p.time.get(top), clip.length, clip.loop);
          this.rememberSeek(e, clip, clip, from, time, emitMarkers);
        }
        p.time.set(top, time);
        p.pending = PENDING_SHOW;
        p.ended = false;
        this.seekParts(e, clip, time, touchedParts);
      });
    }
    this.models.clear(e);
    if (this.world.has(e, ModelHold)) this.world.remove(e, ModelHold);
    if (sampleNow) this.sampleSeekNow(e, touchedParts!);
  }

  private sampleSeekNow(e: EntityId, touchedParts: readonly EntityId[]): void {
    const { world } = this;
    this.tweens = this.tweensOf();
    const clearPending = (target: EntityId) => {
      if (world.has(target, AnimationPlayer)) {
        world.mutate(target, AnimationPlayer, (p) => {
          if (p.pending === PENDING_SHOW) p.pending = 0;
        });
      } else if (world.has(target, AnimationStateMachine)) {
        world.mutate(target, AnimationStateMachine, (m) => {
          if (m.pending === PENDING_SHOW) m.pending = 0;
        });
      }
    };
    if (world.isAlive(e)) {
      this.pose(e);
      clearPending(e);
      for (const b of this.parallel.of(e) ?? []) clearPending(b.slot);
    }
    for (const child of touchedParts) {
      if (!world.isAlive(child)) continue;
      this.pose(child);
      clearPending(child);
    }
    if (world.isAlive(e) && world.has(e, SkinSet)) {
      world.mutate(e, SkinSet, (s) => {
        if (s.set === s.shown) return;
        if (s.set !== 0) dressSkinSet(world, this.parts, e, this.library.skinSetOf(s.set));
        s.shown = s.set;
      });
    }
    if (this.pendingSeeks) this.deliverSeeks(this.pendingSeeks, e);
  }

  private rememberSeek(
    e: EntityId,
    clip: Clip,
    source: Clip | State,
    from: number,
    to: number,
    emitMarkers: boolean,
    binding?: Binding,
  ): void {
    const seeks = (this.pendingSeeks ??= new Map());
    const key = binding?.slot ?? e;
    const prior = seeks.get(key);
    seeks.set(key, {
      actor: e,
      binding,
      generation: this.parallel.of(e)?.[0]?.generation ?? e,
      clip,
      source,
      from: prior?.source === source && prior.clip === clip ? prior.from : from,
      to,
      emitMarkers,
    });
  }

  private sortedSeekMarkers(e: EntityId, seek: PendingSeek): TimedMarker[] {
    if (!seek.emitMarkers || seek.to <= seek.from || !this.world.isActive(e)) return [];
    const markers: TimedMarker[] = [];
    this.collectSeekMarkers(e, seek.clip, seek.from, seek.to, 0, 1, false, markers);
    return markers.sort((a, b) => a.at - b.at);
  }

  private deliverSeeks(seeks: Map<EntityId, PendingSeek>, only?: EntityId) {
    const events: { seek: PendingSeek; marker: TimedMarker; at: number }[] = [];
    for (const [key, seek] of seeks) {
      if (only !== undefined && only !== seek.actor) continue;
      seeks.delete(key);
      if ((this.parallel.of(seek.actor)?.[0]?.generation ?? seek.actor) !== seek.generation)
        continue;
      for (const marker of this.sortedSeekMarkers(seek.actor, seek))
        events.push({ seek, marker, at: (marker.at - seek.from) / (seek.to - seek.from) });
    }
    events.sort(
      (a, b) => a.at - b.at || (a.seek.binding?.order ?? 0) - (b.seek.binding?.order ?? 0),
    );
    for (const { seek, marker } of events)
      this.notify(seek.actor, marker.entity, marker.name, seek.binding);
  }

  private collectSeekMarkers(
    e: EntityId,
    clip: Clip,
    from: number,
    to: number,
    /** Converts local clip time to the root playhead. */
    offset: number,
    scale: number,
    includeFrom: boolean,
    markers: TimedMarker[],
  ): void {
    const low = Math.min(from, to);
    const high = Math.max(from, to);
    this.parts.begin(e);
    const ends = new Map<number, number>();
    const children: { entity: EntityId; clip: number; start: number; end: number }[] = [];
    for (let i = clip.cues.length - 1; i >= 0; i--) {
      const cue = clip.cues[i]!;
      if (cue.kind !== "clip" || cue.time > high) continue;
      const end = ends.get(cue.part) ?? high;
      ends.set(cue.part, cue.time);
      if (end < low || cue.clip === 0) continue;
      const entity = this.parts.find(cue.part);
      if (entity !== undefined && entity !== e && this.world.has(entity, AnimationPlayer)) {
        children.push({ entity, clip: cue.clip, start: cue.time, end });
      }
    }
    for (const cue of clip.cues) {
      if (cue.time > high) break;
      if (cue.kind !== "marker" || cue.time < low || (!includeFrom && cue.time === from)) continue;
      const entity = this.parts.find(cue.part);
      if (entity !== undefined)
        markers.push({ entity, name: cue.name, at: offset + cue.time * scale });
    }
    for (const child of children.reverse()) {
      const sub = this.library.clipOf(child.clip);
      const speed = this.world.getField(child.entity, AnimationPlayer, "speed");
      if (speed === 0) continue;
      const start = speed < 0 ? sub.length : 0;
      const entry = scale > 0 ? Math.max(from, child.start) : child.end;
      const exit = scale > 0 ? child.end : Math.max(to, child.start);
      const timeAt = (at: number) => start + (at - child.start) * speed;
      const startTime = timeAt(entry);
      const endTime = timeAt(exit);
      if (Math.max(startTime, endTime) < 0 || Math.min(startTime, endTime) > sub.length) continue;
      this.collectSeekMarkers(
        child.entity,
        sub,
        v2.clamp(startTime, 0, sub.length),
        v2.clamp(endTime, 0, sub.length),
        offset + (child.start - start / speed) * scale,
        scale / speed,
        entry !== from || includeFrom,
        markers,
      );
    }
  }

  /** Stops a part that plays what `clip` only starts later, and shows its rest pose if it has one. */
  private unstart(entity: EntityId, clip: Clip): void {
    const { world } = this;
    if (!world.has(entity, AnimationPlayer)) return;
    const { clip: playing, reset } = world.get(entity, AnimationPlayer);
    if (playing === 0 || !clip.cues.some((c) => c.kind === "clip" && c.clip === playing)) return;
    this.withPlayer(entity, 0, () => {});
    this.seekParts(entity, this.library.clipOf(playing), -1);
    if (reset !== 0) this.applyClip(entity, reset);
  }

  /** Puts the players of parts where they would be if `clip` had played from its start to `time`. */
  private seekParts(e: EntityId, clip: Clip, time: number, touched?: EntityId[]): void {
    const latest = latestClips(clip, time);
    if (latest.size === 0) return;
    this.parts.begin(e);
    const found = [...latest].map(([part, cue]) => ({ cue, entity: this.parts.find(part) }));
    for (const { cue, entity } of found) {
      if (entity === undefined) continue;
      if (!cue) {
        this.unstart(entity, clip);
        continue;
      }
      let shown = 0;
      this.withPlayer(entity, cue.clip, (p) => {
        if (cue.clip === 0) return;
        const { length, loop } = this.library.clipOf(cue.clip);
        const start = p.speed < 0 ? length : 0;
        const delta = Math.round((time - cue.time) * p.speed);
        const at = advanceTime(start, delta, length, loop);
        pushLayer(p, { source: cue.clip, time: at, rate: 1, fadeSteps: 0, ease: 0 });
        p.clip = cue.clip;
        p.pending = PENDING_SHOW;
        this.models.invalidateLayers(entity, p.depth - 1);
        p.ended = loop === "none" && delta !== 0 && reachesEnd(start, delta, length, loop);
        shown = clipTimeAt(at, length, loop);
        touched?.push(entity);
      });
      if (cue.clip !== 0) this.seekParts(entity, this.library.clipOf(cue.clip), shown, touched);
    }
  }

  private sendCue(entity: EntityId, cue: Cue, until: (() => boolean) | undefined): void {
    if (this.presentation) return;
    if (cue.kind === "event") {
      const ev = this.world.events.alloc(cue.event);
      Object.assign(ev, cue.payload);
      ev.entity = entity;
    } else if (cue.kind === "sound") {
      const at = cue.flat ? {} : { at: worldPositionNow(this.world, entity, v2.vec2()) };
      emitSound(this.world, cue.sound, { ...cue.options, ...at, ...(until && { until }) });
    } else if (cue.kind === "effect") {
      const { a, b, c, d, tx: x, ty: y } = worldMatrixNow(this.world, entity, this.place);
      const scale = (cue.options.scale ?? 1) * Math.sqrt(Math.abs(a * d - b * c));
      // The part is there before the cue is, so a rollback does not play it twice.
      const key = entity;
      emitEffect(this.world, cue.effect, {
        ...cue.options,
        x,
        y,
        rotation: detAtan2(b, a),
        scale,
        key,
      });
    }
  }

  /** Mixes and writes the current pose of an entity. */
  private pose(e: EntityId, mode: "step" | "seek" | "rebuild" = "seek"): void {
    const { world, models } = this;
    const modelsOnly = mode === "rebuild";
    const mixer = modelsOnly ? undefined : this.mixer;
    mixer?.begin();
    if (this.library.hasModelClips) models.begin(e);
    const deltas = this.poseDeltas;
    deltas.length = 0;
    let reset = 0;
    let share = 1;
    let previousShare = 1;
    if (this.library.hasModelClips && world.has(e, ModelHold)) {
      world.read(e, ModelHold, (hold) => {
        for (let i = 0; i < hold.depth; i++) {
          const clip = this.library.clipOf(hold.clips.get(i));
          models.add(
            e,
            clip,
            clipTimeAt(hold.ticks.get(i), clip.length, clip.loop),
            hold.weights.get(i),
            "mix",
          );
        }
        previousShare = share = hold.share;
      });
    } else if (world.has(e, AnimationPlayer)) {
      reset = world.read(e, AnimationPlayer, (p) => {
        const current = layerWeights(p, this.weights);
        const fade = modelsOnly ? models.fade(e, 0, p, current) : undefined;
        const weights = fade?.weights ?? current;
        const fading = mode === "step" && this.library.hasModelClips && p.playing && p.depth > 1;
        const prior = fade?.prior ?? (fading ? layerWeights(p, this.previousWeights, 1) : weights);
        for (let i = 0, n = weights.length; i < n; i++) {
          const clip = this.library.clipOf(fade?.source[i] ?? p.source.get(i));
          const time = clipTimeAt(fade?.time[i] ?? p.time.get(i), clip.length, clip.loop);
          if (weights[i]) mixer?.add(clip, time, weights[i]!);
          if (clip.model) models.add(e, clip, time, weights[i]!, "mix", i, prior[i]);
        }
        if (fading) models.retainFade(e, 0, p, weights, prior);
        share = captureShare(p);
        previousShare = p.playing && mode === "step" ? captureShare(p, 1) : share;
        return p.reset;
      });
    }
    const collect = (binding?: Binding) =>
      world.read(binding?.slot ?? e, AnimationStateMachine, (m) => {
        const amount = binding ? this.parallel.weight(binding) : 1;
        if (m.machine === 0 || m.running === 0) return 0;
        const machine = this.library.machineOf(m.running);
        const order = binding?.order ?? 0;
        const current = layerWeights(m, this.weights);
        const fade = modelsOnly ? models.fade(e, order, m, current) : undefined;
        const weights = fade?.weights ?? current;
        const fading = mode === "step" && this.library.hasModelClips && m.playing && m.depth > 1;
        const prior = fade?.prior ?? (fading ? layerWeights(m, this.previousWeights, 1) : weights);
        for (let i = 0, n = weights.length; i < n; i++) {
          const weight = weights[i]!;
          const state = machine.states[fade?.source[i] ?? m.source.get(i)] as State;
          const length = this.lengthOf(state);
          const time = clipTimeAt(
            fade?.time[i] ?? m.time.get(i),
            length,
            this.loopOf(state, machine),
          );
          const leaves = this.leaves.collect(state.motion, m.parameters, m.fading);
          const clips = leaves.clips;
          for (let k = 0, cn = clips.length; k < cn; k++) {
            const clip = clips[k]!;
            const fixed = leaves.fixed[k] as number;
            const at = fixed >= 0 ? fixed : (time * clip.length) / length;
            const w = weight * (leaves.weights[k] as number);
            const slot = fixed < 0 ? i + order * MAX_LAYERS : undefined;
            const previousWeight = prior[i]! * leaves.weights[k]!;
            if (leaves.additive[k])
              deltas.push({ clip, time: at, weight: w, slot, previousWeight });
            else {
              if (w && !binding) mixer?.add(clip, at, w);
              if (clip.model)
                models.add(
                  e,
                  clip,
                  at,
                  w,
                  "mix",
                  slot,
                  previousWeight,
                  binding?.plan.blend,
                  amount,
                );
            }
          }
        }
        if (fading) models.retainFade(e, order, m, weights, prior);
        if (binding) return 0;
        share = captureShare(m);
        previousShare = m.playing && mode === "step" ? captureShare(m, 1) : share;
        return m.reset;
      });
    if (world.has(e, AnimationStateMachine)) reset = collect();
    mixer?.settle(reset === 0 ? undefined : this.library.clipOf(reset));
    const applyDeltas = (binding?: Binding) => {
      for (const d of deltas) {
        if (d.weight && !binding) mixer?.addDelta(d.clip, d.time, d.weight);
        if (d.clip.model)
          models.add(
            e,
            d.clip,
            d.time,
            d.weight,
            "add",
            d.slot,
            d.previousWeight,
            binding?.plan.blend,
            binding ? this.parallel.weight(binding) : 1,
          );
      }
      deltas.length = 0;
    };
    applyDeltas();
    const layers = this.parallel.of(e);
    if (layers)
      for (const binding of layers) {
        collect(binding);
        applyDeltas(binding);
      }
    this.poseShots(e, mixer);
    if (this.library.hasModelClips) models.finish(e, share, previousShare, mode);
    if (!mixer) return;
    this.parts.begin(e);
    this.skippedPart = this.rootPart.has(e) ? this.rootPart.get(e) : undefined;
    if (share < 1 && world.has(e, AnimationCapture)) this.fadeFromCapture(e, share);
    mixer.write(this.targetOf, this.tweens?.wroteAny ? this.checkTween : undefined);
    if (this.physicalBones.count() > 0) mixer.forEach(this.keepPose);
    this.skippedPart = undefined;
  }

  private poseShots(e: EntityId, mixer?: Mixer) {
    const { world, models } = this;
    if (world.has(e, AnimationOneShot)) {
      world.read(e, AnimationOneShot, (o) => {
        for (let i = 0, n = oneShotCount(o); i < n; i++) {
          const clip = this.library.clipOf(o.clip.get(i));
          const time = clipTimeAt(o.time.get(i), clip.length, clip.loop);
          const weight = this.oneShotWeight(e, o, i, clip);
          const additive = o.additive.get(i) === 1;
          if (additive) mixer?.addDelta(clip, time, weight);
          else mixer?.cover(clip, time, weight);
          // A fading shot still owns its rest sample at the end of the display interval.
          if (clip.model && (weight > 0 || o.fadeOut.get(i) > 0))
            models.add(e, clip, time, weight, additive ? "add" : "cover", -o.clip.get(i));
        }
      });
    }
  }

  /** Physics moves the bone; what the clips would turn it to is kept for `PhysicalBone2D.follow`. */
  private readonly keepPose = (channel: Channel, value: number): void => {
    if (channel.axis !== "rotation") return;
    const target = this.parts.find(channel.part);
    if (target === undefined || !this.physical.has(target) || !this.physical.get(target)) return;
    if (this.physicalPose.has(target)) this.physicalPose.set(target, value);
  };

  /** A tween wrote the field earlier in the step; the animation's value is what stays. */
  private readonly checkTween = (target: EntityId, channel: Channel): void => {
    const tweens = this.tweens as TweenPlayer;
    let output = this.tweenOutputs.get(channel);
    if (output === undefined) {
      output = tweens.outputs.indexOf(channel.component, channel.field);
      this.tweenOutputs.set(channel, output);
    }
    if (output < 0 || !tweens.wrote(target, output)) return;
    const field = `${channel.component.name}.${channel.field}`;
    const key = `${target} ${field}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    log.warn(
      "entity {entity}: {field} is written by a tween and by an animation in the same step; the animation's value is kept",
      { entity: target, field },
    );
  };

  /** Parts that do not exist, or lack the component, are skipped, and so is what physics or root motion moves. */
  private readonly targetOf = (
    channel: Channel,
    output: NonNullable<Channel["output"]>,
  ): EntityId | undefined => {
    const { axis, part } = channel;
    if (axis !== undefined && part === this.skippedPart) return undefined;
    const target = this.parts.find(part);
    if (target === undefined || !output.has(target)) return undefined;
    if (axis !== undefined && this.physical.has(target) && this.physical.get(target)) {
      return undefined;
    }
    return target;
  };

  private fadeFromCapture(e: EntityId, share: number): void {
    const { mixer, stored, world } = this;
    stored.clear();
    world.mutate(e, AnimationCapture, (c) => {
      if (!c.taken) {
        c.taken = true;
        mixer.capture(this.targetOf, (channel, value) => {
          if (c.count === MAX_CAPTURED) {
            throw new Error(
              `[animation] entity ${e}: capture can fade at most ${MAX_CAPTURED} fields`,
            );
          }
          c.keys.set(c.count, channel.key);
          c.values.set(c.count, value);
          c.count++;
        });
      }
      for (let i = 0; i < c.count; i++) stored.set(c.keys.get(i), c.values.get(i));
    });
    mixer.fadeFrom(stored, share);
  }

  private usesCapture(e: EntityId): boolean {
    const { world } = this;
    if (world.has(e, ModelHold) && world.getField(e, ModelHold, "share") < 1) return true;
    if (world.has(e, AnimationPlayer))
      return world.getField(e, AnimationPlayer, "captureLength") > 0;
    return (
      world.has(e, AnimationStateMachine) &&
      world.getField(e, AnimationStateMachine, "captureLength") > 0
    );
  }

  /** Makes room for what the next pose fades from. */
  beginCapture(e: EntityId): void {
    const { world } = this;
    if (this.library.hasModelClips) {
      this.models.sample(e)?.capture(world, e);
      // The new capture already includes the held contribution.
      if (world.has(e, ModelHold)) world.remove(e, ModelHold);
    }
    const empty = { taken: false, count: 0 };
    if (world.has(e, AnimationCapture)) world.set(e, AnimationCapture, empty);
    else world.add(e, AnimationCapture, empty);
  }

  holdPlayer(e: EntityId, p: PlayerCursor) {
    if (!this.library.hasModelClips || !p.depth || this.world.has(e, ModelHold)) return;
    const weights = layerWeights(p, this.weights);
    if (!weights.some((weight, i) => weight && this.library.clipOf(p.source.get(i)).model)) return;
    const { world } = this;
    world.add(e, ModelHold);
    world.mutate(e, ModelHold, (hold) => {
      hold.share = captureShare(p);
      hold.depth = p.depth;
      for (let i = 0; i < p.depth; i++) {
        hold.clips.set(i, p.source.get(i));
        hold.ticks.set(i, p.time.get(i));
        hold.weights.set(i, weights[i]!);
      }
    });
    this.models.clear(e);
  }

  /** Writes a frame of a clip at once, by default the first one. Happens once, so a tween of the same field just goes on from there. */
  applyClip(e: EntityId, handle: number, time = 0): void {
    this.mixer.begin();
    const clip = this.library.clipOf(handle);
    this.mixer.add(clip, time, 1);
    if (this.library.hasModelClips) {
      const { world } = this;
      this.models.clear(e);
      if (clip.model) {
        this.models.checkClip(e, clip);
        if (!world.has(e, ModelHold)) world.add(e, ModelHold);
        world.mutate(e, ModelHold, (hold) => {
          hold.depth = 1;
          hold.share = 1;
          hold.clips.set(0, handle);
          hold.ticks.set(0, time);
          hold.weights.set(0, 1);
        });
        this.models.sample(e);
      } else if (world.has(e, ModelHold)) world.remove(e, ModelHold);
    }
    this.mixer.settle(undefined);
    this.parts.begin(e);
    this.mixer.write(this.targetOf);
  }
}
