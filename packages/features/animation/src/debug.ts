import { isNullEntity, Read, type EntityId, type World } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { mat2d, v2 } from "@takten/math";
import type { DebugDraw, DebugLayer, DebugRow } from "@takten/render";
import { ChildOf, GlobalTransform2D } from "@takten/transform";

import { AnimatorContract } from "./api";
import {
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateMachine,
  type LayerView,
} from "./components";
import { IkChain2D } from "./ik";
import { JiggleBone2D } from "./jiggle";
import { layerWeights } from "./layers";
import { Animations } from "./library";
import { Leaves, loopModeOf, MIXED_LENGTH, type State } from "./machine";
import { oneShotCount } from "./oneShots";
import { isPhysical } from "./physicalBone";
import { Bone2D } from "./skeleton";
import { clipTimeAt, TICKS_PER_STEP } from "./time";

export interface ClipReport {
  readonly clip: string;
  /** Share of it in the pose, 0 to 1. Additive clips are not part of the sum. */
  readonly weight: number;
  readonly additive: boolean;
}

export interface LayerReport {
  /** "" in an `AnimationPlayer`. */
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
  const { world } = app;
  const library = app.get(Animations);
  const clipOf = (handle: number) => library.clipOf(handle);
  const seconds = (ticks: number) => (ticks / TICKS_PER_STEP) * app.stepDt;

  const layersOf = (l: LayerView, report: (i: number, weight: number) => LayerReport) =>
    layerWeights(l, []).map((weight, i) => report(i, weight));

  const oneShots = world.has(e, AnimationOneShot)
    ? world.read(e, AnimationOneShot, (o) =>
        Array.from({ length: oneShotCount(o) }, (_, i): OneShotReport => {
          const { name, length, loop } = clipOf(o.clip.get(i));
          return {
            clip: name,
            weight: app
              .get(AnimatorContract)
              .simulation.oneShotWeight(e, o, i, clipOf(o.clip.get(i))),
            additive: o.additive.get(i) === 1,
            priority: o.priority.get(i),
            time: seconds(clipTimeAt(o.time.get(i), length, loop)),
            length: seconds(length),
          };
        }),
      )
    : [];

  if (world.has(e, AnimationPlayer)) {
    return world.read(e, AnimationPlayer, (p) => ({
      machine: "",
      playing: p.playing,
      speed: p.speed,
      layers: layersOf(p, (i, weight) => {
        const { name, length, loop } = clipOf(p.source.get(i));
        const time = seconds(clipTimeAt(p.time.get(i), length, loop));
        const clips = [{ clip: name, weight: 1, additive: false }];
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
      const about = { machine: name, playing, speed, oneShots };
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
      return {
        ...about,
        layers: layersOf(m, (i, weight) => {
          const { name, motion, loop } = machine.states[m.source.get(i)] as State;
          const { clips, weights, additive } = leaves.collect(motion, m.parameters, m.fading);
          const length = leaves.length();
          const round = motion.kind === "clip" ? length : MIXED_LENGTH;
          const time = clipTimeAt(m.time.get(i), round, loop ?? loopModeOf(motion, clipOf));
          return {
            state: name,
            weight,
            time: seconds((time / round) * length),
            length: seconds(length),
            clips: clips.map((clip, k) => ({
              clip: clip.name,
              weight: weights[k] as number,
              additive: additive[k] as boolean,
            })),
          };
        }),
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
  return { machine: "", playing: true, speed: 1, ...nothing, oneShots };
}

const percent = (weight: number) => `${Math.round(weight * 100)}%`;
const progress = (r: { readonly time: number; readonly length: number }) =>
  `${r.time.toFixed(2)} / ${r.length.toFixed(2)} s`;
const addition = ({ additive }: ClipReport) => (additive ? "  added" : "");

function rowsOf(report: AnimationReport): DebugRow[] {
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
    if (!app.tryGet(Animations)) return undefined;
    return {
      draw: drawBones(app.world),
      describe(entity) {
        const animated = animatedFrom(app.world, entity);
        const report = animated === undefined ? undefined : inspectAnimation(app, animated);
        return report ? rowsOf(report) : [];
      },
    };
  },
};
