import type { World } from "@takten/ecs";
import type { Vec2 } from "@takten/math";

import { BodyType, RigidBody2D, Velocity2D } from "./components";
import type { CastHit2D, Physics2DApi } from "./contract";

const NOTHING = { impulse: 0, speed: 0 };

/**
 * Something that moves with `velocity` has met `hit`: if that is a dynamic body, brings it up to the same speed, with at
 * most `maxImpulse`. Returns the impulse and the speed at which the two go on together.
 */
export function pushBody(
  world: World,
  physics: Physics2DApi,
  hit: CastHit2D,
  velocity: Readonly<Vec2>,
  maxImpulse: number,
): { readonly impulse: number; readonly speed: number } {
  const { body, nx, ny } = hit;
  const wanted = -(velocity.x * nx + velocity.y * ny);
  if (maxImpulse <= 0 || wanted <= 0 || !world.has(body, RigidBody2D)) return NOTHING;
  if (world.getField(body, RigidBody2D, "type") !== BodyType.Dynamic) return NOTHING;
  const { inertia, mass, x, y } = physics.massOf(body);
  const { angular, vx, vy } = world.get(body, Velocity2D);
  const rx = hit.x - x;
  const ry = hit.y - y;
  const lever = rx * ny - ry * nx;
  const speed = -((vx - angular * ry) * nx + (vy + angular * rx) * ny);
  const perImpulse = 1 / mass + (lever * lever) / inertia;
  const impulse = Math.min(maxImpulse, Math.max(0, wanted - speed) / perImpulse);
  if (impulse > 0) physics.applyImpulse(body, -nx * impulse, -ny * impulse, hit.x, hit.y);
  return { impulse, speed: Math.max(0, Math.min(wanted, speed + impulse * perImpulse)) };
}
