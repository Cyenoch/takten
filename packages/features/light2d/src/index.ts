import type { Plugin } from "@takten/core";

import {
  AmbientLight2D,
  DirectionalLight2D,
  LightExposure2D,
  LightOccluder2D,
  PointLight2D,
  SpriteNormal,
} from "./components";

export { SHADOW_TIERS, ShadowAtlas } from "./atlas";
export { coneLimits, pointAttenuation } from "./attenuation";
export {
  AmbientLight2D,
  DEFAULT_LIGHT_LIMIT,
  DirectionalLight2D,
  LightBlend,
  LightExposure2D,
  LightOccluder2D,
  MAX_OCCLUDER_POINTS,
  OccluderCull,
  PointLight2D,
  SpriteNormal,
} from "./components";
export { Lighting, LIGHT_STRIDE, MAX_LIGHT, type LightBatch, type LightGroup } from "./lighting";
export {
  addOccluderFromCollider,
  colliderOutline,
  occludersFromGrid,
  occludersFromOutline,
  type ColliderOutline,
  type ColliderShape,
} from "./occluders";
export { NO_HIT } from "./shadows";

const components = [
  PointLight2D,
  DirectionalLight2D,
  AmbientLight2D,
  LightExposure2D,
  LightOccluder2D,
  SpriteNormal,
] as const;

/** Registers lighting in the simulation world. */
export const light2dPlugin: Plugin = {
  name: "light2d",
  requires: ["transform"],
  build(b) {
    b.component(...components);
  },
};

/** Select this instead of light2dPlugin for lights authored entirely in app.presentation. */
export const presentationLight2dPlugin: Plugin = {
  name: "light2d",
  requires: ["transform"],
  build(b) {
    b.presentationComponent(...components);
  },
};
