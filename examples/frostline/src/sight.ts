import type { App } from "@takten/core";
import { Read } from "@takten/ecs";
import { detHypot, type Vec3 } from "@takten/math";
import { Physics3D, type Physics3DApi } from "@takten/physics3d";
import { Transform3D } from "@takten/transform";
import { sight, Soldier, Tactics, type Fighter } from "./state";

// A 120° field of view follows the gun independently of movement. Close
// quarters use all bearings, but even a nearby wall still blocks sight.
export const peripheralRadius = 3.25;
export const coneCosine = 0.5;
export const coneSine = Math.sqrt(1 - coneCosine * coneCosine);
export const joinWidth = 2.2;
export type CanSee = (x: number, z: number, height?: number) => boolean;

export function eyeHeight(facing: Pick<Fighter, "dash">) {
  return facing.dash ? 1.38 : 1.64;
}

export const muzzleHeight = 1.06;
export const chestHeight = 1.26;

// Signed distances in metres. The quadratic blend rounds the two shoulders
// without widening the far cone or the blind side behind the player.
export function inField(
  dx: number,
  dz: number,
  range: number,
  facing: Pick<Fighter, "aimX" | "aimZ">,
) {
  const forward = dx * facing.aimX + dz * facing.aimZ;
  const side = Math.abs(dx * facing.aimZ - dz * facing.aimX);
  const cone = side * coneCosine - forward * coneSine;
  const circle = range - peripheralRadius;
  const overlap = Math.max(0, joinWidth - Math.abs(cone - circle));
  return range <= sight && Math.min(cone, circle) <= (overlap * overlap) / (4 * joinWidth);
}

const rayOrigin = { x: 0, y: 0, z: 0 };
const rayDirection = { x: 0, y: 0, z: 0 };
const coverLayer = { layers: 1 } as const;

export function spotted(
  physics: Physics3DApi,
  x: number,
  z: number,
  facing: Pick<Fighter, "aimX" | "aimZ" | "dash">,
  toX: number,
  toZ: number,
  targetHeight = chestHeight,
  fromHeight = eyeHeight(facing),
) {
  const dx = toX - x,
    dz = toZ - z;
  if (Math.abs(dx) > sight || Math.abs(dz) > sight) return false;
  const range = detHypot(dx, dz);
  if (physics.stepIndex === undefined || !inField(dx, dz, range, facing)) return false;
  if (range < 0.001) return true;
  rayOrigin.x = x;
  rayOrigin.y = fromHeight;
  rayOrigin.z = z;
  rayDirection.x = dx;
  rayDirection.y = targetHeight - fromHeight;
  rayDirection.z = dz;
  return !physics.ray(
    rayOrigin,
    rayDirection,
    detHypot(range, targetHeight - fromHeight),
    coverLayer,
  ).length;
}

// Arrow keys only have eight headings. Give directional controls a narrow
// acquisition cone and prefer the closest target to the requested bearing.
export function aimAssist(app: App) {
  const physics = app.get(Physics3D);
  const bots = app.world.query(Read(Tactics), Read(Soldier), Read(Transform3D));
  return (at: Vec3, player: Fighter) => {
    const { aimX, aimZ } = player;
    // A small retention margin avoids dropping the last shot of a burst
    // whenever a strafing target straddles two adjacent keyboard directions.
    let best = 0.922;
    let locked = 0;
    bots.each((_, _mind, target, position) => {
      if (!target.health) return;
      const dx = position.x - at.x,
        dz = position.z - at.z;
      if (Math.abs(dx) > sight || Math.abs(dz) > sight) return;
      const range = detHypot(dx, dz);
      if (range < 0.001 || range > sight) return;
      const retained = target.slot === player.tracking ? 0.065 : 0;
      const score = (dx * aimX + dz * aimZ) / range - range * 0.0007 + retained;
      if (
        score <= best ||
        !spotted(physics, at.x, at.z, player, position.x, position.z, muzzleHeight, muzzleHeight)
      )
        return;
      player.aimX = dx / range;
      player.aimZ = dz / range;
      locked = target.slot;
      best = score;
    });
    player.tracking = locked;
  };
}
