import {
  NULL_ENTITY,
  bool,
  defineComponent,
  eid,
  f64,
  isNullEntity,
  u8,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";
import { angleDelta, DET_TRIG_MAX } from "@takten/math";
import { ChildOf, CopyTransform, PrevGlobalTransform2D, Transform2D } from "@takten/transform";

import {
  BodyType,
  CharacterController2D,
  Physics2DSettings,
  RigidBody2D,
  Velocity2D,
} from "./components";
import type { Physics2DDevice } from "./contract";
import { bodyOf, frame, Frames, type Frame2D } from "./hierarchy";
import { Physics2D } from "./layer";

export const DriveSource2D = { Pose: 0, Path: 1, Clip: 2 } as const;
export const DrivePhase2D = { Released: 0, Placing: 1, Following: 2, Holding: 3 } as const;

/**
 * Drives a root kinematic body towards a separate simulation entity. Write its driver's Transform2D
 * during update, or select a path or clip sampler. Physics owns the deck's Transform2D and Velocity2D.
 */
export const KinematicDrive2D = defineComponent(
  "KinematicDrive2D",
  {
    /** Full simulation entity ID, including generation. */
    driver: eid(),
    source: u8(DriveSource2D.Pose),
    /** Place at the next target without crossing the gap. Cleared after sampling. */
    place: bool(false),
    phase: u8(DrivePhase2D.Released),
    boundDriver: eid(),
    boundSource: u8(DriveSource2D.Pose),
    sampleStep: f64(-1),
    solvedStep: f64(-1),
    targetX: f64(0),
    targetY: f64(0),
    targetRotation: f64(0),
    solvedX: f64(0),
    solvedY: f64(0),
    solvedRotation: f64(0),
    vx: f64(0),
    vy: f64(0),
    angular: f64(0),
  },
  { storage: "sparse", capacity: 128 },
);

type Pose = Pick<Frame2D, "x" | "y" | "rotation">;

/** The target starts in the driver's world frame. A first placement has no previous pose. */
export type DriveSampler2D = (
  app: App,
  platform: EntityId,
  driver: EntityId,
  target: Pose,
  previous: Readonly<Pose> | undefined,
) => "move" | "place" | "release";

export interface DriveSamplers {
  readonly path?: DriveSampler2D;
  readonly clip?: DriveSampler2D;
}

function fail(platform: EntityId, driver: EntityId, reason: string): never {
  throw new Error(`[physics2d] platform ${platform} KinematicDrive2D driver ${driver}: ${reason}`);
}

function validateFrame(world: World, platform: EntityId, driver: EntityId, entity: EntityId): Pose {
  if (!world.has(entity, Transform2D)) fail(platform, driver, `entity ${entity} needs Transform2D`);
  const t = world.get(entity, Transform2D);
  if (
    t.scaleX !== 1 ||
    t.scaleY !== 1 ||
    !Number.isFinite(Math.fround(t.x)) ||
    !Number.isFinite(Math.fround(t.y)) ||
    !(Math.abs(t.rotation) <= DET_TRIG_MAX)
  ) {
    fail(platform, driver, `entity ${entity} needs a finite rigid Transform2D with unit scale`);
  }
  return t;
}

function platformPose(world: World, body: EntityId, driver: EntityId): Pose {
  if (
    !world.has(body, RigidBody2D) ||
    world.getField(body, RigidBody2D, "type") !== BodyType.Kinematic ||
    !world.has(body, Velocity2D) ||
    !isNullEntity(world.getTarget(body, ChildOf))
  ) {
    fail(body, driver, "needs a root kinematic RigidBody2D with Velocity2D");
  }
  if (world.has(body, CharacterController2D))
    fail(body, driver, "conflicts with CharacterController2D");
  return validateFrame(world, body, driver, body);
}

function resetInterpolation(world: World, e: EntityId): void {
  if (world.has(e, PrevGlobalTransform2D)) world.set(e, PrevGlobalTransform2D, { valid: false });
  world.eachSource(e, ChildOf, (child) => resetInterpolation(world, child));
}

/** Follow CopyTransform writers and other driven decks back from a driver's world pose. */
export function driveCopies<Id>(parentOf: (id: Id) => Id | null, driverOf: (id: Id) => Id | null) {
  const sources = new Map<Id, Id[]>();
  const visited = new Set<Id>();

  function appendParents(dependencies: Id[], id: Id) {
    for (let at = parentOf(id); at !== null; at = parentOf(at)) dependencies.push(at);
  }

  function add(target: Id, writer: Id, global: boolean) {
    let dependencies = sources.get(target);
    if (!dependencies) {
      dependencies = [];
      sources.set(target, dependencies);
    }
    dependencies.push(writer);
    if (global) {
      // CopyTransform writes inverse(targetParentWorld) * writerWorld into the local pose.
      appendParents(dependencies, writer);
      appendParents(dependencies, target);
    }
  }

  function visitFrame(id: Id) {
    for (let at: Id | null = id; at !== null; at = parentOf(at)) visited.add(at);
  }

  function feedsBack(platform: Id, driver: Id): boolean {
    if (!sources.size) return false;
    visited.clear();
    visitFrame(driver);
    // Set iteration includes sources added while following a chain of copies.
    for (const target of visited) {
      if (target === platform) return true;
      const other = driverOf(target);
      if (other !== null) visitFrame(other);
      const writers = sources.get(target);
      if (writers) for (const writer of writers) visited.add(writer);
    }
    return false;
  }

  return { add, feedsBack, sources };
}

export function driveSystem(app: App, samplers: DriveSamplers) {
  const { world, phases } = app;
  const order = ["update", "kinematicDrive", "characterMotion", "physics"];
  for (let i = 1; i < order.length; i++) {
    if (
      phases.indexOf(order[i - 1]!) < 0 ||
      phases.indexOf(order[i]!) <= phases.indexOf(order[i - 1]!)
    ) {
      throw new Error(`[physics2d] KinematicDrive2D needs ${order.join(" → ")}`);
    }
  }
  const { kinematicLimits } = app.get(Physics2D) as Physics2DDevice;
  const settings = world.resource(Physics2DSettings);
  const drives = world.query(KinematicDrive2D);
  const [d] = drives.cursors;
  const riders = world.query(CharacterController2D);
  const copies = world.query(CopyTransform);
  const frames = new Frames(world);
  const copied = driveCopies<EntityId>(
    (entity) => {
      const parent = frames.parentOf(entity);
      return isNullEntity(parent) ? null : parent;
    },
    (entity) =>
      world.has(entity, KinematicDrive2D)
        ? world.getField(entity, KinematicDrive2D, "driver")
        : null,
  );
  // Scratch is overwritten in full before any request is committed, including after restore.
  const pending: (Frame2D & { phase: number; vx: number; vy: number; angular: number })[] = [];
  const path = app.components.get("PathFollow");
  const rootMotion = app.components.get("RootMotion2D");

  function sample(body: EntityId, dt: number, index: number) {
    const target = (pending[index] ??= {
      ...frame(),
      phase: DrivePhase2D.Released,
      vx: 0,
      vy: 0,
      angular: 0,
    });
    const { driver, source } = d;
    if (!kinematicLimits) fail(body, driver, "the physics backend has no kinematic drive support");
    const current = platformPose(world, body, driver);
    const velocity = world.get(body, Velocity2D);
    if (velocity.vx !== d.vx || velocity.vy !== d.vy || velocity.angular !== d.angular)
      fail(body, driver, "conflicting Velocity2D writer");
    if (
      d.solvedStep >= 0 &&
      (current.x !== d.solvedX || current.y !== d.solvedY || current.rotation !== d.solvedRotation)
    )
      fail(body, driver, "conflicting Transform2D writer");
    const changed = d.boundDriver !== driver || d.boundSource !== source;
    const place = changed || d.phase === DrivePhase2D.Released || d.place;
    let action: ReturnType<DriveSampler2D> = "move";
    if (!world.isAlive(driver)) {
      if (changed || isNullEntity(driver)) fail(body, driver, "expected a live simulation driver");
      action = "release";
    } else {
      for (let e = driver; !isNullEntity(e); e = world.getTarget(e, ChildOf)) {
        if (e === body) fail(body, driver, "driver ancestry cycle");
        if (world.has(e, RigidBody2D))
          fail(body, driver, `RigidBody2D on driver or parent ${e} also writes its pose`);
        validateFrame(world, body, driver, e);
      }
      if (copied.feedsBack(body, driver)) fail(body, driver, "CopyTransform creates a drive cycle");
      if (
        path &&
        (world.has(body, path) || (source !== DriveSource2D.Path && world.has(driver, path)))
      )
        fail(body, driver, "conflicting PathFollow writer");
      if (
        rootMotion &&
        (world.has(body, rootMotion) ||
          (source !== DriveSource2D.Clip && world.has(driver, rootMotion)))
      )
        fail(body, driver, "conflicting RootMotion2D writer");
      frames.of(driver, target);
      if (source !== DriveSource2D.Pose) {
        const sampler =
          source === DriveSource2D.Path
            ? samplers.path
            : source === DriveSource2D.Clip
              ? samplers.clip
              : undefined;
        if (!sampler) fail(body, driver, `missing simulation sampler for source ${source}`);
        action = sampler(app, body, driver, target, place ? undefined : current);
        if (action === "release" && changed)
          fail(body, driver, "expected a live simulation source");
      }
    }
    const released = action === "release";
    const placing = !released && (place || action === "place");
    if (released) Object.assign(target, current);
    const hold =
      !placing &&
      (released ||
        (target.x === d.targetX && target.y === d.targetY && target.rotation === d.targetRotation));
    const vx = placing || hold ? 0 : (target.x - current.x) / dt;
    const vy = placing || hold ? 0 : (target.y - current.y) / dt;
    const turn = placing || hold ? 0 : angleDelta(current.rotation, target.rotation);
    const maxSpeed = (kinematicLimits.metersPerSecond ?? Infinity) * settings.unitsPerMeter;
    if (
      !Number.isFinite(Math.fround(target.x)) ||
      !Number.isFinite(Math.fround(target.y)) ||
      !(Math.abs(target.rotation) <= DET_TRIG_MAX) ||
      !Number.isFinite(Math.fround(vx)) ||
      !Number.isFinite(Math.fround(vy)) ||
      vx * vx + vy * vy > maxSpeed * maxSpeed ||
      Math.abs(turn) > (kinematicLimits.radiansPerStep ?? Math.PI)
    ) {
      fail(
        body,
        driver,
        `target (${target.x}, ${target.y}, ${target.rotation}) exceeds solver limits at step ${app.stepIndex}, use place`,
      );
    }
    target.phase = released
      ? DrivePhase2D.Released
      : placing
        ? DrivePhase2D.Placing
        : vx === 0 && vy === 0 && turn === 0
          ? DrivePhase2D.Holding
          : DrivePhase2D.Following;
    target.vx = vx;
    target.vy = vy;
    target.angular = turn / dt;
  }

  return (_world: World, dt: number) => {
    const count = drives.count();
    if (!count) return;
    if (settings.paused) {
      // Absolute drivers can keep advancing during a physics pause. Skip their accumulated travel.
      // A clip already reports just the delta of the current step.
      drives.each((_body, drive) => {
        if (drive.source !== DriveSource2D.Clip) drive.place = true;
      });
      return;
    }
    copied.sources.clear();
    copies.each((writer, copy) => {
      if (!world.has(writer, Transform2D) || !world.has(copy.target, Transform2D)) return;
      if (!copy.position && !copy.rotation && !copy.scale) return;
      if (world.has(copy.target, KinematicDrive2D))
        fail(
          copy.target,
          world.getField(copy.target, KinematicDrive2D, "driver"),
          `conflicting CopyTransform on ${writer}`,
        );
      copied.add(copy.target, writer, copy.global);
    });
    // Validate every request before placing a single body.
    for (let i = 0; i < count; i++) sample(drives.seek(i), dt, i);
    let placed = false;
    for (let i = 0; i < count; i++) {
      const body = drives.seek(i);
      const target = pending[i]!;
      d.sampleStep = app.stepIndex;
      d.boundDriver = d.driver;
      d.boundSource = d.source;
      d.place = false;
      d.phase = target.phase;
      d.targetX = target.x;
      d.targetY = target.y;
      d.targetRotation = target.rotation;
      d.vx = target.vx;
      d.vy = target.vy;
      d.angular = target.angular;
      if (d.phase === DrivePhase2D.Placing) {
        frames.moveTo(body, target.x, target.y, target.rotation);
        resetInterpolation(world, body);
        placed = true;
      }
      world.set(body, Velocity2D, { vx: d.vx, vy: d.vy, angular: d.angular });
    }
    if (placed)
      riders.each((_entity, c) => {
        if (!c.grounded || !world.isAlive(c.ground)) return;
        const body = bodyOf(world, c.ground);
        if (
          !world.has(body, KinematicDrive2D) ||
          world.getField(body, KinematicDrive2D, "phase") !== DrivePhase2D.Placing
        )
          return;
        c.grounded = false;
        c.ground = NULL_ENTITY;
        c.groundTag = 0;
        c.groundNormalX = c.groundNormalY = 0;
        c.platformVx = c.platformVy = c.beltVx = c.beltVy = 0;
        c.groundX = c.groundY = c.groundRotation = 0;
      });
  };
}

export function driveStep(app: App, device: Physics2DDevice) {
  const { world } = app;
  const drives = world.query(KinematicDrive2D);
  return (dt: number) => {
    drives.each((e, d) => {
      if (d.sampleStep !== app.stepIndex)
        fail(e, d.driver, "kinematicDrive must run before physics");
      const pose = platformPose(world, e, d.driver);
      const placed = d.phase === DrivePhase2D.Placing;
      if (
        pose.x !== (placed ? d.targetX : d.solvedX) ||
        pose.y !== (placed ? d.targetY : d.solvedY) ||
        pose.rotation !== (placed ? d.targetRotation : d.solvedRotation)
      )
        fail(e, d.driver, "conflicting Transform2D writer after kinematicDrive");
      const v = world.get(e, Velocity2D);
      if (
        d.boundDriver !== d.driver ||
        d.source !== d.boundSource ||
        v.vx !== d.vx ||
        v.vy !== d.vy ||
        v.angular !== d.angular
      )
        fail(e, d.driver, "conflicting binding or Velocity2D writer after kinematicDrive");
    });
    device.step(dt);
    drives.each((e, d) => {
      const pose = world.get(e, Transform2D);
      d.solvedStep = app.stepIndex;
      d.solvedX = pose.x;
      d.solvedY = pose.y;
      d.solvedRotation = pose.rotation;
      const velocity = world.get(e, Velocity2D);
      d.vx = velocity.vx;
      d.vy = velocity.vy;
      d.angular = velocity.angular;
    });
  };
}
