import type { EntityId, World } from "@takten/ecs";
import type { Affine3D, Pose3D } from "@takten/math";
import type { App } from "@takten/core";
import { easeId, type EaseName } from "@takten/tween";
import type { AnimationMarker, MachineCursor } from "./animator";
import {
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateMachine,
  MAX_PARAMETERS,
  MAX_QUEUE,
} from "./components";
import type { ParameterDocs } from "./condition";
import { AnimatorContract } from "./layer";
import { Animations, type MachineHandle } from "./library";
import type { Machine } from "./machine";
import type { EnumParamDef, MachineParamsSchema } from "./machineDef";
import type { ModelContactResult, ModelContact3D } from "./modelContacts";
import type { ModelControlResult } from "./modelIk";
import { SocketAttachment3D } from "./modelPlayback";
import type { ModelSceneData } from "./modelData";
import { oneShotCount, startOneShot } from "./oneShots";
import { PartFinder } from "./parts";
import { TICKS_PER_STEP, clipTimeAt, toFadeSteps, toTicks } from "./time";
import type { AnimationLayerApi } from "./parallel";

export { AnimatorContract };
export function animationLayers(target: AnimationTarget): AnimationLayerApi {
  return animatorOf(target).parallel;
}

export interface PresentationAnimationTarget {
  readonly world: World;
  readonly stepDt: number;
  readonly library: Animations["Service"];
  /** @internal */
  readonly animator: AnimatorContract["Service"]["simulation"];
}

/** @internal Used by the editor pose sampler. */
export type AnimationTarget = App | PresentationAnimationTarget;

/** @internal */
export const animatorOf = (target: AnimationTarget) =>
  "animator" in target ? target.animator : target.get(AnimatorContract).simulation;
/** @internal */
export const libraryOf = (target: AnimationTarget) =>
  "library" in target ? target.library : target.get(Animations);

export interface JointPose {
  readonly id: string;
  readonly index: number;
  readonly rest: Readonly<Pose3D>;
  readonly local: Readonly<Pose3D>;
  readonly global: Readonly<Affine3D>;
  readonly weights: readonly number[];
}

export interface SampledModelPose {
  readonly source: string;
  readonly scene: string;
  readonly sceneData: ModelSceneData;
  readonly nodes: readonly JointPose[];
  readonly byId: ReadonlyMap<string, JointPose>;
  readonly byIndex: ReadonlyMap<number, JointPose>;
  readonly sockets: ReadonlyMap<string, Readonly<Affine3D>>;
  readonly results: readonly ModelControlResult[];
  readonly contacts: readonly ModelContactResult[];
  readonly sampledChannels: number;
}

/** Supply this actor's constraints before the presentation pose pass. Pass [] to release them. */
export function setPresentationContacts(
  target: PresentationAnimationTarget,
  entity: EntityId,
  contacts: readonly ModelContact3D[],
): void {
  target.animator.models.setContacts(entity, contacts);
}

/** Borrow the current model-space pose until the next evaluation. Omit alpha for fixed-step gameplay. */
export function modelPoseOf(
  app: AnimationTarget,
  entity: EntityId,
  alpha?: number,
): SampledModelPose | undefined {
  return animatorOf(app).models.sample(entity, alpha);
}

/** World-space hand/tool transform, or model space for an actor without Transform3D. */
export function modelSocketOf(
  app: AnimationTarget,
  entity: EntityId,
  id: string,
  alpha?: number,
): Affine3D {
  const result = animatorOf(app).models.socket(entity, id, alpha);
  if (!result) throw new Error(`[animation] entity ${entity} has no active socket "${id}"`);
  return result;
}

/** Bind an item to an actor from the same World. The scene loader resolves authored eid references locally. */
export function bindModelSocket(
  app: AnimationTarget,
  item: EntityId,
  target: { readonly world: World; readonly entity: EntityId },
  socket: string,
): void {
  const { world } = app;
  const { entity: actor } = target;
  if (target.world !== world)
    throw new Error(
      `[animation] socket attachment ${item}: actor ${actor} belongs to another World`,
    );
  if (!world.isActive(item) || !world.isActive(actor))
    throw new Error(`[animation] socket attachment ${item}: inactive item or actor ${actor}`);
  const models = animatorOf(app).models;
  models.validateAttachment(item, actor, socket);
  if (world.has(item, SocketAttachment3D)) world.set(item, SocketAttachment3D, { actor, socket });
  else world.add(item, SocketAttachment3D, { actor, socket });
}

