import { type Plugin, withCapacity } from "@takten/core";
import { defineRawResource } from "@takten/ecs";
import { releaseMotor3D } from "@takten/physics3d";
import { transform3D } from "@takten/transform";
import { Navigation3D, provideNavigation3D, NavigationStep3D } from "../layer";
import { NavAgent3D, MAX_PATH, Requests3D } from "./agent";
import { openSurface, type Clearance3D, type NavigationAsset3D } from "./map";
import { defineSuffixes, releaseSuffix, Suffixes } from "./suffix";
import { frontierBytes, MAX_FRONTIER } from "./search";
import { createRoutes, RouteWork, type RouteLimits3D } from "./scheduler";

export { NavAgent3D, setDestination3D, stopAgent3D } from "./agent";
export type { MapRecipe3D, Endpoint3D, Clearance3D, NavigationAsset3D, Projection3D } from "./map";
export { route3D, type RouteRequest3D, type Route3D } from "./search";

export { Navigation3D, type RouteLimits3D };

export function navigation3DPlugin(
  asset: NavigationAsset3D,
  options: Partial<RouteLimits3D> & { capacity?: number; profile?: Clearance3D } = {},
): Plugin {
  const { capacity, profile, ...budget } = options;
  const limits = {
    starts: 8,
    expansions: 256,
    frontier: 1024,
    corridor: MAX_PATH,
    suffix: 0,
    retries: 2,
    stallSteps: 60,
    ...budget,
  };
  for (const [key, value] of Object.entries(limits)) {
    if (
      !Number.isSafeInteger(value) ||
      value < (key === "retries" || key === "suffix" ? 0 : 1) ||
      value > (key === "frontier" ? MAX_FRONTIER : 65535)
    )
      throw new Error("[navigation3d] invalid " + key);
  }
  if (limits.corridor > MAX_PATH) throw new Error("[navigation3d] corridor exceeds " + MAX_PATH);
  const surface = openSurface(asset, profile);
  const source = Object.freeze({ ...asset });
  return {
    name: "navigation3d",
    requires: ["transform"],
    build(b) {
      b.use(transform3D());
      const image = defineRawResource(
        "Navigation3D:" +
          asset.digest +
          ":" +
          [
            limits.starts,
            limits.expansions,
            limits.frontier,
            limits.corridor,
            limits.retries,
            limits.stallSteps,
          ].join("."),
        frontierBytes(surface, limits.frontier),
        { resizable: true },
      );
      b.component(withCapacity("navigation3d", "agents", NavAgent3D, capacity)).resource(
        image,
        RouteWork,
        Requests3D,
      );
      const suffixes = limits.suffix ? defineSuffixes(limits.suffix) : undefined;
      if (suffixes) b.resource(suffixes, Suffixes);
      b.onRemove(NavAgent3D, ({ world }, id, agent) => {
        releaseMotor3D(world, id, agent.motor);
        releaseSuffix(world, agent.suffixHead, agent.suffixCount);
      });
      provideNavigation3D(b, ({ world }) => {
        if (suffixes) world.setResource(Suffixes, world.resource(suffixes));
        return createRoutes(world, surface, limits, image, source);
      });
      b.system("update", "navigation3d.steer", (app) => {
        const update = app.world.getResource(NavigationStep3D);
        return (_world, dt) => update(dt);
      });
    },
  };
}
