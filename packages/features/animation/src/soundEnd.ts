import type { EntityId, World } from "@takten/ecs";

import { AnimationOneShot, AnimationPlayer, AnimationStateMachine } from "./components";
import type { AnimationsApi } from "./library";
import { loopModeOfState, type State } from "./machine";
import { oneShotCount } from "./oneShots";

/**
 * Returns what tells whether an entity no longer plays a clip, for `emitSound({ until })`. It only looks at the
 * components, so it is right after a rollback too. Being paused counts as over.
 */
export function clipOver(
  world: World,
  library: AnimationsApi,
  e: EntityId,
  /** Clip handle, or index of the state in a state machine. */
  source: number,
  isOneShot: boolean,
): () => boolean {
  if (isOneShot) {
    return () => {
      if (!world.isAlive(e) || !world.has(e, AnimationOneShot)) return true;
      return world.read(e, AnimationOneShot, (o) => {
        for (let i = 0, n = oneShotCount(o); i < n; i++) {
          if (o.clip.get(i) === source) return o.left.get(i) >= 0 || o.ended.get(i) === 1;
        }
        return true;
      });
    };
  }
  if (world.has(e, AnimationPlayer)) {
    return () => {
      if (!world.isAlive(e) || !world.has(e, AnimationPlayer)) return true;
      return world.read(e, AnimationPlayer, (p) => {
        if (!p.playing || p.clip !== source || p.depth === 0) return true;
        if (p.source.get(p.depth - 1) !== source) return true;
        return p.ended && library.clipOf(source).loop === "none";
      });
    };
  }
  const machine = world.getField(e, AnimationStateMachine, "running");
  const { name } = library.machineOf(machine).states[source] as State;
  return () => {
    if (!world.isAlive(e) || !world.has(e, AnimationStateMachine)) return true;
    return world.read(e, AnimationStateMachine, (m) => {
      if (!m.playing || m.machine !== machine || m.running !== machine || m.depth === 0)
        return true;
      // By name and fetched inside the closure: the editor may have replaced the machine.
      const current = library.machineOf(machine);
      const state = current.states[m.source.get(m.depth - 1)] as State;
      if (state.name !== name) return true;
      return m.ended && loopModeOfState(current, state, (clip) => library.clipOf(clip)) === "none";
    });
  };
}
