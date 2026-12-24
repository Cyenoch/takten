import { isNullEntity, Read, type EntityId, type World } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { Model3D, ModelAnimation3D, sampleModelAnimation3D } from "@takten/graphics3d";
import { mat2d, v2, type Affine3D } from "@takten/math";
import { CharacterMotor3D, Physics3D } from "@takten/physics3d";
import { CharacterController2D, CharacterMotor2D } from "@takten/physics2d";
import { Render, type DebugDraw, type DebugLayer, type DebugRow } from "@takten/render";
import { ChildOf, GlobalTransform2D } from "@takten/transform";

import { CharacterRoot } from "./characterRoot";
import { AnimatorContract, modelSocketOf } from "./api";
import type { Clip } from "./clip";
import {
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateMachine,
  type LayerView,
} from "./components";
import { IkChain2D } from "./ik";
import { JiggleBone2D } from "./jiggle";
import { captureShare, layerWeights } from "./layers";
import { Animations } from "./library";
import { Leaves, lengthOfMotion, loopModeOfState, type State } from "./machine";
import { ModelHold, SocketAttachment3D } from "./modelPlayback";
import { RootMotion3D, type ModelDisplacement } from "./modelRoot";
import { oneShotCount } from "./oneShots";
import { isPhysical } from "./physicalBone";
import { Bone2D } from "./skeleton";
import { clipTimeAt, TICKS_PER_STEP } from "./time";

export interface ClipReport {
  readonly clip: string;
  /** Share of it in the pose, 0 to 1. Additive clips are not part of the sum. */
  readonly weight: number;
  readonly additive: boolean;
  readonly model?: {
    readonly source: string;
    readonly scene: string;
    readonly clip: string;
    readonly time: number;
    readonly duration: number;
    readonly mask?: readonly string[];
  };
}

function modelClip(clip: Clip, ticks: number): Pick<ClipReport, "model"> {
  if (!clip.model) return {};
  const { source, scene, take, mask } = clip.model;
  const selected = mask && new Set(mask);
  return {
    model: {
      source,
      scene: scene.name,
      clip: take.name,
      time: (ticks / clip.length) * take.duration,
      duration: take.duration,
      ...(selected && {
        mask: scene.nodes.filter((node) => selected.has(node.index)).map((node) => node.id),
      }),
    },
  };
}

export interface LayerReport {
  /** "" in an `AnimationPlayer`. */
  readonly parallel?: string;
  readonly generation?: number;
  readonly state: string;
  readonly weight: number;
  /** Seconds. Clips of different lengths that are mixed share a round of their average length. */
  readonly time: number;
  readonly length: number;
  readonly clips: readonly ClipReport[];
}

export interface OneShotReport extends ClipReport {
  readonly priority: number;
  readonly time: number;
  readonly length: number;
}

export interface AnimationReport {
  /** Raw playback tick of the newest active layer, before ping-pong reflection. */
  readonly tick?: number;
  /** Dominant clip of the newest layer and any independently playing one-shots. */
  readonly eventOwners: readonly string[];
  /** Eligible source edges in priority order. Inspecting a machine never invokes game predicates. */
  readonly nextTransitions: readonly string[];
  readonly model?: {
    readonly source: string;
    readonly scene: string;
    readonly sampledChannels: number;
    readonly sockets: Readonly<Record<string, Readonly<Affine3D>>>;
    readonly rootMotion?: ModelDisplacement;
  };
  /** "" for an `AnimationPlayer`, and without a machine. */
  readonly machine: string;
  readonly playing: boolean;
  readonly speed: number;
  /** Newest last: its state or clip is the current one. Empty before the first step and while the machine loads. */
  readonly layers: readonly LayerReport[];
  readonly parameters: Readonly<Record<string, number | boolean | string>>;
  /** Id of the transition that led to the current state; undefined if it was entered without one. */
  readonly transition: string | undefined;
  /** Where `travel` is on its way to. */
  readonly destination: string | undefined;
  /** In the order they are applied. */
  readonly oneShots: readonly OneShotReport[];
}

