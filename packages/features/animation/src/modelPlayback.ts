import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import {
  defineComponent,
  defineRuntimeResource,
  eid,
  f64,
  fixedArray,
  i32,
  u8,
  u32,
  isNullEntity,
  shortString,
  With,
  type EntityId,
  type World,
} from "@takten/ecs";
import { Model3D, ModelAnimation3D, registerModelPoseSource3D } from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import { ChildOf, currentTransform3D, sampleTransform3D, Transform3D } from "@takten/transform";
import type { Clip } from "./clip";
import {
  AnimationCapture,
  AnimationLayerState3D,
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateMachine,
  MAX_LAYERS,
  type LayerView,
} from "./components";
import type { AnimationsApi } from "./library";
import type { LayerBlend } from "./layerPlan";
import type { Machine, Motion } from "./machine";
import { machineModel, sceneKey } from "./modelLibrary";
import type { ModelBindingData } from "./modelData";
import type { ModelControl3D } from "./modelIk";
import type { ModelContact3D, ResolvePartner } from "./modelContacts";
import {
  ModelPose,
  ModelPoseCapture,
  rootOf,
  type ModelContribution,
  type ModelInterval,
} from "./modelPose";
import { RootMotion3D } from "./modelRoot";
import type { LoopMode } from "./time";

/** The item's Transform3D is the offset from the socket. */
export const SocketAttachment3D = defineComponent(
  "SocketAttachment3D",
  {
    actor: eid(),
    socket: shortString(128),
  },
  { storage: "sparse", capacity: 256 },
);

/** A stopped player keeps its base pose while independent shots can still advance. */
export const ModelHold = defineComponent(
  "ModelHold",
  {
    depth: u8(0),
    clips: fixedArray(u32(0), MAX_LAYERS),
    ticks: fixedArray(i32(0), MAX_LAYERS),
    weights: fixedArray(f64(0), MAX_LAYERS),
    share: f64(1),
  },
  { storage: "sparse", capacity: 256 },
);

export type ModelControls = (world: World, entity: EntityId) => readonly ModelControl3D[];
export type ModelContacts = (world: World, entity: EntityId) => readonly ModelContact3D[];

const ModelPoseRestore = defineRuntimeResource("ModelPoseRestore", {
  afterRestore: (rebuild: () => void) => rebuild(),
});
const modelDrivers = [AnimationPlayer, AnimationStateMachine, AnimationOneShot, ModelHold] as const;

interface LayerFade {
  readonly source: number[];
  readonly time: number[];
  readonly weights: number[];
  readonly prior: number[];
}

interface Actor {
  status: "pending" | "solving" | "unconstrained" | "ready";
  readonly layers: ModelContribution[];
  fades?: LayerFade[];
  readonly intervals: Map<number, ModelInterval>;
  readonly available: ModelInterval[];
  readonly fixed: ModelPose;
  display: ModelPose | undefined;
  alpha: number;
  share: number;
  previousShare: number;
  controls: readonly ModelControl3D[];
  contacts: readonly ModelContact3D[];
  count: number;
}

function compatible(pose: ModelPose, binding: ModelBindingData): boolean {
  return pose.source === binding.source && sceneKey(pose.sceneData) === sceneKey(binding.scene);
}

/** Transition conditions and speeds affect the next advance, not the current motion sample. */
function samplesParameter(motion: Motion, index: number): boolean {
  if (motion.kind === "clip") return motion.at === index;
  if (motion.kind === "add")
    return (
      motion.weight === index ||
      samplesParameter(motion.base, index) ||
      samplesParameter(motion.delta, index)
    );
  if (!motion.fadeSteps && (motion.x === index || motion.y === index)) return true;
  return motion.motions.some((child) => samplesParameter(child, index));
}
const empty: readonly never[] = [];

