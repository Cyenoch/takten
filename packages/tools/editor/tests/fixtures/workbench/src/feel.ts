import { AudioMixer, DEFAULT_BUSES } from "@takten/audio";
import { LocalCamera, SHAKES } from "@takten/camera";
import type { Plugin } from "@takten/core";
import { LiveInput } from "@takten/input";

import { FoeHit, GateOpened, HeroHurt, LampLit, Slam } from "./components";

/** What a hit feels like on this device. Nothing here changes the simulation. */
export const feelPlugin: Plugin = {
  name: "lampwright.feel",
  requires: ["camera", "input", "audio", "lampwright.foes"],
  build(b) {
    b.startup((app) => {
      const camera = app.get(LocalCamera);
      const input = app.get(LiveInput);
      const of = (ev: { readonly entity: number }) => ev.entity;

      app.onceEvent(FoeHit, of, ({ dx, dy, dead, heavy }) => {
        app.time.freeze({ seconds: dead ? 0.075 : heavy ? 0.06 : 0.04 });
        camera.impact(SHAKES.heavyHit, {
          direction: { x: dx, y: dy },
          scale: dead || heavy ? 1 : 0.6,
        });
        input.rumble(0, { strong: dead ? 0.5 : 0.2, weak: 0.5, duration: 0.08 });
      });
      app.onceEvent(HeroHurt, of, ({ dx, dy, dead }) => {
        app.time.freeze({ seconds: 0.09 });
        if (dead) app.time.slow({ scale: 0.25, seconds: 0.5, easeOut: 0.5 });
        camera.impact(SHAKES.hurt, { direction: { x: dx, y: dy }, scale: dead ? 1.6 : 1 });
        input.rumble(0, { strong: 0.9, weak: 0.4, duration: 0.2 });
      });
      app.onceEvent(Slam, of, () => {
        camera.impact(SHAKES.explosion, { scale: 0.9 });
        input.rumble(0, { strong: 0.8, weak: 0.1, duration: 0.18 });
      });
      app.onceEvent(LampLit, of, () => camera.impact(SHAKES.heavyHit, { scale: 0.5 }));
      app.onceEvent(GateOpened, of, () => camera.shake(0.3));
      const mixer = app.get(AudioMixer);
      mixer.setVolume(DEFAULT_BUSES.music, 0.5);
      void mixer.playMusic("ambience.wav", { crossfade: 2 });
    });
  },
};