/**
 * What an entity plays now, and why; undefined if nothing is animated. Only reads, so it can be called between any two
 * steps. Not for game logic: it allocates.
 */
export function inspectAnimation(app: App, e: EntityId): AnimationReport | undefined {
  return inspectPlayback(app, app.world, e, true);
}

function inspectPlayback(
  app: App,
  world: World,
  e: EntityId,
  includePose: boolean,
): AnimationReport | undefined {
  const library = app.get(Animations);
  const clipOf = (handle: number) => library.clipOf(handle);
  const seconds = (ticks: number) => (ticks / TICKS_PER_STEP) * app.stepDt;

  const layersOf = (l: LayerView, report: (i: number, weight: number) => LayerReport) =>
    layerWeights(l, []).map((weight, i) => report(i, weight));

  const eventOwners: string[] = [];
  const nextTransitions: string[] = [];
  const animators = app.get(AnimatorContract);
  const animator = world === app.world ? animators.simulation : animators.presentation;
  if (!animator) return;
  const pose = includePose && library.hasModelClips ? animator.models.sample(e) : undefined;
  const details = {
    eventOwners,
    nextTransitions,
    ...(pose && {
      model: {
        source: pose.source,
        scene: pose.scene,
        sampledChannels: pose.sampledChannels,
        sockets: Object.fromEntries(
          Array.from(pose.sockets, ([id, matrix]) => [id, { ...matrix }]),
        ),
        ...(world.has(e, RootMotion3D) && { rootMotion: world.get(e, RootMotion3D) }),
      },
    }),
  };

  const oneShots = world.has(e, AnimationOneShot)
    ? world.read(e, AnimationOneShot, (o) =>
        Array.from({ length: oneShotCount(o) }, (_, i): OneShotReport => {
          const clip = clipOf(o.clip.get(i));
          const { name, length, loop } = clip;
          const ticks = clipTimeAt(o.time.get(i), length, loop);
          if (o.left.get(i) < 0 && o.ended.get(i) === 0) eventOwners.push(name);
          return {
            clip: name,
            weight: animator.oneShotWeight(e, o, i, clip),
            additive: o.additive.get(i) === 1,
            priority: o.priority.get(i),
            time: seconds(ticks),
            length: seconds(length),
            ...modelClip(clip, ticks),
          };
        }),
      )
    : [];

  if (world.has(e, AnimationPlayer)) {
    return world.read(e, AnimationPlayer, (p) => ({
      ...details,
      ...(p.depth && { tick: p.time.get(p.depth - 1) }),
      machine: "",
      playing: p.playing,
      speed: p.speed,
      layers: layersOf(p, (i, weight) => {
        const clip = clipOf(p.source.get(i));
        const { name, length, loop } = clip;
        const ticks = clipTimeAt(p.time.get(i), length, loop);
        const time = seconds(ticks);
        const clips = [{ clip: name, weight: 1, additive: false, ...modelClip(clip, ticks) }];
        if (i === p.depth - 1) eventOwners.unshift(name);
        return { state: "", weight, time, length: seconds(length), clips };
      }),
      parameters: {},
      transition: undefined,
      destination: undefined,
      oneShots,
    }));
  }
  if (world.has(e, AnimationStateMachine)) {
    return world.read(e, AnimationStateMachine, (m) => {
      const machine = m.machine === 0 ? undefined : library.peekMachine(m.machine);
      const name = m.machine === 0 ? "" : app.get(Assets).nameOf(m.machine);
      const { playing, speed } = m;
      const about = { ...details, machine: name, playing, speed, oneShots };
      // It has not started yet, so the rest of the component belongs to another machine or to none.
      if (!machine || m.running !== m.machine) {
        const parameters = Object.fromEntries(
          Object.entries(machine?.parameters ?? {}).map(([k, v]) => [
            k,
            v === "trigger"
              ? false
              : typeof v === "object" && v !== null && "enum" in v
                ? (v.default ?? v.enum[0])
                : v,
          ]),
        );
        return { ...about, layers: [], parameters, transition: undefined, destination: undefined };
      }
      const leaves = new Leaves(clipOf, app.stepDt);
      const parallel = (animator.parallel.of(e) ?? []).flatMap((b) => {
        const report = inspectPlayback(app, world, b.slot, false);
        if (!report) return [];
        const weight = animator.parallel.weight(b);
        if (weight && b.plan.source.events === "active") eventOwners.push(...report.eventOwners);
        return report.layers.map((layer) => ({
          ...layer,
          parallel: b.plan.source.id,
          generation: b.generation,
          weight: layer.weight * weight,
          clips: layer.clips.map((clip) => ({
            ...clip,
            additive: clip.additive || b.plan.source.mode === "additive",
          })),
        }));
      });
      return {
        ...about,
        ...(m.depth && { tick: m.time.get(m.depth - 1) }),
        layers: [
          ...layersOf(m, (i, weight) => {
            const state = machine.states[m.source.get(i)] as State;
            const { name, motion } = state;
            const { clips, weights, additive } = leaves.collect(motion, m.parameters, m.fading);
            if (i === m.depth - 1) {
              const owner = leaves.main();
              if (leaves.fixed[owner]! < 0) eventOwners.unshift(clips[owner]!.name);
              for (const edge of machine.states[m.source.get(i)]!.transitions)
                nextTransitions.push(machine.transitionIds[edge.index]!);
            }
            const length = leaves.length();
            const round = lengthOfMotion(motion, clipOf);
            const time = clipTimeAt(m.time.get(i), round, loopModeOfState(machine, state, clipOf));
            return {
              state: name,
              weight,
              time: seconds((time / round) * length),
              length: seconds(length),
              clips: clips.map((clip, k) => ({
                clip: clip.name,
                weight: weights[k] as number,
                additive: additive[k] as boolean,
                ...modelClip(
                  clip,
                  leaves.fixed[k]! >= 0 ? leaves.fixed[k]! : (time * clip.length) / round,
                ),
              })),
            };
          }),
          ...parallel,
        ],
        parameters: Object.fromEntries(
          machine.parameterNames.map((name, i) => {
            const value = m.parameters.get(i);
            const def = machine.parameters[name];
            if (typeof def === "object" && def !== null && "enum" in def) {
              return [name, def.enum[value] ?? def.enum[0]];
            }
            return [name, typeof def === "number" ? value : value !== 0];
          }),
        ),
        transition: machine.transitionIds[m.taken - 1],
        destination: machine.states[m.destination - 1]?.name,
      };
    });
  }
  if (oneShots.length === 0) return undefined;
  const nothing = { layers: [], parameters: {}, transition: undefined, destination: undefined };
  return { ...details, machine: "", playing: true, speed: 1, ...nothing, oneShots };
}

