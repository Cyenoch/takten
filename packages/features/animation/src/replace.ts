import type { EntityId, World } from "@takten/ecs";
import type { App } from "@takten/core";
import { planLayers } from "./layerPlan";
import { checkLayerBudget } from "./parallel";
import { machineModel, sceneKey } from "./modelLibrary";
import { ModelPoseCapture, modelRigKey } from "./modelPose";
import { ModelHold, validateModelOwner } from "./modelPlayback";
import type { ModelBindingData } from "./modelData";
import { oneShotCount } from "./oneShots";

import type { Clip } from "./clip";
import {
  AnimationLayerState3D,
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateMachine,
  MAX_ONE_SHOTS,
  PENDING_SHOW,
  type LayerStack,
} from "./components";
import { dropBottom, pushLayer } from "./layers";
import {
  advanceFading,
  clipsOf,
  lengthOfMotion,
  loopModeOf,
  loopModeOfState,
  startValue,
  type Machine,
  type State,
} from "./machine";
import { periodOf, type LoopMode } from "./time";

/** Whether a layer that was at its end, or had just completed a round, still is in the clip that replaces its own. */
function hasEnded(before: LoopMode, { length, loop }: Clip, time: number, backwards: boolean) {
  if (before !== "none" || loop !== "none") return before !== "none" && loop !== "none";
  return time === (backwards ? 0 : length);
}

function usesClip(l: LayerStack, handle: number, isIn: (source: number) => boolean): boolean {
  for (let i = 0; i < l.depth; i++) if (isIn(l.source.get(i))) return true;
  return l.depth > 0 && l.reset === handle;
}

