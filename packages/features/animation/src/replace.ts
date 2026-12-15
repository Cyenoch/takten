import type { World } from "@takten/ecs";

import type { Clip } from "./clip";
import {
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

  const periodOfState = ({ motion, loop }: State): number =>
    periodOf(lengthOfMotion(motion, clipOf), loop ?? loopModeOf(motion, clipOf));

  /** Where a layer goes on: at the same time of the same clip, else after the same share of the round. */
  const timeIn = (time: number, from: State, to: State): number => {
    const [a, b] = [from.motion, to.motion];
    const same = a.kind === "clip" && b.kind === "clip" ? a.clip === b.clip : a.kind === b.kind;
    const period = periodOfState(to);
    return Math.min(period, same ? time : Math.round((time / periodOfState(from)) * period));
  };

  /** A paused or finished pose is not written again unless something asks for it. */
  const show = (l: LayerStack, isFinished: boolean): void => {
    if (l.depth > 0 && l.pending === 0 && (!l.playing || isFinished)) l.pending = PENDING_SHOW;
  };

  return {
    /**
     * Moves everything that plays the clip and is past its end to its end. Throws before anything changes if a state
     * machine in use cannot play it.
     */
    clip(handle: number, old: Clip, next: Clip, machineOf: (handle: number) => Machine): void {
      const { length, loop } = next;
      const [m] = machines.cursors;
      const inUse = new Set<Machine>();
      for (let i = 0, n = machines.count(); i < n; i++) {
        machines.seek(i);
        if (m.running !== 0) inUse.add(machineOf(m.running));
      }
      const clipAfter = (clip: number) => (clip === handle ? next : clipOf(clip));
      if (loop !== old.loop) {
        for (const machine of inUse) {
          for (const state of machine.states) {
            if (clipsOf(state.motion).includes(handle)) loopModeOfState(machine, state, clipAfter);
          }
        }
      }

      const inside = (time: number) => (time > periodOf(length, loop) ? length : time);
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
        show(p, p.ended && clipAfter(p.source.get(p.depth - 1)).loop === "none");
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
    machine(handle: number, old: Machine, next: Machine): void {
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
        clipsOf(state.motion).forEach(clipOf);
        loopModeOfState(next, state, clipOf);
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
          m.taken === 0 ? 0 : next.transitionIds.indexOf(old.transitionIds[m.taken - 1] ?? "") + 1;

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
            m.time.set(k, timeIn(m.time.get(k), from, next.states[to] as State));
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
    },
  };
}
