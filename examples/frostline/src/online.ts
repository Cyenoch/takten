import { collisionInputs } from "@project/documents";
import { online, spatialWorld } from "./prediction";
import { entrants, relay } from "./state";

export const remotePlayers = entrants;
const surface = collisionInputs[relay];
if (!surface) throw new Error("Missing collision input for " + relay);
export const world = spatialWorld(surface);
export const client = (seed?: number) => online(world, seed);
export const host = (seed?: number) => online(world, seed).use(world.authority.plugin);
