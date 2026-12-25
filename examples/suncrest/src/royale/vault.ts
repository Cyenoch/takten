import type { EntityId } from "@takten/ecs";
import type { Endpoint3D, MapRecipe3D } from "@takten/navigation/spatial";
import { detHypot } from "@takten/math";
import type { MotorState3D, PhysicsQueries3D, StaticMotor3D } from "@takten/physics3d";
import type { MotionProfile } from "./locomotion";

export type VaultLink = NonNullable<MapRecipe3D["links"]>[number];

export const CLIMB_MAX_REACH = 4.2;
export const CLIMB_MIN_WALL_HEIGHT = 0.45;
export const CLIMB_WALL_MAX_NORMAL_Y = 0.35;
export const CLIMB_PROBE_REACH = 0.58;

export interface ClimbProbe {
  readonly collider: EntityId;
  readonly normalX: number;
  readonly normalZ: number;
  readonly wallX: number;
  readonly wallZ: number;
  readonly hasTop: boolean;
  readonly topY: number;
}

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
const up = { x: 0, y: 1, z: 0 };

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

/**
 * Probes forward chest/eye geometry for an Apex-style climbable wall & reachable ledge lip.
 * Rejects tiny curbs (< 0.45 m), walkable slopes (normal.y >= 0.35), overhangs, and low ceilings.
 */
