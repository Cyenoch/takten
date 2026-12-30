import { defineComponent, defineTag, u8 } from "@takten/ecs";

export const Jumper = defineComponent("Jumper", { jumps: u8(0) });
export const Enemy = defineTag("Enemy");
export const Lift = defineTag("Lift");
