import {
  defineEvent,
  NULL_ENTITY,
  type EntityId,
  type ComponentSnapshot,
  type ReadonlyCursor,
} from "@takten/ecs";
import type { Pose3D, Vec3 } from "@takten/math";
import type { CharacterController3D, Collider3D, Joint3D } from "./components";
import type { PhysicsQueries3D, QueryPose3D, CharacterMotion3D } from "./queries";
import type { MotorIntent3D } from "./motor";
import type { GeometryShape3D } from "./geometry";

export interface PhysicsPair3D {
  readonly a: EntityId;
  readonly b: EntityId;
  readonly bodyA: EntityId;
  readonly bodyB: EntityId;
  readonly sensor: boolean;
  readonly point?: Vec3;
  readonly normal?: Vec3;
  readonly impulse?: number;
}
export interface PhysicsEvent3D extends PhysicsPair3D {
  readonly kind: "contactBegin" | "contactEnd" | "sensorEnter" | "sensorExit";
  readonly subdivision: number;
}
function emptyPair(): PhysicsEvent3D {
  return {
    a: NULL_ENTITY,
    b: NULL_ENTITY,
    bodyA: NULL_ENTITY,
    bodyB: NULL_ENTITY,
    sensor: false,
    kind: "contactBegin",
    subdivision: 0,
  };
}
/** A single channel preserves subdivision order across event kinds and network confirmation. */
export const PhysicsTransition3D = defineEvent("PhysicsTransition3D", emptyPair);

export interface PhysicsStats3D {
  readonly stepIndex: number | undefined;
  readonly bodies: number;
  readonly colliders: number;
  readonly joints: number;
  readonly awake: number;
  readonly imageBytes: number;
  readonly capacity: number;
  readonly wasmBytes: number;
}

export interface PhysicsWork3D {
  candidates: number;
  /** Queries that exhausted candidate storage and scanned the complete collider set. */
  scratchFallbacks: number;
  narrowTests: number;
  earlyExits: number;
  /** Authoritative movements that consumed an exact prediction since device creation. */
  reusedSweeps: number;
  resultWrappers: number;
  /** Explicit query allocations (wrappers, fallback growth, full results), excluding binding internals. */
  jsAllocs: number;
  /** Rust allocator calls made during public queries, including internal temporaries. */
  wasmAllocs: number;
  wasmBytes: number;
  imageBytes: number;
  syncMs: number;
  motorMs: number;
  solveMs: number;
  captureMs: number;
}

export interface PhysicsDebug3D {
  readonly stepIndex: number;
  readonly colliders: readonly {
    readonly entity: EntityId;
    readonly body: EntityId;
    readonly pose: Pose3D;
    readonly sleeping: boolean;
    readonly collider: ComponentSnapshot<typeof Collider3D.schema>;
    readonly geometry?: GeometryShape3D;
  }[];
  readonly joints: readonly {
    readonly entity: EntityId;
    readonly bodyA: EntityId;
    readonly bodyB: EntityId;
    readonly anchorA: Vec3;
    readonly anchorB: Vec3;
    readonly joint: ComponentSnapshot<typeof Joint3D.schema>;
  }[];
  readonly pairs: readonly PhysicsPair3D[];
}
/** A completed step. Center is the body origin in metres, velocity is motor intent in m/s. */
export interface MotorState3D {
  readonly geometryRevision: number;
  readonly center: Readonly<Vec3>;
  readonly velocity: Readonly<Vec3>;
  readonly phase: "placement" | "supported" | "rising" | "falling";
  readonly grounded: boolean;
  readonly groundSurface: number;
  readonly source: "motor" | "velocity";
  readonly jumpHeld: boolean;
  readonly buffered: number;
  readonly grace: number;
  readonly releaseCut: boolean;
  readonly takeoff: boolean;
  readonly landed: boolean;
  /** Selected segment half-height, excluding the hemispheres. */
  readonly halfHeight: number;
  /** Travel excludes the change in center caused by resizing. */
  readonly achieved: Readonly<Vec3>;
  readonly achievedVelocity: Readonly<Vec3>;
  readonly support: EntityId;
  readonly supportNormal: Readonly<Vec3>;
  /** First blocking collider in travel order, or NULL_ENTITY. */
  readonly firstContact: EntityId;
  readonly normals: readonly Readonly<Vec3>[];
}

/** Settings used at a completed physics boundary, independent of pending edits. */
export interface MotorProfile3D {
  readonly settings: Omit<ReadonlyCursor<typeof CharacterController3D.schema>, "groundSurface">;
  readonly dt: number;
  readonly acceleration: number;
  readonly braking: number;
  readonly gravity: number;
  readonly generation: number;
  readonly jumpSpeed: number;
  readonly releaseSpeed: number;
  readonly bufferSteps: number;
  readonly graceSteps: number;
  readonly verticalLaunch: boolean;
}

export interface StaticMotor3D {
  /** Compatibility of fixed solids, solver and motion settings across hosts. */
  readonly geometryRevision: number;
  /** Authored acceleration in m/s². Pass zero for an immediate change of speed. */
  readonly acceleration: number;
  /** Read the latest committed state, including a possibly grounded placement. */
  checkpoint(): MotorState3D;
  /** Advance from the supplied checkpoint by one fixed step in seconds. */
  advance(state: MotorState3D, intent: MotorIntent3D, dt: number): MotorState3D;
  advance(
    state: MotorState3D,
    desiredX: number,
    desiredZ: number,
    acceleration: number,
    dt: number,
  ): MotorState3D;
}

export interface StaticMotionQueries3D {
  /** Bind a placed upright capsule against fixed solids. Reacquire after restore or replacement. */
  staticMotor(entity: EntityId): StaticMotor3D;
}

export interface Physics3DApi extends PhysicsQueries3D, StaticMotionQueries3D {
  readonly stepIndex: number | undefined;
  /** Current authored colliders in an edit viewport, independent of simulation commits. */
  readonly preview: PhysicsQueries3D | undefined;
  force(entity: EntityId, force: Vec3): void;
  torque(entity: EntityId, torque: Vec3): void;
  impulse(entity: EntityId, impulse: Vec3, point?: Vec3): void;
  wake(entity: EntityId): void;
  teleport(entity: EntityId, pose: QueryPose3D, velocity: "keep" | "clear"): void;
  target(entity: EntityId, pose: QueryPose3D): void;
  move(entity: EntityId, velocity: Vec3, jump?: boolean): void;
  displace(entity: EntityId, displacement: Vec3): void;
  character(entity: EntityId): CharacterMotion3D | undefined;
  pairs(): readonly PhysicsPair3D[];
  stats(): PhysicsStats3D;
  queryStats(): Readonly<PhysicsWork3D>;
  debug(): PhysicsDebug3D;
}
export interface CharacterMotors3D {
  /** Prepare per-step motor state before reconciliation. */
  prepare?(dt: number): void;
  /** Resolve once before a move, after excluding placements and checking the previous support. */
  resolve(
    entity: EntityId,
    supported: boolean,
    dt: number,
  ):
    | {
        velocity: Vec3;
        jump: boolean;
        halfHeight: number;
        staticEligible: boolean;
        generation: number;
      }
    | undefined;
  /** Publish each controller after the backend commits its transforms and contact state. */
  commit(entity: EntityId, motion: CharacterMotion3D, placed: boolean, dt: number): void;
}
export interface Physics3DDevice extends Physics3DApi {
  step(dt: number, motors?: CharacterMotors3D): void;
}