/** Null means a broken link. Undefined means this entity has no attachment. */
export function modelAttachmentOf(app: AnimationTarget, entity: EntityId, alpha?: number) {
  return animatorOf(app).models.attachment(entity, alpha);
}

/** Selects the presentation World for the animation control functions. */
export function presentationAnimation(app: App): PresentationAnimationTarget {
  return {
    world: app.presentation,
    stepDt: app.stepDt,
    library: app.get(Animations),
    animator: app.get(AnimatorContract).presentation!,
  };
}

export interface PlayOptions {
  /** Seconds of crossfade from what is playing; default `AnimationPlayer.fade`. */
  readonly fade?: number;
  readonly ease?: EaseName;
  /** On top of `AnimationPlayer.speed`; negative plays backwards, from the end unless `from` is given. */
  readonly speed?: number;
  /** Seconds into the clip. */
  readonly from?: number;
  /** Starts over if the clip is already playing; without it nothing happens then. */
  readonly restart?: boolean;
  /**
   * Fades from what the fields hold now, e.g. after physics or code moved them, instead of from the clip that was
   * playing. At most 64 fields; flags and names switch at once.
   */
  readonly capture?: boolean;
}

/** Plays a clip (a handle from `Animations`) and forgets the queue. It shows its first frame in the same step. */
export function play(
  app: AnimationTarget,
  e: EntityId,
  clip: number,
  options: PlayOptions = {},
): void {
  const animator = animatorOf(app);
  app.world.mutate(e, AnimationPlayer, (p) => {
    const current = p.depth > 0 && p.clip === clip && p.source.get(p.depth - 1) === clip;
    if (!current || animator.isAtEnd(p) || options.restart || options.from !== undefined) {
      const { fade, ease, speed, from, capture } = options;
      animator.startClip(e, p, clip, { fade, ease: ease && easeId(ease), speed, from, capture });
    }
    p.queue.fill(0);
    p.playing = true;
  });
}

/** Plays a clip after the current one ends or, if that one loops, completes its round. */
export function queueClip(app: AnimationTarget, e: EntityId, clip: number): void {
  const animator = animatorOf(app);
  app.world.mutate(e, AnimationPlayer, (p) => {
    if (p.clip === 0) {
      animator.startClip(e, p, clip);
      return;
    }
    const free = p.queue.indexOf(0);
    if (free < 0) throw new Error(`[animation] entity ${e} already has ${MAX_QUEUE} queued clips`);
    p.queue.set(free, clip);
  });
}

/** Stop and keep the current pose, or show the reset clip's first frame. */
export function stopAnimation(
  app: AnimationTarget,
  e: EntityId,
  { reset = false }: { readonly reset?: boolean } = {},
): void {
  if (reset) resetPose(app, e);
  const animator = animatorOf(app);
  app.world.mutate(e, AnimationPlayer, (p) => {
    if (!reset) animator.holdPlayer(e, p);
    p.captureLength = p.captureElapsed = 0;
    p.clip = 0;
    p.depth = 0;
    p.pending = 0;
    p.ended = false;
    p.queue.fill(0);
  });
}

/** Writes the rest pose, the first frame of the entity's `reset` clip, at once. */
export function resetPose(app: AnimationTarget, e: EntityId): void {
  const reset = app.world.has(e, AnimationPlayer)
    ? app.world.getField(e, AnimationPlayer, "reset")
    : app.world.getField(e, AnimationStateMachine, "reset");
  if (reset === 0) throw new Error(`[animation] entity ${e} has no reset clip`);
  animatorOf(app).applyClip(e, reset);
}

export interface SeekOptions {
  /**
   * On a forward presentation seek, deliver crossed markers after sampling the next frame (or synchronously right
   * after posing when `sampleNow` is true).
   */
  readonly emitMarkers?: boolean;
  /**
   * Sample the entity's pose (and any sought sub-clip parts) immediately so animated components reflect the target time
   * on the same frame. In presentation mode, when combined with `emitMarkers: true`, crossed forward markers are also
   * delivered synchronously right after sampling and consumed so they do not fire again on the next frame.
   */
  readonly sampleNow?: boolean;
}

