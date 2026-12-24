import { AudioListener3D } from "@takten/audio/spatial3d";
import { type AppOptions } from "@takten/core";
import { scenesPlugin } from "@takten/scene/runtime";
import { transformPlugin } from "@takten/transform";
import { controls } from "./input";
import { battle } from "./rules";
import { relaySimulation } from "./simulation";
import { collisionInputs, navigation3D } from "@project/documents";
import { online, spatialWorld } from "./prediction";
import { controlPlugin, controller, occupancy } from "./control";
import { entrants, relay } from "./state";

export const remotePlayers = entrants;
const surface = collisionInputs[relay];
if (!surface) throw new Error("Missing collision input for " + relay);
export const world = spatialWorld(surface);
function simulation(seed = 1, options: AppOptions = {}) {
  const builder = online(world, seed, { ...options, maxEntities: 1280 })
    .use(scenesPlugin)
    .use(transformPlugin)
    .component(AudioListener3D)
    .resource(controls.resource, controls.history);
  return relaySimulation(builder, { navigation3D });
}
export const client = (seed?: number) => simulation(seed).use(battle("client"));
export function host(seed = 1, options: AppOptions = {}) {
  return simulation(seed, options)
    .use(battle("match", controller))
    .use(world.authority.plugin)
    .use(occupancy.plugin)
    .use(controlPlugin(world.authority));
}