/** Current contributions at the completed step, using the same playback clocks as the renderer. */
export function inspectModelLayers(app: App, world: World, entity: EntityId, source: string) {
  const components = world === app.world ? app.components : app.presentationComponents;
  if (components.has(ModelAnimation3D.name) && world.has(entity, ModelAnimation3D)) {
    if (!world.has(entity, Model3D)) return [];
    const model = world.get(entity, Model3D);
    if (!model.source || app.get(Assets).nameOf(model.source) !== source) return [];
    const spatial = app.tryGet(Render)?.spatial;
    const descriptor = spatial && spatial.kind !== "disabled" && spatial.model(model.source);
    if (!descriptor) throw new Error(`[motion.inspect] ${source} has no loaded model descriptor`);
    const pose = sampleModelAnimation3D(
      app,
      world,
      entity,
      1,
      (name) => descriptor.clips.find((clip) => clip.name === name)?.duration,
    );
    if (!pose) return [];
    const playback = world.get(entity, ModelAnimation3D);
    return (["clip", "clip2"] as const).flatMap((field) => {
      const second = field === "clip2";
      const weight = second ? pose.weight : 1 - pose.weight;
      if (!pose[field] || !weight) return [];
      return [
        {
          component: ModelAnimation3D.name,
          source,
          scene: model.scene || descriptor.defaultScene,
          clip: pose[field],
          field,
          weight,
          time: second ? pose.seconds2 : pose.seconds,
          playing: second ? playback.playing2 : playback.playing,
          speed: second ? playback.speed2 : playback.speed,
          mode: "mix",
        },
      ];
    });
  }
  const library = app.tryGet(Animations);
  if (!library?.hasModelClips) return [];
  const held = world.has(entity, ModelHold);
  const player = world.has(entity, AnimationPlayer);
  const machine = world.has(entity, AnimationStateMachine);
  if (!held && !player && !machine && !world.has(entity, AnimationOneShot)) return [];
  const report = inspectPlayback(app, world, entity, false);
  const rows = [];
  let share = 1;
  if (held) {
    world.read(entity, ModelHold, (hold) => {
      share = hold.share;
      for (let i = 0; i < hold.depth; i++) {
        const clip = library.clipOf(hold.clips.get(i));
        const model = modelClip(clip, clipTimeAt(hold.ticks.get(i), clip.length, clip.loop)).model;
        if (model?.source === source && hold.weights.get(i))
          rows.push({
            ...model,
            component: ModelHold.name,
            gameClip: clip.name,
            mode: "mix",
            weight: hold.weights.get(i),
            playing: false,
            share,
          });
      }
    });
  } else if (report) {
    if (player) share = world.read(entity, AnimationPlayer, captureShare);
    else if (machine) share = world.read(entity, AnimationStateMachine, captureShare);
    const additive = [];
    for (const layer of report.layers) {
      for (const child of layer.clips) {
        const weight = layer.weight * child.weight;
        if (!weight || child.model?.source !== source) continue;
        const contribution = {
          ...child.model,
          component: player ? AnimationPlayer.name : AnimationStateMachine.name,
          gameClip: child.clip,
          ...(layer.parallel && { layer: layer.parallel, generation: layer.generation }),
          playing: report.playing,
          controllerSpeed: report.speed,
          ...(report.machine && {
            machine: report.machine,
            state: layer.state,
            ...(report.transition && { transition: report.transition }),
          }),
          weight,
          share,
          mode: child.additive ? "add" : "mix",
          layerWeight: layer.weight,
          clipWeight: child.weight,
          layerTime: layer.time,
        };
        if (child.additive) additive.push(contribution);
        else rows.push(contribution);
      }
    }
    rows.push(...additive);
  }
  for (const shot of report?.oneShots ?? []) {
    if (!shot.weight || shot.model?.source !== source) continue;
    rows.push({
      ...shot.model,
      component: AnimationOneShot.name,
      gameClip: shot.clip,
      weight: shot.weight,
      share,
      mode: shot.additive ? "add" : "cover",
      priority: shot.priority,
    });
  }
  return rows;
}