export function validateModelOwner(
  app: App,
  world: World,
  entity: EntityId,
  binding: ModelBindingData,
) {
  const components = app.world === world ? app.components : app.presentationComponents;
  if (components.has(ModelAnimation3D.name) && world.has(entity, ModelAnimation3D)) {
    const owner = world.has(entity, AnimationStateMachine)
      ? "AnimationStateMachine"
      : world.has(entity, AnimationPlayer)
        ? "AnimationPlayer"
        : "AnimationOneShot";
    throw new Error(`[animation] entity ${entity}: ModelAnimation3D conflicts with ${owner}`);
  }
  if (!components.has(Model3D.name) || !world.has(entity, Model3D)) return;
  const model = world.get(entity, Model3D);
  if (
    (model.source && app.get(Assets).nameOf(model.source) !== binding.source) ||
    (model.scene && model.scene !== binding.scene.name)
  )
    throw new Error(
      `[animation] entity ${entity}: Model3D does not match ${binding.source} scene "${binding.scene.name}"`,
    );
}

export function releaseCapture(world: World, entity: EntityId) {
  if (world.has(entity, AnimationCapture)) world.remove(entity, AnimationCapture);
  if (world.has(entity, ModelPoseCapture)) world.remove(entity, ModelPoseCapture);
}

export class ModelPlayback {
  private readonly actors = new Map<EntityId, Actor>();
  private readonly edits = new Set<EntityId>();
  private readonly presentationInputs = new Map<EntityId, readonly ModelContact3D[]>();
  private machines = new WeakMap<Machine, ModelBindingData | null>();
  private readonly spatial: boolean;
  private readonly drivers;
  private readonly attachments;
  private restored = -1;
  private inputEpoch = -1;
  private inputRestore = -1;
  private epoch = -1;
  private revision = -1;
  private committedMutation = -1;
  private animatedMutation = -1;
  private installed = false;

  constructor(
    private readonly app: App,
    private readonly world: World,
    private readonly library: AnimationsApi,
    private readonly rebuild: (entity: EntityId) => void,
    private readonly controls?: ModelControls,
    private readonly contacts?: ModelContacts,
  ) {
    const components = app.world === world ? app.components : app.presentationComponents;
    this.spatial = components.has(Transform3D.name);
    this.drivers = modelDrivers.map((component) => world.query(With(component)));
    this.attachments = this.spatial ? world.query(With(SocketAttachment3D)) : undefined;
    if (world === app.world) {
      let committedRevision = -1;
      const commit = (reload: boolean) => {
        if (!library.hasModelClips) return;
        this.solveControls(reload || committedRevision !== library.revision ? "reload" : "commit");
        this.committedMutation = world.mutationEpoch;
        committedRevision = library.revision;
      };
      // Between steps a direct component write can replace a clock, and any Arena value
      // can feed a control or contact. A display read never advances this boundary.
      app.onBeforeStepInputs(() => {
        if (
          this.committedMutation !== world.mutationEpoch ||
          committedRevision !== library.revision
        )
          commit(true);
      });
      app.onAfterStep(() => commit(this.animatedMutation !== app.stepMutationEpoch));
      world.setResource(ModelPoseRestore, () => commit(true));
    }
    if (components.has(ModelAnimation3D.name))
      world.onAdd(ModelAnimation3D, (_, entity) => {
        if (world.has(entity, ModelHold)) {
          world.remove(entity, ModelHold);
          if (
            world.has(entity, AnimationPlayer) &&
            !world.getField(entity, AnimationPlayer, "clip")
          )
            releaseCapture(world, entity);
          this.clear(entity);
        }
      });
    if (this.spatial) world.onAdd(SocketAttachment3D, () => this.install());
  }

  get inputsChanged() {
    return (
      this.world === this.app.world &&
      this.library.hasModelClips &&
      this.committedMutation !== this.world.mutationEpoch
    );
  }

