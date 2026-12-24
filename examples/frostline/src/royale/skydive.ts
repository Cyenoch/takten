import type { flight } from "@project/tables";
import { NULL_ENTITY, type Cursor, type EntityId, type World } from "@takten/ecs";
import { angleDelta, detAtan2, detCos, detHypot, detSin, v2, wrapAngle } from "@takten/math";
import type { MotorState3D, PhysicsQueries3D, StaticMotor3D } from "@takten/physics3d";
import type { MainTableRef } from "@takten/tables";
import { Action, Intent, Motion, buttons } from "./control";
import type { MotionProfile } from "./locomotion";
import { Member } from "./match";

export type FlightProfile = typeof flight extends MainTableRef<string, infer Row> ? Row : never;
export type Steering = Pick<Cursor<typeof Intent.schema>, "moveX" | "moveZ" | "pitch">;
const dt = 1 / 60;
const down = { x: 0, y: -1, z: 0 };

/** Resolve all courses before advancing any squad member, using the last committed formation. */
export function flightCourse(world: World, actor: EntityId): Steering {
  const { levels, moveX, moveZ, pitch } = world.get(actor, Intent);
  world.set(actor, Action, {
    previousLevels: levels,
    suppressedLevels: levels & (buttons.jump | buttons.fire | buttons.ads),
  });
  const leader = world.getField(actor, Motion, "follow");
  if (leader) {
    if (
      !(levels & buttons.detach) &&
      world.has(leader, Member) &&
      world.getField(leader, Member, "controller") !== "retired" &&
      world.getField(leader, Motion, "phase") === "descending"
    ) {
      return world.get(leader, Intent);
    }
    world.setField(actor, Motion, "follow", NULL_ENTITY);
  }
  return { moveX, moveZ, pitch };
}

function clearance(
  physics: PhysicsQueries3D,
  state: MotorState3D,
  radius: number,
  dx: number,
  dz: number,
) {
  const { x, y, z } = state.center;
  // Sweep the footprint spanning this step, so a lip between samples also starts the flare.
  const hits = physics.sweep(
    { shape: "box", hx: radius + Math.abs(dx) / 2, hy: 0.01, hz: radius + Math.abs(dz) / 2 },
    { x: x + dx / 2, y, z: z + dz / 2 },
    down,
    512,
    { layers: 1 },
  );
  const support = hits.find((hit) => hit.normal && hit.normal.y >= Math.SQRT1_2);
  if (!support)
    throw new Error("Frostline: no landing support below (" + x + ", " + y + ", " + z + ")");
  return Math.max(0, support.distance + 0.01 - state.halfHeight - radius);
}

export function skydiveStep(
  physics: PhysicsQueries3D,
  motor: StaticMotor3D,
  state: MotorState3D,
  motion: Cursor<typeof Motion.schema>,
  course: Steering,
  step: number,
  body: MotionProfile,
  profile: FlightProfile,
) {
  if (motion.phase !== "descending" && motion.phase !== "braking")
    throw new Error("Cannot skydive in " + motion.phase);
  const { center, velocity } = state;
  const launch = state.source !== "velocity";
  let speed = launch ? profile.forward : detHypot(velocity.x, velocity.z);
  let descent = launch ? profile.descent : -velocity.y;
  const braking = motion.phase === "braking";
  if (!braking) {
    motion.pitch = v2.clamp(course.pitch, 0, 32767);
    const dive = motion.pitch / 32767;
    const turn = ((profile.turn * Math.PI) / 180) * dt;
    motion.bank = 0;
    if (course.moveX || course.moveZ) {
      const change = angleDelta(motion.yaw, detAtan2(-course.moveX, -course.moveZ));
      motion.bank = v2.clamp(change / turn, -1, 1);
      motion.yaw = wrapAngle(motion.yaw + v2.clamp(change, -turn, turn));
    }
    const limit = profile.verticalAcceleration * dt;
    descent += v2.clamp(profile.descent + profile.diveGain * dive - descent, -limit, limit);
    speed += v2.clamp(
      profile.forward + profile.forwardGain * dive - speed,
      -profile.drag * dt,
      profile.acceleration * dt,
    );
  }
  const x = -detSin(motion.yaw);
  const z = -detCos(motion.yaw);
  const remaining =
    clearance(physics, state, body.radius, x * speed * dt, z * speed * dt) - descent * dt;
  if (!braking && remaining <= profile.flare) {
    motion.phase = "braking";
    motion.since = step;
    motion.flareX = center.x;
    motion.flareY = center.y;
    motion.flareZ = center.z;
    motion.follow = NULL_ENTITY;
    motion.pitch = 0;
  }
  if (motion.phase === "braking") {
    speed = Math.max(0, speed - profile.brake * dt);
    const safe = Math.sqrt(
      profile.touchdown * profile.touchdown + 2 * profile.verticalBrake * Math.max(0, remaining),
    );
    descent = Math.min(launch ? profile.descent : -velocity.y, descent, safe);
  }
  const edge = 256 - body.radius;
  const intent = {
    kind: "velocity" as const,
    x: v2.clamp(x * speed, (-edge - center.x) / dt, (edge - center.x) / dt),
    z: v2.clamp(z * speed, (-edge - center.z) / dt, (edge - center.z) / dt),
    y: -descent,
  };
  let next = motor.advance(state, intent, dt);
  // Contact can occur at skin distance or at a rising edge before the vertical cast reaches zero.
  if (next.grounded && descent > profile.touchdown) {
    intent.y = -profile.touchdown;
    next = motor.advance(state, intent, dt);
  }
  motion.travelX = next.achievedVelocity.x;
  motion.travelZ = next.achievedVelocity.z;
  if (next.grounded) {
    motion.phase = "touchdown";
    motion.since = motion.landedAt = step;
    motion.follow = NULL_ENTITY;
  }
  return { intent, next };
}
