import { useRef, useSyncExternalStore } from "react";

import type { PlayRun, PlayState } from "./run";

const never = () => () => {};

/**
 * The state of the run as panels show it: with the entities and values of the step where the game rests. It does
 * not change while the scrubber is on its way, which the transport controls follow on their own.
 */
export function useSettledPlay(run: PlayRun): PlayState;
export function useSettledPlay(run: PlayRun | null): PlayState | null;
export function useSettledPlay(run: PlayRun | null): PlayState | null {
  const shown = useRef<{ readonly run: PlayRun; readonly state: PlayState } | null>(null);
  const snapshot = () => {
    if (!run) return null;
    const { state } = run.state;
    if (shown.current?.run !== run || shown.current.state.revision !== state.revision) {
      shown.current = { run, state };
    }
    return shown.current.state;
  };
  return useSyncExternalStore(run ? run.state.subscribe : never, snapshot, snapshot);
}
