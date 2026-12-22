import { defineBinaryResource, defineTag, u32 } from "@takten/ecs";

export const Player = defineTag("Player");
export const Round = defineBinaryResource("Round", { number: u32(0) });