const percent = (weight: number) => `${Math.round(weight * 100)}%`;
const progress = (r: { readonly time: number; readonly length: number }) =>
  `${r.time.toFixed(2)} / ${r.length.toFixed(2)} s`;
const addition = ({ additive }: ClipReport) => (additive ? "  added" : "");

function axes(m: Readonly<Affine3D>) {
  const xyz = (x: number, y: number, z: number) =>
    [x, y, z].map((value) => +value.toFixed(3)).join(", ");
  return `${xyz(m.m03, m.m13, m.m23)}  X(${xyz(m.m00, m.m10, m.m20)}) Y(${xyz(m.m01, m.m11, m.m21)}) Z(${xyz(m.m02, m.m12, m.m22)})`;
}

function rowsOf(app: App, entity: EntityId, report: AnimationReport): DebugRow[] {
  const rows: DebugRow[] = [];
  const current = report.layers.at(-1);
  if (report.machine !== "") rows.push({ name: report.machine, value: current?.state ?? "" });
  if (!report.playing) rows.push({ name: "paused", value: "", state: "busy" });
  for (const layer of [...report.layers].reverse()) {
    const [only] = layer.clips;
    const name = layer.state || (only?.clip ?? "");
    rows.push({ name, value: `${percent(layer.weight)}  ${progress(layer)}`, depth: 1 });
    if (layer.state === "") continue;
    for (const clip of layer.clips) {
      rows.push({ name: clip.clip, value: percent(clip.weight) + addition(clip), depth: 2 });
    }
  }
  if (report.tick !== undefined) rows.push({ name: "tick", value: String(report.tick) });
  if (report.eventOwners.length)
    rows.push({ name: "events", value: report.eventOwners.join(", ") });
  if (report.nextTransitions.length)
    rows.push({ name: "outgoing transitions", value: report.nextTransitions.join(", ") });
  if (report.model) {
    rows.push({ name: report.model.source, value: report.model.scene });
    for (const id of Object.keys(report.model.sockets))
      rows.push({ name: id, value: axes(modelSocketOf(app, entity, id)), depth: 1 });
    const delta = report.model.rootMotion;
    if (delta)
      rows.push({
        name: "requested motion",
        value: `${delta.x}, ${delta.y}, ${delta.z}  yaw ${delta.yaw}`,
      });
  }
  if (report.transition !== undefined) {
    rows.push({ name: "last transition", value: report.transition });
  }
  if (report.destination !== undefined) {
    rows.push({ name: "travels to", value: report.destination, state: "busy" });
  }
  for (const [name, value] of Object.entries(report.parameters)) {
    const text =
      typeof value === "number"
        ? String(+value.toFixed(3))
        : typeof value === "string"
          ? value
          : value
            ? "on"
            : "off";
    rows.push({ name, value: text });
  }
  for (const shot of report.oneShots) {
    const value = `${percent(shot.weight)}  ${progress(shot)}  priority ${shot.priority}${addition(shot)}`;
    rows.push({ name: shot.clip, value });
  }
  return rows;
}

