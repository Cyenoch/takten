import type { PlayRunLifecycle } from "./session";

type PlaybackPhase =
  | "live"
  | "live-paused"
  | "history"
  | "replaying"
  | "seeking"
  | "waiting"
  | "blocked"
  | "diverged"
  | "faulted";

interface PlaybackContext {
  readonly source: "original" | "attempt";
  readonly lifecycle: PlayRunLifecycle;
  readonly service: "ready" | "following" | "failed";
  readonly authority: "local" | "remote" | "rollback";
  readonly history: boolean;
  readonly hasLiveTail: boolean;
  readonly restriction: string | null;
  readonly diverged: boolean;
  readonly first: number;
  readonly step: number;
  readonly end: number;
}

function phaseOf(context: PlaybackContext): PlaybackPhase {
  const { lifecycle, service, history, diverged } = context;
  if (lifecycle.kind === "faulted") return "faulted";
  if (lifecycle.kind === "scrubbing" || lifecycle.kind === "scrub-slice") return "seeking";
  if (service === "following") return "waiting";
  if (service === "failed") return "blocked";
  if (diverged) return "diverged";
  if (lifecycle.kind === "running") return history ? "replaying" : "live";
  return history ? "history" : "live-paused";
}

/** Selections at the last recorded step still belong to history until explicitly released. */
export function playbackActions(context: PlaybackContext) {
  const { source, lifecycle, history, first, end, step, authority, restriction } = context;
  const phase = phaseOf(context);
  const seeking = lifecycle.kind === "scrubbing" || lifecycle.kind === "scrub-slice";
  const local = authority === "local";
  const movable = phase !== "faulted" && phase !== "diverged";
  const canStep = authority !== "remote" && phase !== "waiting";
  const canInspect = phase !== "waiting" && !seeking;
  return {
    phase,
    source,
    restriction,
    requestedStep: seeking ? lifecycle.target : null,
    canTakeOver: local && !restriction && phase === "history",
    canReturnLive: local && canInspect && history && context.hasLiveTail,
    canReturnOriginal: local && canInspect && source === "attempt",
    canPlay: lifecycle.kind === "running" || (movable && (!history || end > first)),
    canStepForward: canStep && movable && (!history || step < end),
    canStepBackward: canStep && step > first,
    canSeek: end > first,
    canChangeSpeed: authority !== "remote" && movable && canInspect,
  };
}

export type PlaybackActions = ReturnType<typeof playbackActions>;
