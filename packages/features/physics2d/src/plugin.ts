import { withCapacity, type CurrentApp, type Plugin } from "@takten/core";
import { Read } from "@takten/ecs";

import { CharacterSlide2D, planarMotors } from "./character";
import { CharacterMotor2D, assignMotorGeneration, MotorClaims2D, validateMotorBody } from "./motor";
import { Area2D } from "./areas";
import { RayCast2D, ShapeCast2D, castSystem } from "./casts";
import {
  CharacterController2D,
  Collider2D,
  Physics2DSettings,
  RigidBody2D,
  SurfaceVelocity2D,
  Velocity2D,
} from "./components";
import type { Physics2DDevice } from "./contract";
import { driveStep, driveSystem, KinematicDrive2D, type DriveSamplers } from "./drive";
import { ContactBegin2D, ContactEnd2D, JointBreak2D, SensorEnter2D, SensorExit2D } from "./events";
import { Joint2D, JointA, JointB, jointChecker } from "./joints";
import { Physics2D, StaticGround2D, providePhysics2d, type Physics2DBackend } from "./layer";
import { GroundTable } from "./queries/groundTable";
import type { StaticGround } from "./queries/staticGround";

export interface Physics2DOptions<E = never, R = never> {
  readonly motors?: boolean;
  readonly backend: Physics2DBackend<E, R>;
  /** Enable KinematicDrive2D with {} for pose targets, or supply path and clip samplers. */
  readonly drives?: DriveSamplers;
  /** Most chunks of static ground that can be loaded at once, 20 bytes of Arena each. Default: 4096, at most 65,535. */
  readonly maxGroundChunks?: number;
  /** Room in the Arena, part of every snapshot. Defaults: 64 ray casts, 32 shape casts, 64 characters and 128 drives when enabled. */
  readonly capacity?: {
    readonly rayCasts?: number;
    readonly shapeCasts?: number;
    readonly characters?: number;
    readonly drives?: number;
  };
  /** Initial `Physics2DSettings`; a top-down game sets `gravityY: 0`. */
  readonly settings?: {
    readonly gravityX?: number;
    readonly gravityY?: number;
    readonly substeps?: number;
    readonly unitsPerMeter?: number;
    readonly sleepTime?: number;
  };
}

export function physics2dPlugin<E = never, R = never>({
  backend,
  motors = false,
  maxGroundChunks = 4096,
  capacity = {},
  drives,
  settings,
}: Physics2DOptions<E, R>): Plugin<E, Exclude<R, CurrentApp>, Physics2D | StaticGround2D> {
  if (!Number.isInteger(maxGroundChunks) || maxGroundChunks < 1 || maxGroundChunks > 0xffff) {
    throw new Error(
      `[physics2d] maxGroundChunks must be an integer from 1 to 65535, got ${maxGroundChunks}`,
    );
  }
  const table = GroundTable.define(maxGroundChunks);
  return {
    name: "physics2d",
    requires: ["transform"],
    build(b) {
      b.component(
        Area2D,
        withCapacity("physics2d", "rayCasts", RayCast2D, capacity.rayCasts),
        withCapacity("physics2d", "shapeCasts", ShapeCast2D, capacity.shapeCasts),

        RigidBody2D,
        Velocity2D,
        Collider2D,
        withCapacity("physics2d", "characters", CharacterController2D, capacity.characters),
        CharacterSlide2D,
        Joint2D,
        SurfaceVelocity2D,
      )
        .relation(JointA, JointB)
        .resource(Physics2DSettings, table)
        .event(ContactBegin2D, ContactEnd2D, SensorEnter2D, SensorExit2D, JointBreak2D);
      if (motors) {
        b.component(withCapacity("physics2d", "characters", CharacterMotor2D, capacity.characters))
          .resource(MotorClaims2D)
          .onAdd(CharacterMotor2D, ({ world }, id) => {
            assignMotorGeneration(world, id);
          });
        b.system("characterMotion", "physics2d.motor", planarMotors);
      }
      if (drives) {
        b.component(withCapacity("physics2d", "drives", KinematicDrive2D, capacity.drives));
        b.onRemove(KinematicDrive2D, ({ world }, e, drive) => {
          if (drive.sampleStep < 0 || !world.has(e, Velocity2D)) return;
          const v = world.get(e, Velocity2D);
          if (v.vx === drive.vx && v.vy === drive.vy && v.angular === drive.angular)
            world.set(e, Velocity2D, { vx: 0, vy: 0, angular: 0 });
        });
        b.system("kinematicDrive", "physics2d.drive", (app) => driveSystem(app, drives));
      }
      backend.register?.(b);
      providePhysics2d(b, backend, table, settings);

      b.system("physics", "physics2d.step", (app) => {
        app.registerBudget("physics2d", "bodies", "count", app.world.maxEntities, () => ({
          used: app.world.componentCount(RigidBody2D),
          capacity: app.world.maxEntities,
        }));
        const device = app.get(Physics2D) as Physics2DDevice;
        const integrate = drives ? driveStep(app, device) : device.step.bind(device);
        const state = app.world.resource(Physics2DSettings);
        const ground = app.get(StaticGround2D) as StaticGround;
        const checkJoints = jointChecker(app.world);
        const actors = motors ? app.world.query(Read(CharacterMotor2D)) : undefined;
        return (world, dt) => {
          ground.commit();
          if (state.paused) return;
          checkJoints();
          // Later character systems can write velocity, even when the motor is frozen.
          actors?.each((entity, motor) => validateMotorBody(world, entity, motor.owner));
          integrate(dt);
        };
      });
      b.system("physics", "physics2d.casts", castSystem);
    },
  };
}
