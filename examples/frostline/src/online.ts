import { defineRawResource } from "@takten/ecs";
import { collisionInputs } from "@project/documents";
import { checkpoint, online, spatialWorld } from "./prediction";
import { entrants, relay } from "./state";

export const remotePlayers = entrants;
const surface = collisionInputs[relay];
if (!surface) throw new Error("Missing collision input for " + relay);
export const world = spatialWorld(surface);
export const client = (seed?: number) => online(world, seed);
export const states = defineRawResource("PlayerCheckpoints", remotePlayers * checkpoint.byteLength);
export const host = (seed?: number) =>
  online(world, seed).use(world.authority.plugin).resource(states);
