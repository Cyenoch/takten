import type { ReadonlyCursor } from "@takten/ecs";
import type { Pose3D } from "@takten/math";
import type {
  CharacterController3D,
  Collider3D,
  Joint3D,
  Physics3DSettings,
  RigidBody3D,
  Velocity3D,
} from "./components";
import type { CharacterMotor3D } from "./motor";
import type { MotorState3D } from "./contract";
import type { GeometryCatalog3D } from "./geometry";

type Body = ReadonlyCursor<typeof RigidBody3D.schema>;
type Collider = ReadonlyCursor<typeof Collider3D.schema>;
type Location = string | number;

export class Physics3DValidationError extends Error {
  constructor(
    readonly component: string,
    readonly field: string,
    readonly reason: string,
    at: Location,
  ) {
    super(`[physics3d] ${at} ${component}.${field}: ${reason}`);
  }
}

function finite(component: string, field: string, value: number, at: Location) {
  if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
    throw new Physics3DValidationError(component, field, "expected a finite float32", at);
  }
}

function positive(component: string, field: string, value: number, at: Location) {
  finite(component, field, value, at);
  if (!(Math.fround(value) > 0))
    throw new Physics3DValidationError(component, field, "must be positive", at);
}

function range(component: string, field: string, value: number, at: Location, max = Infinity) {
  finite(component, field, value, at);
  if (value < 0 || value > max) {
    throw new Physics3DValidationError(
      component,
      field,
      max === Infinity ? "must be nonnegative" : `expected 0 to ${max}`,
      at,
    );
  }
}

function mask(component: string, field: string, value: number, max: number, at: Location) {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Physics3DValidationError(
      component,
      field,
      `expected an integer from 0 to ${max}`,
      at,
    );
  }
}

function unit(
  component: string,
  field: string,
  x: number,
  y: number,
  z: number,
  w: number,
  at: Location,
) {
  const norm = x * x + y * y + z * z + w * w;
  if (!(Math.abs(norm - 1) <= 1e-5)) {
    throw new Physics3DValidationError(component, field, "expected a unit quaternion", at);
  }
}

export function validatePhysics3DSettings(
  settings: ReadonlyCursor<typeof Physics3DSettings.schema>,
  at: Location = "world",
): void {
  const name = "Physics3DSettings";
  finite(name, "gravityX", settings.gravityX, at);
  finite(name, "gravityY", settings.gravityY, at);
  finite(name, "gravityZ", settings.gravityZ, at);
  if (
    !Number.isInteger(settings.substeps) ||
    settings.substeps < 1 ||
    settings.substeps > 0xffffffff
  ) {
    throw new Physics3DValidationError(name, "substeps", "expected a positive uint32", at);
  }
}

export function validateRigidPose3D(pose: Pose3D, at: Location): void {
  const name = "Transform3D";
  finite(name, "x", pose.x, at);
  finite(name, "y", pose.y, at);
  finite(name, "z", pose.z, at);
  unit(name, "qw", pose.qx, pose.qy, pose.qz, pose.qw, at);
  if (pose.scaleX !== 1)
    throw new Physics3DValidationError(name, "scaleX", "physics requires unit scale", at);
  if (pose.scaleY !== 1)
    throw new Physics3DValidationError(name, "scaleY", "physics requires unit scale", at);
  if (pose.scaleZ !== 1)
    throw new Physics3DValidationError(name, "scaleZ", "physics requires unit scale", at);
}

export function validateRigidBody3D(body: Body, at: Location): void {
  const name = "RigidBody3D";
  finite(name, "gravityScale", body.gravityScale, at);
  range(name, "linearDamping", body.linearDamping, at);
  range(name, "angularDamping", body.angularDamping, at);
  mask(name, "lockTranslations", body.lockTranslations, 7, at);
  mask(name, "lockRotations", body.lockRotations, 7, at);
}

export function validateVelocity3D(
  value: ReadonlyCursor<typeof Velocity3D.schema>,
  at: Location,
): void {
  finite("Velocity3D", "x", value.x, at);
  finite("Velocity3D", "y", value.y, at);
  finite("Velocity3D", "z", value.z, at);
  finite("Velocity3D", "wx", value.wx, at);
  finite("Velocity3D", "wy", value.wy, at);
  finite("Velocity3D", "wz", value.wz, at);
}

export function validateCollider3D(
  c: Collider,
  body: Body["type"],
  catalog: GeometryCatalog3D,
  at: Location,
): void {
  const name = "Collider3D";
  finite(name, "x", c.x, at);
  finite(name, "y", c.y, at);
  finite(name, "z", c.z, at);
  unit(name, "qw", c.qx, c.qy, c.qz, c.qw, at);
  range(name, "density", c.density, at);
  range(name, "friction", c.friction, at);
  range(name, "restitution", c.restitution, at, 1);
  mask(name, "membership", c.membership, 0xffff, at);
  mask(name, "filter", c.filter, 0xffff, at);
  switch (c.shape) {
    case "box":
      positive(name, "hx", c.hx, at);
      positive(name, "hy", c.hy, at);
      positive(name, "hz", c.hz, at);
      break;
    case "capsule":
    case "cylinder":
      positive(name, "radius", c.radius, at);
      positive(name, "halfHeight", c.halfHeight, at);
      break;
    case "sphere":
      positive(name, "radius", c.radius, at);
      break;
    default: {
      const shape = catalog.shapes[c.geometry];
      if (shape?.kind !== c.shape) {
        throw new Physics3DValidationError(
          name,
          "geometry",
          `expected a named ${c.shape}, got ${shape?.name ?? c.geometry}`,
          at,
        );
      }
      if (c.shape !== "hull" && body !== "fixed") {
        throw new Physics3DValidationError(name, "shape", `${c.shape} requires a fixed body`, at);
      }
    }
  }
}