  setContacts(entity: EntityId, inputs: readonly ModelContact3D[]) {
    if (this.world === this.app.world || !this.world.isActive(entity))
      throw new Error(`[animation] contacts need an active presentation actor, got ${entity}`);
    if (!inputs.length && !this.presentationInputs.has(entity)) return;
    if (
      inputs.length &&
      !this.world.has(entity, AnimationStateMachine) &&
      !this.world.has(entity, AnimationPlayer) &&
      !this.world.has(entity, AnimationOneShot) &&
      !this.world.has(entity, ModelHold)
    )
      throw new Error(`[animation] entity ${entity}: contacts require an animation driver`);
    this.install();
    this.refresh();
    if (inputs.length) {
      this.presentationInputs.set(entity, inputs);
      this.inputEpoch = this.app.timelineEpoch;
      this.inputRestore = this.app.world.restoreCount;
    } else this.presentationInputs.delete(entity);
    const actor = this.actors.get(entity);
    if (actor) actor.status = "pending";
  }

  targets(): ReadonlySet<EntityId> {
    this.refresh();
    // A pose may already be evaluated, or need rebuilding from a restored or edited driver.
    const targets = new Set(this.actors.keys());
    for (const query of this.drivers) {
      query.forEachSlot((_, entity) => {
        targets.add(entity);
      });
    }
    this.attachments?.forEachSlot((_, entity) => targets.add(entity));
    return targets;
  }

  private refresh() {
    if (
      this.presentationInputs.size &&
      (this.inputEpoch !== this.app.timelineEpoch ||
        this.inputRestore !== this.app.world.restoreCount ||
        this.restored !== this.world.restoreCount)
    ) {
      this.presentationInputs.clear();
      for (const actor of this.actors.values()) actor.status = "pending";
    }
    if (this.restored === this.world.restoreCount && this.revision === this.library.revision)
      return;
    this.actors.clear();
    if (this.restored !== this.world.restoreCount) this.edits.clear();
    if (this.revision !== this.library.revision) this.machines = new WeakMap();
    this.restored = this.world.restoreCount;
    this.revision = this.library.revision;
  }

  beginStep() {
    this.install();
    this.refresh();
    this.epoch = this.app.timelineEpoch;
    for (const actor of this.actors.values()) {
      if (actor.fades) for (const fade of actor.fades) if (fade) fade.weights.length = 0;
      for (const interval of actor.intervals.values()) actor.available.push(interval);
      actor.intervals.clear();
      actor.alpha = 1;
      actor.previousShare = actor.share;
      for (const layer of actor.layers) {
        layer.previousWeight = layer.weight;
        layer.interval = undefined;
      }
    }
  }

  private install() {
    if (this.installed) return;
    this.installed = true;
    const { world } = this;
    if (this.spatial) registerModelPoseSource3D(world, this);
    const forget = (_: World, e: EntityId) => {
      this.presentationInputs.delete(e);
      this.edits.delete(e);
      this.actors.delete(e);
    };
    world.onDestroy(forget);
    const release = (w: World, e: EntityId) => {
      forget(w, e);
      if (w.has(e, ModelHold)) w.remove(e, ModelHold);
      releaseCapture(w, e);
      if (w.has(e, AnimationOneShot)) this.invalidateShots(e);
    };
    world.onRemove(AnimationPlayer, release);
    world.onRemove(AnimationStateMachine, release);
    world.onRemove(AnimationOneShot, (_, entity) => {
      // The last shot can expire after this step has already moved the base layers.
      if (
        world.has(entity, AnimationPlayer) ||
        world.has(entity, AnimationStateMachine) ||
        world.has(entity, ModelHold)
      ) {
        this.invalidateLayers(entity);
      } else forget(world, entity);
    });
    world.onRemove(ModelHold, (_, entity) => {
      if (
        !world.has(entity, AnimationPlayer) &&
        !world.has(entity, AnimationStateMachine) &&
        !world.has(entity, AnimationOneShot)
      )
        forget(world, entity);
    });
    this.app.onExecutionPhaseChange(() => {
      this.epoch = -1;
    });
    this.epoch = this.app.timelineEpoch;
  }

