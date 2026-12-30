import { defineComponent, defineTag, eid, bool } from "@takten/ecs";
export const Runner = defineTag("Runner");
export const Plate = defineComponent("Plate", { target: eid() });
export const Gate = defineComponent("Gate", { open: bool(false) });
export const Chest = defineComponent("Chest", { collected: bool(false) });