/** Brings what plays an asset over to the one that has taken its place. */
export function createReplacing(world: World, clipOf: (handle: number) => Clip) {
  const players = world.query(AnimationPlayer);
  const machines = world.query(AnimationStateMachine);
  const oneShots = world.query(AnimationOneShot);
  const held = world.query(ModelHold);

  const periodOfState = ({ motion, loop }: State): number =>
    periodOf(lengthOfMotion(motion, clipOf), loop ?? loopModeOf(motion, clipOf));

  /** Where a layer goes on: at the same time of the same clip, else after the same share of the round. */
  const timeIn = (time: number, from: State, to: State, nextClip: typeof clipOf): number => {
    const [a, b] = [from.motion, to.motion];
    const same = a.kind === "clip" && b.kind === "clip" ? a.clip === b.clip : a.kind === b.kind;
    const period = periodOf(
      lengthOfMotion(to.motion, nextClip),
      to.loop ?? loopModeOf(to.motion, nextClip),
    );
    return Math.min(period, same ? time : Math.round((time / periodOfState(from)) * period));
  };

  /** A paused or finished pose is not written again unless something asks for it. */
  const show = (l: LayerStack, isFinished: boolean): void => {
    if (l.depth > 0 && l.pending === 0 && (!l.playing || isFinished)) l.pending = PENDING_SHOW;
  };

  return {
    /** An independent shot, a player fade and a pending capture may all share one actor. */
    validateModels(
      app: App,
      proposed: (handle: number) => Pick<Clip, "name" | "model"> | undefined,
      machineOf: (handle: number) => Machine | undefined,
    ) {
      const bindings = new Map<EntityId, ModelBindingData>();
      const accept = (entity: EntityId, model: ModelBindingData | null | undefined) => {
        if (!model) return;
        const previous = bindings.get(entity);
        const { source, scene } = model;
        if (previous) {
          if (previous.source !== source || sceneKey(previous.scene) !== sceneKey(scene))
            throw new Error(
              `[animation] entity ${entity} has incompatible model layers for ${source} scene "${scene.name}"`,
            );
          return;
        }
        validateModelOwner(app, world, entity, model);
        if (
          world.has(entity, ModelPoseCapture) &&
          world.getField(entity, ModelPoseCapture, "rig") !== modelRigKey(source, scene)
        )
          throw new Error(
            `[animation] entity ${entity} captured another rig for ${source} scene "${scene.name}"`,
          );
        bindings.set(entity, model);
      };
      held.each((entity, h) => {
        for (let i = 0; i < h.depth; i++) accept(entity, proposed(h.clips.get(i))?.model);
      });
      players.each((entity, p) => {
        if (p.clip) accept(entity, proposed(p.clip)?.model);
        for (let i = 0; i < p.depth; i++) accept(entity, proposed(p.source.get(i))?.model);
      });
      let needed = 0;
      machines.each((entity, m) => {
        if (world.has(entity, AnimationLayerState3D)) return;
        const machine = m.machine && machineOf(m.machine);
        if (!machine) return;
        if (machine.layers?.length) {
          needed += planLayers(machine, machineOf, proposed, true).length;
          checkLayerBudget(app, world, needed, entity);
        }
        accept(entity, machineModel(machine, proposed));
      });
      oneShots.each((entity, o) => {
        for (let i = 0; i < oneShotCount(o); i++) accept(entity, proposed(o.clip.get(i))?.model);
      });
      return bindings;
    },

    /** Move active playheads into the validated, published clip generation. */
    clip(handle: number, old: Clip, next: Clip, machineOf: (handle: number) => Machine): void {
      const { length, loop } = next;
      const [m] = machines.cursors;
      const inside = (time: number) => (time > periodOf(length, loop) ? length : time);
      held.each((_, h) => {
        for (let i = 0; i < h.depth; i++)
          if (h.clips.get(i) === handle) h.ticks.set(i, inside(h.ticks.get(i)));
      });
      const clamp = (l: LayerStack, clipAt: (source: number) => number) => {
        for (let i = 0; i < l.depth; i++) {
          if (clipAt(l.source.get(i)) === handle) l.time.set(i, inside(l.time.get(i)));
        }
        const top = l.depth - 1;
        if (top < 0 || !l.ended || clipAt(l.source.get(top)) !== handle) return;
        l.ended = hasEnded(old.loop, next, l.time.get(top), l.speed * l.rate.get(top) < 0);
      };
      const [p] = players.cursors;
      for (let i = 0, n = players.count(); i < n; i++) {
        players.seek(i);
        clamp(p, (source) => source);
        if (!usesClip(p, handle, (source) => source === handle)) continue;
        show(p, p.ended && clipOf(p.source.get(p.depth - 1)).loop === "none");
      }
      for (let i = 0, n = machines.count(); i < n; i++) {
        machines.seek(i);
        if (m.running === 0) continue;
        const { states } = machineOf(m.running);
        const motionAt = (source: number) => (states[source] as State).motion;
        clamp(m, (source) => {
          const motion = motionAt(source);
          return motion.kind === "clip" ? motion.clip : 0;
        });
        if (usesClip(m, handle, (source) => clipsOf(motionAt(source)).includes(handle))) {
          show(m, false);
        }
      }
      const [o] = oneShots.cursors;
      for (let i = 0, n = oneShots.count(); i < n; i++) {
        oneShots.seek(i);
        for (let k = 0; k < MAX_ONE_SHOTS; k++) {
          if (o.clip.get(k) === handle) o.time.set(k, inside(o.time.get(k)));
        }
      }
    },

    /**
     * States, parameters and the goal of `travel` are the ones of the same name. Where the current state is gone, the
     * machine starts over with its parameters as they are. Throws before anything changes if a clip cannot be used.
     */
    prepareMachine(
      handle: number,
      old: Machine,
      next: Machine,
      nextClip = clipOf,
    ): (() => void) | undefined {
      const [m] = machines.cursors;
      const running: number[] = [];
      let starting = false;
      for (let i = 0, n = machines.count(); i < n; i++) {
        machines.seek(i);
        if (m.running === handle) running.push(i);
        starting ||= m.machine === handle;
      }
      if (running.length === 0 && !starting) return;
      for (const state of next.states) {
        clipsOf(state.motion).forEach(nextClip);
        loopModeOfState(next, state, nextClip);
      }

      const stateIn = old.states.map(({ name }) => next.states.findIndex((s) => s.name === name));
      const paramKind = (value: Machine["parameters"][string] | undefined) =>
        typeof value === "object" && value !== null && "enum" in value ? "enum" : typeof value;
      const parameterIn = next.parameterNames.map((name) =>
        paramKind(old.parameters[name]) === paramKind(next.parameters[name])
          ? old.parameterNames.indexOf(name)
          : -1,
      );
      for (const i of running) {
        machines.seek(i);
        for (let layer = 0; layer < m.depth; layer++)
          periodOfState(old.states[m.source.get(layer)]!);
      }
      return () => {
        for (const i of running) {
          machines.seek(i);
          const values = old.parameterNames.map((_, k) => m.parameters.get(k));
          m.parameters.fill(0);
          next.parameterNames.forEach((name, k) => {
            const oldIdx = parameterIn[k] as number;
            if (oldIdx < 0) {
              m.parameters.set(k, startValue(next, name));
              return;
            }
            const nextDef = next.parameters[name];
            if (typeof nextDef === "object" && nextDef !== null && "enum" in nextDef) {
              const oldDef = old.parameters[name];
              const oldSym =
                typeof oldDef === "object" && oldDef !== null && "enum" in oldDef
                  ? oldDef.enum[values[oldIdx] as number]
                  : undefined;
              const mapped =
                oldSym === undefined ? undefined : next.enumIndices.get(name)?.get(oldSym);
              m.parameters.set(k, mapped ?? startValue(next, name));
              return;
            }
            m.parameters.set(k, values[oldIdx] as number);
          });
          m.destination = m.destination === 0 ? 0 : (stateIn[m.destination - 1] as number) + 1;

          m.taken =
            m.taken === 0
              ? 0
              : next.transitionIds.indexOf(old.transitionIds[m.taken - 1] ?? "") + 1;

          const moved = (layer: number) => stateIn[m.source.get(layer)] as number;
          if (moved(m.depth - 1) < 0) {
            pushLayer(m, { source: next.start, time: 0, rate: 1, fadeSteps: 0, ease: 0 });
            m.stateSteps = 0;
            m.taken = 0;
            m.destination = 0;
          } else {
            // What fades out below a state that is gone goes with it.
            let gone = m.depth - 1;
            while (gone >= 0 && moved(gone) >= 0) gone--;
            dropBottom(m, gone + 1);
            for (let k = 0; k < m.depth; k++) {
              const from = old.states[m.source.get(k)] as State;
              const to = moved(k);
              m.time.set(k, timeIn(m.time.get(k), from, next.states[to] as State, nextClip));
              m.source.set(k, to);
            }
          }
          m.fading.fill(0);
          for (let k = 0; k < m.depth; k++) {
            for (const blend of (next.states[m.source.get(k)] as State).fading) {
              advanceFading(blend, m.parameters, m.fading, true);
            }
          }
          show(m, false);
        }
      };
    },
  };
}