/** What animates the entity: itself or the closest one above it, since picking finds parts. */
function animatedFrom(world: World, entity: EntityId): EntityId | undefined {
  for (let e = entity; !isNullEntity(e); e = world.getTarget(e, ChildOf)) {
    if (world.has(e, AnimationPlayer) || world.has(e, AnimationStateMachine)) return e;
  }
  return world.has(entity, AnimationOneShot) ? entity : undefined;
}

function characterRows(app: App, actor: EntityId): DebugRow[] {
  const { world, components } = app;
  const body =
    components.has(CharacterRoot.name) && world.has(actor, CharacterRoot)
      ? world.getField(actor, CharacterRoot, "body")
      : actor;
  if (!world.isAlive(body)) return [];
  const rows: DebugRow[] = [];
  const vector = (name: string, ...values: number[]) => {
    rows.push({ name, value: values.map((value) => +value.toFixed(5)).join(", ") });
  };
  const owner = (motor: {
    step: number;
    owner: number;
    generation: number;
    phase: string;
    gait: number;
  }) => {
    rows.push({
      name: "motor",
      value: `step ${motor.step}  ${motor.phase}  owner ${motor.owner} / ${motor.generation}`,
    });
    vector("gait", motor.gait);
  };
  if (components.has(CharacterMotor3D.name) && world.has(body, CharacterMotor3D)) {
    const motor = world.get(body, CharacterMotor3D);
    const result = app.get(Physics3D).character(body);
    if (!result) return [];
    owner(motor);
    vector("world root", motor.rootX, motor.rootY, motor.rootZ);
    vector("root yaw", motor.rootYaw);
    for (const name of [
      "pending",
      "velocityDelta",
      "displacement",
      "requestedCarry",
      "carry",
      "achieved",
    ] as const) {
      const { x, y, z } = result[name];
      vector(name, x, y, z);
    }
    if (result.grounded) {
      rows.push({ name: "support", value: `${result.support} / body ${result.supportBody}` });
      const { x, y, z } = result.supportPoint;
      vector("support point", x, y, z);
    }
    for (const normal of result.normals) vector("normal", normal.x, normal.y, normal.z);
  } else if (components.has(CharacterMotor2D.name) && world.has(body, CharacterMotor2D)) {
    const motor = world.get(body, CharacterMotor2D);
    const controller = world.get(body, CharacterController2D);
    owner(motor);
    vector("world root", motor.rootX, motor.rootY);
    vector("pending", motor.pendingX, motor.pendingY);
    vector("requested", motor.requestedX, motor.requestedY);
    vector("requestedCarry", motor.requestedCarryX, motor.requestedCarryY);
    vector("carry", motor.carryX, motor.carryY);
    vector("belt", motor.beltX, motor.beltY);
    vector("correction", motor.correctionX, motor.correctionY);
    vector("achieved", motor.achievedX, motor.achievedY);
    if (controller.grounded) rows.push({ name: "support", value: String(controller.ground) });
    if (motor.normalX || motor.normalY) vector("normal", motor.normalX, motor.normalY);
  }
  return rows;
}

