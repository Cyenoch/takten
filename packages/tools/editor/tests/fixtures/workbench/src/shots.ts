import { Assets } from "@takten/assets";
import type { App } from "@takten/core";

/** Effects that code plays. Their whole paths stand here, so the build has them loaded before the first step. */
export const SHOTS = {
  dust: "dust.particle.json",
  kindle: "kindle.particle.json",
  pop: "pop.particle.json",
  slam: "slam.particle.json",
  smoke: "smoke.particle.json",
  sparks: "sparks.particle.json",
} as const;

export const shot = (app: App, name: keyof typeof SHOTS) =>
  app.get(Assets).asset("particle", SHOTS[name]);