  private actor(entity: EntityId, binding: ModelBindingData): Actor {
    this.install();
    this.refresh();
    const old = this.actors.get(entity);
    if (old && compatible(old.fixed, binding)) return old;
    validateModelOwner(this.app, this.world, entity, binding);
    const actor: Actor = {
      status: "pending",
      fixed: new ModelPose(binding.source, binding.scene),
      layers: [],
      intervals: new Map(),
      available: [],
      share: 1,
      previousShare: 1,
      alpha: 1,
      controls: empty,
      contacts: empty,
      count: 0,
      display: undefined,
    };
    this.actors.set(entity, actor);
    return actor;
  }

  checkClip(entity: EntityId, clip: Clip) {
    if (!clip.model) return false;
    if (clip.model.rootMotion && this.world.has(entity, AnimationStateMachine)) {
      const handle = this.world.getField(entity, AnimationStateMachine, "machine");
      if (handle && this.library.machineOf(handle).layers?.length)
        throw new Error(
          "[animation] actor " +
            entity +
            " one-shot " +
            clip.name +
            ": only base may extract rootMotion",
        );
    }
    validateModelOwner(this.app, this.world, entity, clip.model);
    return !!clip.model.rootMotion;
  }

  modelOf(machine: Machine) {
    let model = this.machines.get(machine);
    if (model === undefined) {
      model = machineModel(machine, (handle) => this.library.clipOf(handle));
      this.machines.set(machine, model);
    }
    return model;
  }

  checkMachine(entity: EntityId, machine: Machine) {
    const model = this.modelOf(machine);
    if (model) validateModelOwner(this.app, this.world, entity, model);
    return !!model?.rootMotion;
  }

  move(
    entity: EntityId,
    slot: number,
    binding: ModelBindingData,
    length: number,
    loop: LoopMode,
    from: number,
    delta: number,
    weight: number,
    cover: boolean,
    previousWeight?: number,
  ) {
    const actor = this.actor(entity, binding);
    if (!actor.intervals.has(slot)) {
      const interval = actor.available.pop() ?? { length, loop, from, delta, previousWeight };
      interval.previousWeight = previousWeight;
      interval.from = from;
      interval.delta = delta;
      interval.length = length;
      interval.loop = loop;
      actor.intervals.set(slot, interval);
    }
    const policy = binding.rootMotion;
    if (!policy || !delta || !weight || !this.world.has(entity, RootMotion3D)) return;
    const moved = rootOf(binding).measure(length, loop, from, delta);
    const remain = cover ? 1 - weight : 1;
    this.world.mutate(entity, RootMotion3D, (out) => {
      const turns = policy.yaw && (policy.x || policy.z);
      if (policy.x || turns) out.x = remain * out.x + weight * moved.x;
      if (policy.y) out.y = remain * out.y + weight * moved.y;
      if (policy.z || turns) out.z = remain * out.z + weight * moved.z;
      if (policy.yaw) out.yaw = remain * out.yaw + weight * moved.yaw;
    });
  }

  /** Commands can arrive before gameplay reads the last committed socket. */
  private edited(entity: EntityId) {
    if (!this.library.hasModelClips) return;
    this.refresh();
    const actor = this.actors.get(entity);
    if (this.world === this.app.world) this.edits.add(entity);
    if (actor && (this.world !== this.app.world || !this.app.isStepping)) actor.count = 0;
    return actor;
  }

  begin(entity: EntityId) {
    this.refresh();
    const actor = this.actors.get(entity);
    if (!actor) return;
    actor.count = 0;
  }

  parameterChanged(entity: EntityId, machine: Machine, index: number, owner = entity) {
    if (!this.actors.has(entity)) return;
    const name = machine.parameterNames[index]!;
    if (typeof machine.parameters[name] !== "number") return;
    if (
      machine.layers?.some((layer) => layer.weight === name) ||
      this.world.read(owner, AnimationStateMachine, (stack) => {
        for (let i = 0; i < stack.depth; i++)
          if (samplesParameter(machine.states[stack.source.get(i)]!.motion, index)) return true;
        return false;
      })
    )
      this.invalidateLayers(entity);
  }