const BONE = 0xffffff;
const JIGGLES = 0x5fe08c;
const FALLS = 0xffc46b;
const GOAL = 0xff7ad9;

function drawBones(world: World): (out: DebugDraw) => void {
  const bones = world.query(Read(Bone2D), Read(GlobalTransform2D));
  const [bone, at] = bones.cursors;
  const chains = world.query(Read(IkChain2D));
  const [chain] = chains.cursors;
  const end = v2.vec2();
  return (out) => {
    for (let i = 0, n = bones.count(); i < n; i++) {
      const e = bones.seek(i);
      const color = isPhysical(world, e) ? FALLS : world.has(e, JiggleBone2D) ? JIGGLES : BONE;
      mat2d.transformPoint(end, at, bone.length, 0);
      out.circle(at.tx, at.ty, 2, { color, fill: true });
      out.line(at.tx, at.ty, end.x, end.y, { color });
    }
    for (let i = 0, n = chains.count(); i < n; i++) {
      chains.seek(i);
      if (!world.has(chain.target, GlobalTransform2D)) continue;
      const { tx, ty } = world.get(chain.target, GlobalTransform2D);
      out.circle(tx, ty, 4, { color: GOAL });
    }
  };
}

/**
 * About a picked entity, or the animated one it is a part of: states and clips with their weights, parameters, the
 * last transition and one-shots. In the world: bones (green: jiggle, orange: moved by physics) and the targets of
 * inverse kinematics.
 */
export const animationDebug: DebugLayer = {
  name: "animation",
  create(app) {
    const animatedGame = app.tryGet(Animations);
    if (
      !animatedGame &&
      !app.components.has(CharacterMotor2D.name) &&
      !app.components.has(CharacterMotor3D.name)
    )
      return undefined;
    return {
      ...(animatedGame && { draw: drawBones(app.world) }),
      describe(entity) {
        const animated = animatedGame ? animatedFrom(app.world, entity) : undefined;
        const rows: DebugRow[] = [];
        if (animated !== undefined) {
          const report = inspectAnimation(app, animated);
          if (report) rows.push(...rowsOf(app, animated, report));
        }
        rows.push(...characterRows(app, animated ?? entity));
        if (animatedGame && app.world.has(entity, SocketAttachment3D)) {
          const { actor, socket } = app.world.get(entity, SocketAttachment3D);
          const transform = app.get(AnimatorContract).simulation.models.attachment(entity);
          rows.push({
            name: `socket ${actor} / ${socket}`,
            value: transform ? axes(transform) : "broken attachment",
          });
        }
        return rows;
      },
    };
  },
};
