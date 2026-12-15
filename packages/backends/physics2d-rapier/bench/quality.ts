/**
 * Stacks, joints, seams and bouncing with Rapier and Box2D, in the scenes of the Box2D package.
 *
 *     bun packages/backends/physics2d-rapier/bench/quality.ts
 */
import { ENGINES } from "../../physics2d-box2d/bench/engines";
import { inEcs } from "../../physics2d-box2d/bench/inEcs";
import { backendOf } from "../src/backend";
import { newInstance } from "../src/testing/instances";

const rapier = newInstance();
delete ENGINES.builtin;
ENGINES.rapier = inEcs((maxEntities) =>
  backendOf(rapier, { imageBytes: Math.max(2_000_000, 1200 * maxEntities) }),
);
await import("../../physics2d-box2d/bench/quality");