/**
 * Moves the current clip or state to a time. By default (`sampleNow: false`), the pose is sampled in the next step or
 * presentation frame (even while paused); pass `sampleNow: true` to sample immediately on the same frame.
 * Clips that its `clips` tracks have started by then move with it. Passes no simulation events or sounds.
 */
export function seek(
  app: AnimationTarget,
  e: EntityId,
  seconds: number,
  { emitMarkers = false, sampleNow = false }: SeekOptions = {},
): void {
  animatorOf(app).seek(e, toTicks(seconds, app.stepDt, "seek"), emitMarkers, sampleNow);
}

/**
 * Subscribes to presentation animation markers emitted for `entity`. Automatically unsubscribes when `entity` is
 * destroyed and returns a manual disposer to unsubscribe earlier.
 */
export function onEntityMarker(
  app: AnimationTarget,
  entity: EntityId,
  handler: (marker: AnimationMarker) => void,
): () => void {
  return animatorOf(app).onEntityMarker(entity, handler);
}

/** Seconds into the current clip of a player; 0 if there is none. */
export function animationTime(app: AnimationTarget, e: EntityId): number {
  return app.world.read(e, AnimationPlayer, (p) => {
    if (p.depth === 0) return 0;
    const { length, loop } = libraryOf(app).clipOf(p.source.get(p.depth - 1));
    return (clipTimeAt(p.time.get(p.depth - 1), length, loop) / TICKS_PER_STEP) * app.stepDt;
  });
}

export interface OneShotOptions {
  readonly fadeIn?: number;
  readonly fadeOut?: number;
  /** Add changes relative to the first scalar keys or the model rest pose, e.g. recoil while running. */
  readonly additive?: boolean;
  /** Negative speeds start at the end and traverse in reverse. */
  readonly speed?: number;
  /** A whole number. Default: 0. */
  readonly priority?: number;
}

/**
 * Plays a clip on top of the entity's player or state machine, only on the fields the clip has tracks for, then
 * gives them back. Up to three play at once, e.g. recoil and a hit: additive ones add to all others, and where two
 * that cover have the same field, the one with the higher priority is shown, then the newer one. A clip that already
 * plays starts again. With three others playing, the lowest priority gives way, then the oldest; a new one that is
 * lower than all of them does not play.
 */
export function playOneShot(
  app: AnimationTarget,
  e: EntityId,
  clip: number,
  { fadeIn = 0, fadeOut = 0, additive = false, speed = 1, priority = 0 }: OneShotOptions = {},
): void {
  if (!(Number.isFinite(speed) && Math.abs(speed) >= 1 / TICKS_PER_STEP)) {
    throw new Error(
      `[animation] one-shot speed must advance at least one tick per step, got ${speed}`,
    );
  }
  const source = libraryOf(app).clipOf(clip);
  if (source.model?.rootMotion) animatorOf(app).models.checkClip(e, source);
  const shot = {
    clip,
    additive: additive ? 1 : 0,
    priority,
    speed,
    time: speed < 0 ? source.length : 0,
    elapsed: 0,
    left: -1,
    ended: 0,
    fadeIn: toFadeSteps(fadeIn, app.stepDt),
    fadeOut: toFadeSteps(fadeOut, app.stepDt),
  };
  const { world } = app;
  if (!world.has(e, AnimationOneShot)) world.add(e, AnimationOneShot);
  world.mutate(e, AnimationOneShot, (o) => startOneShot(o, shot));
  animatorOf(app).models.invalidateShots(e, clip);
}

/** Whether `playOneShot` started the clip on the entity and it has neither ended nor given way to another one. */
export function isOneShotPlaying(world: World, e: EntityId, clip: number): boolean {
  if (!world.has(e, AnimationOneShot)) return false;
  return world.read(e, AnimationOneShot, (o) => {
    for (let i = 0, n = oneShotCount(o); i < n; i++) {
      if (o.clip.get(i) === clip) return o.ended.get(i) === 0;
    }
    return false;
  });
}

/** Fades out early the one-shot that plays `clip`, or all of them; the way to end one that loops. */
export function stopOneShot(app: AnimationTarget, e: EntityId, clip?: number): void {
  if (!app.world.has(e, AnimationOneShot)) return;
  app.world.mutate(e, AnimationOneShot, (o) => {
    for (let i = 0, n = oneShotCount(o); i < n; i++) {
      if (clip !== undefined && o.clip.get(i) !== clip) continue;
      if (o.left.get(i) < 0) {
        o.left.set(i, o.fadeOut.get(i));
        animatorOf(app).models.invalidateShots(e);
      }
    }
  });
}