export function probeClimbWall(
  physics: PhysicsQueries3D,
  state: MotorState3D,
  profile: MotionProfile,
  dirX: number,
  dirZ: number,
  maxReach = CLIMB_MAX_REACH,
): ClimbProbe | undefined {
  const dirLen = detHypot(dirX, dirZ);
  if (!(dirLen > 1e-4)) return undefined;
  const dx = dirX / dirLen;
  const dz = dirZ / dirLen;
  const { foot, top } = coverPose(state, profile);
  const extent = state.halfHeight + profile.radius;
  const standingHeight = (profile.standingHalfHeight + profile.radius) * 2;
  const probeRange = profile.radius + CLIMB_PROBE_REACH;
  const direction = { x: dx, y: 0, z: dz };

  // Chest probe first, then eye/head and shin probes so jumping near a ledge catches reliably.
  const heights = [foot + Math.min(1.05, extent * 1.15), top - 0.14, foot + 0.52];
  let wallHit: ReturnType<PhysicsQueries3D["ray"]>[number] | undefined;
  for (const py of heights) {
    const hit = physics.ray(
      { x: state.center.x, y: py, z: state.center.z },
      direction,
      probeRange,
      solids,
    )[0];
    if (hit && !hit.initialOverlap && hit.point && hit.normal) {
      wallHit = hit;
      break;
    }
  }
  if (!wallHit?.point || !wallHit.normal) return undefined;

  // Reject steep walkable slopes and ceilings/undersides.
  if (Math.abs(wallHit.normal.y) >= CLIMB_WALL_MAX_NORMAL_Y) return undefined;
  const nLen = detHypot(wallHit.normal.x, wallHit.normal.z);
  if (!(nLen > 1e-4)) return undefined;
  const nx = wallHit.normal.x / nLen;
  const nz = wallHit.normal.z / nLen;
  // Probe direction must push into the wall face.
  if (nx * dx + nz * dz > -0.35) return undefined;

  const inX = -nx;
  const inZ = -nz;
  const inward = { x: inX, y: 0, z: inZ };

  // Reject overhead ceiling directly above player before climbing.
  const headOrigin = { x: state.center.x, y: state.center.y, z: state.center.z };
  const ceiling = physics.ray(headOrigin, up, maxReach + standingHeight, solids)[0];
  const minClearY = Math.max(top + 0.65, foot + standingHeight + 0.25);
  if (ceiling?.point && ceiling.point.y < minClearY) return undefined;
  const maxClearY = ceiling?.point ? ceiling.point.y : foot + maxReach + standingHeight;

  // Reject overhanging upper lip jutting out closer than wall face or sloping downward.
  const upperProbeY = Math.min(wallHit.point.y + 0.55, maxClearY - 0.15);
  if (upperProbeY > wallHit.point.y + 0.1) {
    const upperHit = physics.ray(
      { x: state.center.x, y: upperProbeY, z: state.center.z },
      inward,
      probeRange,
      solids,
    )[0];
    if (
      upperHit &&
      upperHit.point &&
      (upperHit.distance < wallHit.distance - 0.12 ||
        (upperHit.normal && upperHit.normal.y < -0.35))
    ) {
      return undefined;
    }
  }

  // Probe downward past the wall face to detect a walkable ledge top within maxReach.
  const lipX = wallHit.point.x + inX * (profile.radius + 0.14);
  const lipZ = wallHit.point.z + inZ * (profile.radius + 0.14);
  const downStartY = Math.min(foot + maxReach, maxClearY - 0.08);
  const downDist = downStartY - (foot + 0.15);
  if (downDist > 0.1) {
    const topHit = physics.ray({ x: lipX, y: downStartY, z: lipZ }, down, downDist, solids)[0];
    if (topHit?.point && topHit.normal && topHit.normal.y >= Math.SQRT1_2) {
      const topY = topHit.point.y;
      if (topY - foot < CLIMB_MIN_WALL_HEIGHT) return undefined;
      // Ensure the path from wall face onto ledge top and standing headroom on top are unobstructed.
      const capCheckY = topY + profile.standingHalfHeight + profile.radius + 0.06;
      const blockedTop =
        physics.overlap(
          {
            shape: "capsule",
            radius: profile.radius * 0.9,
            halfHeight: profile.standingHalfHeight,
          },
          { x: lipX, y: capCheckY, z: lipZ },
          solids,
        ).length > 0;
      const lipForward = physics.ray(
        { x: state.center.x, y: topY + 0.35, z: state.center.z },
        inward,
        wallHit.distance + profile.radius + 0.14,
        solids,
      )[0];
      const hasTop = !blockedTop && (!lipForward || lipForward.distance > wallHit.distance + 0.12);
      if (hasTop) {
        return {
          collider: wallHit.collider,
          normalX: nx,
          normalZ: nz,
          wallX: wallHit.point.x,
          wallZ: wallHit.point.z,
          hasTop: true,
          topY,
        };
      }
      // If a ceiling/overhang directly blocks standing on top of this low wall, reject climb.
      if (topY - foot < 1.8) return undefined;
    }
  }

  return {
    collider: wallHit.collider,
    normalX: nx,
    normalZ: nz,
    wallX: wallHit.point.x,
    wallZ: wallHit.point.z,
    hasTop: false,
    topY: 0,
  };
}

/** Verifies unobstructed standing headroom on top of the ledge right before entering Phase 2 Mantle. */
export function probeMantleClearance(
  physics: PhysicsQueries3D,
  state: MotorState3D,
  profile: MotionProfile,
  normalX: number,
  normalZ: number,
  topY: number,
): boolean {
  const inX = -normalX;
  const inZ = -normalZ;
  const lipX = state.center.x + inX * (profile.radius + 0.45);
  const lipZ = state.center.z + inZ * (profile.radius + 0.45);
  const capY = topY + profile.standingHalfHeight + profile.radius + 0.06;
  const blocked = physics.overlap(
    { shape: "capsule", radius: profile.radius * 0.9, halfHeight: profile.standingHalfHeight },
    { x: lipX, y: capY, z: lipZ },
    solids,
  );
  if (blocked.length > 0) return false;
  const forwardBlock = physics.ray(
    { x: state.center.x, y: topY + 0.35, z: state.center.z },
    { x: inX, y: 0, z: inZ },
    profile.radius + 0.45,
    solids,
  )[0];
  return !forwardBlock;
}
