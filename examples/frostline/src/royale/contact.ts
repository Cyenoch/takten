import { ROLLBACK_WINDOW, type App } from "@takten/core";
import type { SurfacesRow } from "@project/tables";
import { defineEvent, NULL_ENTITY } from "@takten/ecs";
export const Footstep = defineEvent("RoyaleFootstep", () => ({
  actor: NULL_ENTITY,
  support: NULL_ENTITY,
  surface: undefined as SurfacesRow["id"] | undefined,
  tag: 0,
  x: 0,
  y: 0,
  z: 0,
  weight: 1,
}));

/** Committed physical contacts retain their positions even across a multi-step frame. */
export const Touchdown = defineEvent("RoyaleTouchdown", () => ({
  actor: 0,
  life: 0,
  launch: 0,
  x: 0,
  y: 0,
  z: 0,
  nx: 0,
  ny: 1,
  nz: 0,
}));

// One deployment per life. A full flare replay can exceed the engine's
// correction window. Keep the receipt until the match scene is retired.
export function onTouchdown(
  app: App,
  play: (contact: ReturnType<typeof Touchdown.factory>) => void,
) {
  const landed = new Set<string>();
  const key = (event: ReturnType<typeof Touchdown.factory>) =>
    [event.actor, event.life, event.launch].join("/");
  const reset = app.onTimelineSeek((delta) => {
    if (delta === 1 && app.executionPhase === "stepping_once") return;
    landed.clear();
  });
  const detach = app.onceEvent(
    Touchdown,
    key,
    (event) => {
      const identity = key(event);
      if (landed.has(identity)) return;
      landed.add(identity);
      play(event);
    },
    { tolerance: ROLLBACK_WINDOW - 1 },
  );
  return () => {
    reset();
    detach();
  };
}
