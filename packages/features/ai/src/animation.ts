import {
  AnimationPlayer,
  Animations,
  isOneShotPlaying,
  play,
  playOneShot,
  stopAnimation,
  stopOneShot,
  TICKS_PER_STEP,
} from "@takten/animation";

import type { Action, BoardDocs } from "./index";

/**
 * An action that plays a clip from its start and succeeds at its end: `act("play", { clip: "guard/bite.json" })`. A
 * clip that loops plays until something else is done. With an `AnimationPlayer` it is the player's clip; on an entity
 * with an `AnimationStateMachine` it is a one-shot on top, beside others. Fails when something else is played instead.
 */
export function playClip<B extends BoardDocs>(): Action<
  B,
  { readonly clip: string; readonly fade: number }
> {
  return {
    params: { clip: "", fade: 0 },
    tick(mind, { clip: name, fade }) {
      const { app, world, entity, elapsed } = mind;
      const clips = app.get(Animations);
      const clip = clips.clip(name);
      mind.claim("animation");
      const onPlayer = world.has(entity, AnimationPlayer);
      if (elapsed === 0) {
        if (onPlayer) play(app, entity, clip, { fade, restart: true });
        else playOneShot(app, entity, clip, { fadeIn: fade, fadeOut: fade });
        return "running";
      }
      if (!onPlayer) {
        if (isOneShotPlaying(world, entity, clip)) return "running";
        // Gone before its end: others took its place.
        const { length, loop } = clips.clipOf(clip);
        return loop === "none" && elapsed * TICKS_PER_STEP >= length ? "success" : "failure";
      }
      if (world.getField(entity, AnimationPlayer, "clip") !== clip) return "failure";
      const ended = world.getField(entity, AnimationPlayer, "ended");
      return ended && clips.clipOf(clip).loop === "none" ? "success" : "running";
    },
    stop(mind, { clip: name }) {
      const { app, world, entity } = mind;
      if (!mind.owns("animation")) return;
      const clip = app.get(Animations).clip(name);
      if (!world.has(entity, AnimationPlayer)) stopOneShot(app, entity, clip);
      else if (world.getField(entity, AnimationPlayer, "clip") === clip) stopAnimation(app, entity);
    },
  };
}