/** Numbers stay numbers; switches stay booleans; enums resolve to their literal union. */
type ParameterValue<V> = V extends number
  ? number
  : V extends "trigger"
    ? boolean
    : V extends boolean
      ? boolean
      : V extends EnumParamDef<infer TValues, any>
        ? TValues[number]
        : never;

export interface MachineParameters<P extends MachineParamsSchema> {
  /** Sets a number, boolean, or enum parameter. */
  set<K extends keyof P & string>(
    e: EntityId,
    name: P[K] extends "trigger" ? never : K,
    value: ParameterValue<P[K]>,
  ): void;
  get<K extends keyof P & string>(e: EntityId, name: K): ParameterValue<P[K]>;
  /** On for the next evaluation of the transitions only, whether or not one of them uses it. */
  trigger(
    e: EntityId,
    name: { [K in keyof P & string]: "trigger" extends P[K] ? K : never }[keyof P & string],
  ): void;
}

/** Access to the parameters of every entity that runs `machine`. Typed with a handle from `machine`, `defineMachine`, or `anim.machine`. */
export function machineParameters<P extends MachineParamsSchema>(
  app: AnimationTarget,
  machine: MachineHandle<P>,
): MachineParameters<P>;
export function machineParameters<P extends ParameterDocs>(
  app: AnimationTarget,
  machine: MachineHandle<P>,
): MachineParameters<P>;
export function machineParameters<P extends MachineParamsSchema>(
  app: AnimationTarget,
  machine: MachineHandle<P>,
): MachineParameters<P> {
  const animator = animatorOf(app);
  const { world } = app;
  const cols = world.readColumns(AnimationStateMachine);
  const mMachine = cols.machine;
  const mRunning = cols.running;
  const mParams = cols.parameters;
  let cachedRevision = -1;
  let cachedMachine: Machine | undefined;
  let paramIndices = new Map<string, number>();

  const currentMachine = (): Machine => {
    const library = libraryOf(app);
    if (cachedMachine !== undefined && cachedRevision === library.revision) return cachedMachine;
    const resolved = library.machineOf(machine);
    const indices = new Map<string, number>();
    for (let i = 0; i < resolved.parameterNames.length; i++) {
      indices.set(resolved.parameterNames[i]!, i);
    }
    cachedMachine = resolved;
    paramIndices = indices;
    cachedRevision = library.revision;
    return resolved;
  };

  /** Returns the value the parameter had, after storing `value` if there is one. */
  const access = (e: EntityId, name: string, value?: number): number => {
    const definition = currentMachine();
    const index = paramIndices.get(name) ?? -1;
    if (index < 0) throw new Error(`[animation] the state machine has no parameter "${name}"`);
    const row = world.indexOf(e, AnimationStateMachine);
    if (row >= 0) {
      if (mMachine[row] !== machine) {
        throw new Error(`[animation] entity ${e} runs another state machine`);
      }
      if (mRunning[row] === machine) {
        const at = row * MAX_PARAMETERS + index;
        const before = mParams[at]!;
        if (value !== undefined && !Object.is(value, before)) {
          world.col(AnimationStateMachine, "parameters")[at] = value;
          animator.models.parameterChanged(e, definition, index);
        }
        return before;
      }
    }
    return world.mutate(e, AnimationStateMachine, (m) => {
      if (m.machine !== machine) {
        throw new Error(`[animation] entity ${e} runs another state machine`);
      }
      animator.prepareMachine(m);
      animator.models.invalidateLayers(e);
      const before = m.parameters.get(index);
      if (value !== undefined) m.parameters.set(index, value);
      return before;
    });
  };
  return {
    set: (e, name, value) => {
      const { parameters, enumIndices } = currentMachine();
      const def = parameters[name];
      if (def === undefined) {
        throw new Error(`[animation] the state machine has no parameter "${name}"`);
      }
      if (typeof def === "object" && "enum" in def) {
        const idx = typeof value === "string" ? enumIndices.get(name)?.get(value) : undefined;
        if (idx === undefined) {
          throw new Error(
            `[animation] parameter "${name}" of entity ${e} expected one of [${def.enum.join(", ")}], got ${String(value)}`,
          );
        }
        access(e, name, idx);
        return;
      }
      const num = Number(value);
      if (currentMachine().layers?.some((layer) => layer.weight === name)) {
        if (typeof value !== "number" || !(value >= 0 && value <= 1))
          throw new Error(
            "[animation] actor " + e + " layer weight " + name + " must be in [0, 1]",
          );
        if (!("animator" in app) && !app.isStepping)
          throw new Error(
            "[animation] actor " + e + " layer weight " + name + " requires a fixed step",
          );
      }
      if (!Number.isFinite(num)) {
        throw new Error(
          `[animation] parameter "${name}" of entity ${e} cannot be ${String(value)}`,
        );
      }
      access(e, name, num);
    },
    get: (e, name) => {
      const value = access(e, name);
      const { parameters } = currentMachine();
      const def = parameters[name];
      if (typeof def === "object" && def !== null && "enum" in def) {
        return (def.enum[value] ?? def.enum[0]) as never;
      }
      return (typeof def === "number" ? value : value !== 0) as never;
    },
    trigger: (e, name) => void access(e, name, 1),
  };
}

