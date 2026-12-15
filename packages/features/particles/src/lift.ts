import { Roll, roll } from "./kernel";
import type { ParticleLift } from "./playEffect";

export function flightSeconds(lift: ParticleLift, seed: number): number {
  const { speed, gravity } = lift;
  const launch =
    typeof speed === "number" ? speed : speed[0] + (speed[1] - speed[0]) * roll(seed, Roll.Lift);
  return (2 * launch) / gravity;
}

/** Height and velocity use the same ballistic arc, including at bounce boundaries. */
function sampleLift(lift: ParticleLift, seed: number, age: number, velocity: boolean): number {
  const flight = flightSeconds(lift, seed);
  const bounce = lift.bounce ?? 0;
  if (age < flight) return inArc(lift.gravity, age, flight, velocity);
  if (bounce === 0) return 0;
  if (bounce === 1) return inArc(lift.gravity, age % flight, flight, velocity);
  const total = flight / (1 - bounce);
  if (age >= total) return 0;
  const arc = Math.floor(Math.log1p(-age / total) / Math.log(bounce));
  const factor = bounce ** arc;
  return inArc(lift.gravity, age - total * (1 - factor), flight * factor, velocity);
}

export const heightAt = (lift: ParticleLift, seed: number, age: number): number =>
  sampleLift(lift, seed, age, false);

export const liftVelocityAt = (lift: ParticleLift, seed: number, age: number): number =>
  sampleLift(lift, seed, age, true);

function inArc(gravity: number, age: number, flight: number, velocity: boolean): number {
  return velocity
    ? gravity * (flight / 2 - age)
    : Math.max(0, (gravity / 2) * age * (flight - age));
}
