import { LocalCamera, SHAKES } from "@takten/camera";
import type { Plugin } from "@takten/core";
import { LiveInput } from "@takten/input";

import { Hit } from "./components";
import { Lobby } from "./lobby";

/** Camera and gamepad of this device. Sounds and sparks come from the simulation, which knows where they are. */
export const feelPlugin: Plugin = {
  name: "tether.feel",
  requires: ["camera", "input", "tether.lobby"],
  build(b) {
    b.startup((app) => {
      const camera = app.get(LocalCamera);
      const live = app.get(LiveInput);
      const lobby = app.get(Lobby);
      app.onceEvent(
        Hit,
        // Who was hit, and not how hard: a correction changes that a little.
        (ev) => ev.seat,
        ({ seat, lives, dx, dy, power }) => {
          const preset = lives === 0 ? SHAKES.finisher : SHAKES.hurt;
          camera.impact(preset, { direction: { x: dx, y: dy }, scale: 0.5 + power * 0.5 });
          const here = lobby.seat === undefined ? seat : lobby.seat === seat ? 0 : undefined;
          if (here !== undefined) live.rumble(here, { strong: 0.8, weak: 0.4, duration: 0.14 });
        },
      );
    });
  },
};