  /** Rebuild from the Arena on publication. Only a restarted clock loses its interval. */
  invalidateLayers(entity: EntityId, restartedSlot?: number) {
    const actor = this.edited(entity);
    if (!actor) return;
    if (restartedSlot !== undefined) {
      const fade = actor.fades?.[0];
      if (fade) fade.weights.length = 0;
      actor.intervals.delete(restartedSlot);
    }
  }

  /** A stack compacts as soon as a fade completes. Display still owns both ends. */
  retainFade(
    entity: EntityId,
    order: number,
    stack: LayerView,
    weights: number[],
    prior: number[],
  ) {
    const actor = this.actors.get(entity);
    if (!actor) return;
    const fades = (actor.fades ??= []);
    const fade = (fades[order] ??= { source: [], time: [], weights: [], prior: [] });
    fade.weights.length = stack.depth;
    for (let i = 0; i < stack.depth; i++) {
      fade.source[i] = stack.source.get(i);
      fade.time[i] = stack.time.get(i);
      fade.weights[i] = weights[i]!;
      fade.prior[i] = prior[i]!;
    }
  }

  fade(entity: EntityId, order: number, stack: LayerView, weights: number[]) {
    const fade = this.actors.get(entity)?.fades?.[order];
    if (!fade?.weights.length || !stack.depth) return;
    // Only the covered prefix may have disappeared. A replaced clock takes precedence.
    const offset = fade.weights.length - stack.depth;
    for (let i = 0; i < stack.depth; i++)
      if (
        fade.source[offset + i] !== stack.source.get(i) ||
        fade.time[offset + i] !== stack.time.get(i) ||
        fade.weights[offset + i] !== weights[i]
      )
        return;
    return fade;
  }

  invalidateShots(entity: EntityId, restartedClip?: number) {
    const actor = this.edited(entity);
    if (restartedClip !== undefined) actor?.intervals.delete(-restartedClip);
  }

  add(
    entity: EntityId,
    clip: Clip,
    ticks: number,
    weight: number,
    mode: ModelContribution["mode"],
    slot?: number,
    previousWeight?: number,
    group?: LayerBlend,
    influence = 1,
  ) {
    const { model } = clip;
    if (!model) return;
    const previous = this.actors.get(entity);
    if (previous?.count && !compatible(previous.fixed, model))
      throw new Error(
        `[animation] entity ${entity} cannot mix ${previous.fixed.source} with ${clip.name} from ${model.source}`,
      );
    const actor = this.actor(entity, model);
    const interval = slot === undefined ? undefined : actor.intervals.get(slot);
    const prior = previousWeight ?? interval?.previousWeight;
    if (weight === 0 && !prior && mode === "mix") return;
    const index = actor.count++;
    const layer = (actor.layers[index] ??= { binding: model, phase: 0, weight, mode, interval });
    layer.group = group;
    layer.influence = influence;
    layer.binding = model;
    layer.phase = ticks / clip.length;
    layer.weight = weight;
    layer.previousWeight = prior;
    layer.mode = mode;
    layer.interval = interval?.delta ? interval : undefined;
  }

  finish(
    entity: EntityId,
    share: number,
    previousShare: number,
    mode: "step" | "seek" | "rebuild",
  ) {
    // Only the animation pass consumes commands. Display reads can preview the same layers.
    if (mode === "step") this.edits.delete(entity);
    const actor = this.actors.get(entity);
    if (!actor) return;
    if (!actor.count) {
      this.actors.delete(entity);
      return;
    }
    actor.layers.length = actor.count;
    actor.alpha = 1;
    if (mode !== "rebuild" || actor.share !== share) actor.previousShare = previousShare;
    actor.share = share;
    actor.status = "pending";
    if (mode === "seek") this.evaluate(entity, actor);
  }

