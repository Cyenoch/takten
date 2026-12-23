import { defineComponent, eid, enumField, f64, u32 } from "@takten/ecs";

const state = { authoring: { role: "state" } } as const;

/** Simulation root channels drive the parent character, or the same actor in 2D. */
export const CharacterRoot = defineComponent(
  "CharacterRoot",
  {
    space: enumField(["spatial", "planar"]),
    blend: enumField(["add", "replacePlanar"]),
    body: eid(undefined, state),
    feedbackStep: u32(0, state),
    // Rest basis before the first application of the motor's world heading.
    qx: f64(0, state),
    qy: f64(0, state),
    qz: f64(0, state),
    qw: f64(1, state),
  },
  { storage: "sparse", capacity: 64 },
);

export function uniformModelScale(x: number, y: number, z: number) {
  return x > 0 && Number.isFinite(x) && x === y && x === z;
}
