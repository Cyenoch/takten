import type { App } from "@takten/core";
import { AmbientLight2D, DirectionalLight2D, LightExposure2D, PointLight2D } from "@takten/light2d";

const LIGHTS = [AmbientLight2D, DirectionalLight2D, LightExposure2D, PointLight2D];

/** Switches every light of the world off, which shows the pictures as they were drawn. */
export function lightsOff({ components, world }: App): () => void {
  const queries = LIGHTS.filter(({ name }) => components.has(name)).map((def) => world.query(def));
  return () => {
    for (const query of queries) {
      const [light] = query.cursors;
      for (let i = 0, n = query.count(); i < n; i++) {
        query.seek(i);
        light.enabled = false;
      }
    }
  };
}