  /** Targets may move while the playhead holds, or refer to a later actor's socket. */
  solveControls(phase: "animate" | "commit" | "reload" = "animate") {
    this.refresh();
    if (phase === "reload") for (const query of this.drivers) query.forEachSlot(this.reloadDriver);
    // Freeze the layer clocks before the next command, even when nobody draws this actor.
    // The animation pass already consumed edits for every actor it posed.
    for (const entity of this.edits) if (this.world.isActive(entity)) this.rebuild(entity);
    this.edits.clear();
    if (phase === "animate") this.animatedMutation = this.world.mutationEpoch;
    if (!this.controls && !this.contacts && !this.presentationInputs.size) return;
    for (const [entity, actor] of this.actors)
      if (
        actor.count &&
        (this.controls || this.contacts || this.presentationInputs.has(entity)) &&
        this.world.isActive(entity)
      )
        actor.status = "pending";
    // In-step reads can sample the pending layers. Commit resolves inputs after the tick advances.
    if (this.world === this.app.world && phase === "animate") return;
    for (const [entity, actor] of this.actors)
      if (actor.status === "pending" && actor.count && this.world.isActive(entity))
        this.evaluate(entity, actor, true);
  }

  private readonly reloadDriver = (_: number, entity: EntityId) => {
    if (!this.world.has(entity, AnimationLayerState3D)) this.edits.add(entity);
  };

  private evaluate(entity: EntityId, actor: Actor, controlsOnly = false) {
    const needsInputs = actor.status === "pending";
    actor.status = "solving";
    actor.alpha = 1;
    if (needsInputs) {
      if (this.controls) actor.controls = this.controls(this.world, entity);
      actor.contacts =
        this.contacts?.(this.world, entity) ?? this.presentationInputs.get(entity) ?? empty;
    }
    if (controlsOnly && !actor.controls.length && !actor.contacts.length) {
      actor.status = "unconstrained";
      return;
    }
    actor.fixed.evaluate(
      actor.layers,
      1,
      actor.controls,
      this.world,
      entity,
      actor.share,
      actor.contacts,
      actor.contacts.length ? this.partner(entity) : undefined,
    );
    actor.status = "ready";
  }

  private contactTransform(entity: EntityId, alpha?: number) {
    const attached = this.attachment(entity, alpha);
    if (attached === null)
      throw new Error(`[animation] contact actor ${entity} has an inactive socket attachment`);
    return attached ?? this.transform(entity, alpha);
  }

