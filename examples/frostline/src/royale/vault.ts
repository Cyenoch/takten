import type { Endpoint3D, MapRecipe3D } from "@takten/navigation/spatial";
import { detHypot } from "@takten/math";
import type { MotorState3D, PhysicsQueries3D, StaticMotor3D } from "@takten/physics3d";
import type { MotionProfile } from "./locomotion";

export type VaultLink = NonNullable<MapRecipe3D["links"]>[number];

/** Derive all heights from the selected capsule, including blocked stand-ups. */
export function coverPose(state: MotorState3D, profile: MotionProfile) {
  const extent = state.halfHeight + profile.radius;
  const top = state.center.y + extent;
  return { foot: state.center.y - extent, top, head: top - 0.14, muzzle: top - 0.32 };
}

function reaches(state: MotorState3D, profile: MotionProfile, end: Endpoint3D) {
  const [x, y, z] = end.point;
  return (
    detHypot(state.center.x - x, state.center.z - z) <= end.horizontal &&
    Math.abs(coverPose(state, profile).foot - y) <= end.vertical
  );
}

const solids = { layers: 1 };
const down = { x: 0, y: -1, z: 0 };

/** Qualify the pose only. Players and off-mesh links still submit the same ordinary jump. */
export function predictVault(
  physics: PhysicsQueries3D,
  motor: StaticMotor3D,
  profile: MotionProfile,
  start: MotorState3D,
  takeoff: MotorState3D,
  step: number,
  link?: VaultLink,
) {
  if (
    !start.grounded ||
    !takeoff.takeoff ||
    (link && (link.action !== "vault" || !reaches(start, profile, link.start)))
  )
    return;
  const { x, z } = takeoff.achievedVelocity;
  const speed = detHypot(x, z);
  if (!speed) return;
  const direction = { x: x / speed, y: 0, z: z / speed };
  const foot = coverPose(start, profile).foot;
  const origin = { ...start.center, y: foot + profile.vaultHeight / 2 };
  const reach = (2 * speed * profile.jump) / -profile.gravity;
  const lip = physics.ray(origin, direction, reach, solids)[0];
  if (!lip?.point) return;
  const top = physics.ray(
    {
      x: lip.point.x + direction.x * 0.01,
      y: foot + profile.vaultHeight + 0.1,
      z: lip.point.z + direction.z * 0.01,
    },
    down,
    profile.vaultHeight,
    solids,
  )[0];
  if (
    top?.collider !== lip.collider ||
    !top.point ||
    top.point.y - foot > profile.vaultHeight ||
    !top.normal ||
    top.normal.y < Math.SQRT1_2
  )
    return;
  const far = {
    x: lip.point.x + direction.x * (profile.vaultDepth + 0.01),
    y: origin.y,
    z: lip.point.z + direction.z * (profile.vaultDepth + 0.01),
  };
  const back = physics.ray(
    far,
    { x: -direction.x, y: 0, z: -direction.z },
    profile.vaultDepth + 0.01,
    solids,
  )[0];
  if (!back?.point || back.collider !== lip.collider || back.distance < 0.0099) return;
  const exit = lip.distance + profile.vaultDepth + 0.01 - back.distance + profile.radius;
  const maxSteps = Math.ceil((2 * profile.jump * 60) / -profile.gravity) + 3;
  let landing = takeoff;
  for (let i = 1; i <= maxSteps; i++) {
    const velocity = landing.achievedVelocity;
    landing = motor.advance(
      landing,
      { x: velocity.x, z: velocity.z, jump: true, acceleration: 0 },
      1 / 60,
    );
    if (landing.normals.some((n) => n.y < Math.SQRT1_2) || landing.support === lip.collider) return;
    if (!landing.grounded) continue;
    const progress =
      (landing.center.x - origin.x) * direction.x + (landing.center.z - origin.z) * direction.z;
    if (progress < exit || (link && !reaches(landing, profile, link.end))) return;
    return { obstacle: lip.collider, landingStep: step + i, landing };
  }
  return undefined;
}