/** Name of the state an entity is in, e.g. `air/jump`. */
export function currentState(app: AnimationTarget, e: EntityId): string {
  return app.world.mutate(e, AnimationStateMachine, (m) => {
    const machine = animatorOf(app).prepareMachine(m);
    return (machine.states[m.source.get(m.depth - 1)] as { name: string }).name;
  });
}

export interface EnterOptions {
  readonly fade?: number;
  readonly ease?: EaseName;
  /** Fades from what the fields hold now, see `PlayOptions.capture`. */
  readonly capture?: boolean;
}

function withState(
  app: AnimationTarget,
  e: EntityId,
  state: string,
  enter: (m: MachineCursor, machine: Machine, index: number) => void,
): void {
  const animator = animatorOf(app);
  app.world.mutate(e, AnimationStateMachine, (m) => {
    const machine = animator.prepareMachine(m);
    const index = machine.states.findIndex((s) => s.name === state);
    if (index < 0) throw new Error(`[animation] "${machine.name}" has no state "${state}"`);
    enter(m, machine, index);
  });
}

/** Enters a state without a transition, e.g. a cutscene pose. */
export function enterState(
  app: AnimationTarget,
  e: EntityId,
  state: string,
  { fade = 0, ease = "linear", capture = false }: EnterOptions = {},
): void {
  const start = { time: 0, fadeSteps: toFadeSteps(fade, app.stepDt), ease: easeId(ease), capture };
  withState(app, e, state, (m, machine, index) => {
    const animator = animatorOf(app);
    if (capture && start.fadeSteps) animator.beginCapture(e);
    animator.enterState(m, machine, index, start);
    animator.models.invalidateLayers(e, m.depth - 1);
  });
}

/**
 * Goes to a state by the shortest way through the transitions, with their crossfades. Their conditions do not count,
 * but `atEnd` and `after` do, so a sword is drawn before it is swung. A transition of higher priority that applies on
 * the way goes first and ends the journey. Where no way leads, the state is entered directly with `options`.
 */
export function travel(
  app: AnimationTarget,
  e: EntityId,
  state: string,
  options: EnterOptions = {},
): void {
  let found = false;
  withState(app, e, state, (m, machine, index) => {
    found = animatorOf(app).travel(m, machine, index);
  });
  if (!found) enterState(app, e, state, options);
}

/**
 * Tracks of a clip that would do nothing on this entity, because the part or its component does not exist.
 * Playing skips them, since parts may come and go; use this in tools and tests to find typing errors.
 */
export function missingTargets(app: AnimationTarget, e: EntityId, clip: number): string[] {
  const { world } = app;
  const parts = new PartFinder(
    world,
    (d) => world.has(d, AnimationPlayer) || world.has(d, AnimationStateMachine),
  );
  parts.begin(e);
  return libraryOf(app)
    .clipOf(clip)
    .tracks.flatMap(({ channel }) => {
      const target = parts.find(channel.part);
      return target !== undefined && animatorOf(app).outputOf(channel)?.has(target)
        ? []
        : [channel.path];
    });
}