  private partner(entity: EntityId, alpha?: number): ResolvePartner {
    return (other, joint, offset) => {
      const { world } = this;
      if (other.world !== world)
        throw new Error(
          `[animation] contact ${entity}: partner ${other.entity} belongs to another World`,
        );
      if (!world.isActive(other.entity))
        throw new Error(`[animation] contact ${entity}: partner ${other.entity} is inactive`);
      const node = this.sample(other.entity, alpha)?.byId.get(joint);
      if (!node)
        throw new Error(
          `[animation] contact ${entity}: partner ${other.entity} has no sampled joint "${joint}"`,
        );
      const point = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, node.global, offset);
      if (this.spatial && world.has(other.entity, Transform3D))
        affine3D.transformPoint(point, this.contactTransform(other.entity, alpha), point);
      if (this.spatial && world.has(entity, Transform3D)) {
        const model = this.contactTransform(entity, alpha);
        affine3D.transformPoint(point, affine3D.invert(model, model), point);
      }
      return point;
    };
  }

  sample(entity: EntityId, alpha = 1): ModelPose | undefined {
    const { world, app } = this;
    if (!this.library.hasModelClips || !world.isActive(entity)) return undefined;
    this.refresh();
    if (!this.actors.get(entity)?.count) {
      if (
        !world.has(entity, AnimationPlayer) &&
        !world.has(entity, AnimationStateMachine) &&
        !world.has(entity, AnimationOneShot) &&
        !world.has(entity, ModelHold)
      )
        return undefined;
      this.rebuild(entity);
    }
    const actor = this.actors.get(entity);
    if (!actor) return undefined;
    if (actor.status === "solving")
      throw new Error(`[animation] entity ${entity} has a cyclic model control target`);
    if (
      actor.status === "pending" &&
      (this.controls || this.contacts || this.presentationInputs.size)
    )
      this.evaluate(entity, actor);
    if (
      alpha === 1 ||
      app.world !== world ||
      app.executionPhase !== "playing" ||
      this.epoch !== app.timelineEpoch ||
      (!actor.contacts.length &&
        !actor.intervals.size &&
        actor.previousShare === actor.share &&
        !actor.layers.some(
          (layer) => layer.previousWeight !== undefined && layer.previousWeight !== layer.weight,
        ))
    ) {
      if (actor.status !== "ready") this.evaluate(entity, actor);
      return actor.fixed;
    }
    if (actor.alpha !== alpha) {
      const display = (actor.display ??= new ModelPose(actor.fixed.source, actor.fixed.sceneData));
      const share = actor.previousShare + (actor.share - actor.previousShare) * alpha;
      const status = actor.status;
      actor.status = "solving";
      display.evaluate(
        actor.layers,
        alpha,
        actor.controls,
        world,
        entity,
        share,
        actor.contacts,
        actor.contacts.length ? this.partner(entity, alpha) : undefined,
      );
      actor.status = status;
      actor.alpha = alpha;
    }
    return actor.display;
  }

  clear(entity: EntityId) {
    this.actors.delete(entity);
    this.edited(entity);
  }

  socket(entity: EntityId, id: string, alpha?: number): Affine3D | undefined {
    const pose = this.sample(entity, alpha);
    const local = pose?.sockets.get(id);
    if (!local) return undefined;
    if (!this.spatial || !this.world.has(entity, Transform3D)) return { ...local };
    const actor = this.attachment(entity, alpha);
    if (actor === null) return undefined;
    const transform = actor ?? this.transform(entity, alpha);
    return affine3D.multiply(transform, transform, local);
  }

  private transform(entity: EntityId, alpha: number | undefined) {
    // Presentation sockets are consumed before globals propagate. Only simulation interpolates.
    return alpha === undefined || this.world !== this.app.world
      ? currentTransform3D(this.world, entity)
      : sampleTransform3D(this.world, entity, alpha);
  }

  validateAttachment(item: EntityId, actor: EntityId, socket: string) {
    if (!this.spatial || !this.world.has(item, Transform3D) || !this.world.has(actor, Transform3D))
      throw new Error(
        `[animation] socket attachment ${item} and actor ${actor} require Transform3D`,
      );
    if (!this.resolveAttachment(item, undefined, { actor, socket }))
      throw new Error(
        `[animation] socket attachment ${item}: actor ${actor} has no active socket "${socket}"`,
      );
  }

  attachment(entity: EntityId, alpha?: number): Affine3D | null | undefined {
    const { world } = this;
    if (!world.has(entity, SocketAttachment3D)) return undefined;
    if (!this.spatial || !world.isActive(entity) || !world.has(entity, Transform3D)) return null;
    return this.resolveAttachment(entity, alpha);
  }

  private resolveAttachment(
    entity: EntityId,
    alpha?: number,
    proposed?: { actor: EntityId; socket: string },
  ) {
    const { world } = this;
    const visited = new Set<EntityId>();
    let item = entity;
    const result = this.transform(item, alpha);
    while (proposed || world.has(item, SocketAttachment3D)) {
      visited.add(item);
      for (
        let at = world.getTarget(item, ChildOf);
        !isNullEntity(at);
        at = world.getTarget(at, ChildOf)
      ) {
        if (world.has(at, Transform3D))
          throw new Error(`[animation] socket attachment ${item} already has spatial parent ${at}`);
      }
      const { actor, socket } = proposed ?? world.get(item, SocketAttachment3D);
      proposed = undefined;
      if (!world.isActive(actor) || !world.has(actor, Transform3D)) return null;
      for (let at = actor; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
        if (visited.has(at))
          throw new Error(`[animation] cyclic socket hierarchy ${item} → ${actor}`);
      }
      const local = this.sample(actor, alpha)?.sockets.get(socket);
      if (!local) return null;
      affine3D.multiply(result, local, result);
      affine3D.multiply(result, this.transform(actor, alpha), result);
      item = actor;
    }
    return result;
  }
}