export function validateJoint3D(j: ReadonlyCursor<typeof Joint3D.schema>, at: Location): void {
  const name = "Joint3D";
  for (const field of [
    "ax",
    "ay",
    "az",
    "bx",
    "by",
    "bz",
    "axisX",
    "axisY",
    "axisZ",
    "min",
    "max",
    "targetPosition",
    "targetVelocity",
  ] as const) {
    finite(name, field, j[field], at);
  }
  unit(name, "aqw", j.aqx, j.aqy, j.aqz, j.aqw, at);
  unit(name, "bqw", j.bqx, j.bqy, j.bqz, j.bqw, at);
  if (j.type === "fixed" || j.type === "spherical") {
    if (j.motor || j.limited)
      throw new Physics3DValidationError(
        name,
        j.motor ? "motor" : "limited",
        "requires a revolute or prismatic joint",
        at,
      );
  } else if (!(Math.fround(j.axisX) || Math.fround(j.axisY) || Math.fround(j.axisZ))) {
    throw new Physics3DValidationError(name, "axisY", "the joint axis must be nonzero", at);
  }
  if (j.limited && j.max < j.min)
    throw new Physics3DValidationError(name, "max", "must be at least min", at);
  range(name, "stiffness", j.stiffness, at);
  range(name, "damping", j.damping, at);
  if (j.motor) positive(name, "maxForce", j.maxForce, at);
  else range(name, "maxForce", j.maxForce, at);
}

export function validateCharacterMotor3D(
  motor: ReadonlyCursor<typeof CharacterMotor3D.schema>,
  at: Location,
) {
  for (const key of [
    "acceleration",
    "braking",
    "gravityScale",
    "jumpSpeed",
    "releaseSpeed",
  ] as const)
    range("CharacterMotor3D", key, motor[key], at);
  finite("CharacterMotor3D", "heading", motor.heading, at);
}

export function validateMotorIntent3D(at: Location, x: number, z: number, acceleration: number) {
  finite("CharacterMotor3D", "desiredX", x, at);
  finite("CharacterMotor3D", "desiredZ", z, at);
  range("CharacterMotor3D", "acceleration", acceleration, at);
}

const unsupportedSettings = [
  "frozen",
  "jumpSpeed",
  "releaseSpeed",
  "bufferSteps",
  "graceSteps",
  "buffered",
  "grace",
  "jumpHeld",
  "verticalLaunch",
  "replacePlanar",
] as const;

export function staticMotorDependency3D(
  motor: ReadonlyCursor<typeof CharacterMotor3D.schema>,
  step: number,
) {
  for (const field of unsupportedSettings) if (motor[field]) return field;
  if (motor.rootStep && motor.rootStep >= step) return "rootStep";
  return undefined;
}

export function validateMotorState3D(at: Location, state: MotorState3D, revision: number) {
  const name = "MotorState3D";
  if (state?.geometryRevision !== revision)
    throw new Physics3DValidationError(name, "geometryRevision", "incompatible checkpoint", at);
  finite(name, "center.x", state.center?.x, at);
  finite(name, "center.y", state.center?.y, at);
  finite(name, "center.z", state.center?.z, at);
  finite(name, "velocity.x", state.velocity?.x, at);
  finite(name, "velocity.y", state.velocity?.y, at);
  finite(name, "velocity.z", state.velocity?.z, at);
  if (typeof state.grounded !== "boolean")
    throw new Physics3DValidationError(name, "grounded", "expected a boolean", at);
  const expected = state.grounded ? "supported" : state.velocity.y > 0 ? "rising" : "falling";
  if (state.phase !== "placement" && state.phase !== expected)
    throw new Physics3DValidationError(name, "phase", "inconsistent with ground or velocity", at);
}

export function validateCharacterController3D(
  c: ReadonlyCursor<typeof CharacterController3D.schema>,
  at: Location,
): void {
  const name = "CharacterController3D";
  positive(name, "skin", c.skin, at);
  positive(name, "mass", c.mass, at);
  const vertical = Math.fround(Math.PI / 2);
  range(name, "maxSlope", c.maxSlope, at, vertical);
  range(name, "minSlide", c.minSlide, at, vertical);
  range(name, "stepHeight", c.stepHeight, at);
  range(name, "stepWidth", c.stepWidth, at);
  range(name, "snap", c.snap, at);
}
