import { expect, test } from "bun:test";
import { Read, Write } from "@takten/ecs";

import { Area2D, AreaMode } from "../areas";
import { RayCast2D, ShapeCast2D } from "../casts";
import { BodyType, RigidBody2D, SurfaceVelocity2D } from "../components";
import type { Contract } from "./scene";
import { Joint2D, JointKind, addJoint } from "../joints";
import { attachColliders, box, capsule, chain, circle, polygon, segment } from "../shapes";

export function rollbackTests({ scene, capabilities }: Contract): void {
  /** A messy pile with every shape and joint, a chain, a sensor, a one-way platform and a moving platform. */
  const pile = () => {
    const s = scene();
    s.fixed({ x: 0, y: 200 }, box(300, 10));
    s.fixed({ x: -300, y: 100, rotation: 0.2 }, box(10, 150));
    s.fixed({ x: 300, y: 100, rotation: -0.2 }, box(10, 150));
    s.fixed({ x: 100, y: 60 }, { ...box(60, 5), oneWay: true });
    s.fixed({ x: -80, y: 120 }, { ...circle(60), isSensor: true });
    s.body({ x: 0, y: 150 }, box(40, 5), { type: BodyType.Kinematic }, { vx: 20, angular: 0.5 });
    const rng = s.app.world.rng;
    const shapes = [circle(9), box(10, 7), capsule(6, 6), polygon([-10, 6, 0, -11, 12, 8])];
    for (let i = 0; i < 60; i++) {
      const collider = {
        ...shapes[i % 4]!,
        restitution: (i % 3) * 0.4,
        offsetX: i % 5 === 0 ? 3 : 0,
      };
      s.body(
        {
          x: rng.nextFloat() * 400 - 200,
          y: rng.nextFloat() * -400,
          rotation: rng.nextFloat() * 6,
        },
        collider,
        { bullet: i % 7 === 0 },
        { vx: rng.nextFloat() * 200 - 100 },
      );
    }
    const world = s.app.world;
    const belt = s.fixed({ x: 200, y: 185 }, box(30, 5));
    world.add(belt, SurfaceVelocity2D, { vx: -40 });
    const wind = s.fixed({ x: 0, y: 150 }, { ...box(40, 40), isSensor: true });
    world.add(wind, Area2D, {
      gravityMode: AreaMode.Combine,
      gravityX: 200,
      linearMode: AreaMode.Combine,
      linearDamping: 0.5,
    });
    const eye = s.fixed({ x: -280, y: 170 }, { ...circle(1), layer: 0 });
    world.add(eye, RayCast2D, { targetX: 560 });
    world.add(eye, ShapeCast2D, { ...circle(4), targetX: 560 });
    const ground = s.fixed({ x: 0, y: 0 }, { ...circle(1), layer: 0 });
    attachColliders(world, ground, chain([-290, 120, -230, 170, -170, 180, -120, 190]));
    const joined = (x: number, kind: number, options: object) => {
      const a = s.body({ x, y: -60 }, box(8, 5));
      const b = s.body({ x: x + 24, y: -60 }, null);
      attachColliders(s.app.world, b, [circle(6), segment(-6, -8, 6, 8, 2)]);
      addJoint(s.app.world, a, b, { kind, x: x + 12, y: -60, ...options });
      return a;
    };
    joined(-200, JointKind.Revolute, { limited: true, lower: -1, upper: 1 });
    joined(-140, JointKind.Weld, { hertz: 3, damping: 0.4 });
    joined(-80, JointKind.Prismatic, { limited: true, lower: -5, upper: 20, collide: true });
    joined(-20, JointKind.Groove, { axis: 1, hertz: 4, motorSpeed: 3, motorMax: 1e5 });
    joined(40, JointKind.Distance, { endX: 60, endY: -50, breakForce: 2e5 });
    const hanging = joined(120, JointKind.Revolute, {});
    addJoint(s.app.world, hanging, null, { kind: JointKind.Revolute, x: 115, y: -70 });
    return s;
  };

  test.if(capabilities.deterministic)(
    "the same world and steps give the same state and events",
    () => {
      const a = pile();
      const b = pile();
      for (let i = 0; i < 300; i++) {
        a.app.step();
        // Queries in between must not change anything.
        if (i % 3 === 0) b.physics.raycastAll(-300, 50, 300, 150);
        b.app.step();
        if (i % 20 === 0) expect(b.app.world.stateHash()).toBe(a.app.world.stateHash());
      }
      expect(b.app.world.stateHash()).toBe(a.app.world.stateHash());
      expect(a.log.length).toBeGreaterThan(50);
      expect(b.log).toEqual(a.log);
    },
  );

  test.if(capabilities.rollback)(
    "restoring a snapshot taken during contacts replays the same states and events",
    () => {
      const s = pile();
      s.app.stepN(90);
      const snapshot = s.app.world.snapshot();
      const run = () => {
        s.log = [];
        const hashes: number[] = [];
        for (let i = 0; i < 120; i++) {
          s.app.step();
          hashes.push(s.app.world.stateHash());
        }
        return { hashes, log: s.log, ray: s.physics.raycastAll(-300, 180, 300, 180) };
      };
      const first = run();
      expect(first.log.some((ev) => ev.type === "end")).toBe(true);
      s.app.world.restore(snapshot);
      expect(run()).toEqual(first);
      // Also in a world that never saw the steps before the snapshot.
      const other = pile();
      other.app.world.restore(snapshot);
      other.app.stepN(120);
      expect(other.app.world.stateHash()).toBe(first.hashes.at(-1)!);
      expect(other.log).toEqual(first.log);
    },
  );

  test.if(capabilities.rollback)(
    "a snapshot taken while bodies sleep restores into the same wake-up, also in a world that never ran",
    () => {
      const s = pile();
      const sleepers = () =>
        s.app.world
          .query(Read(RigidBody2D))
          .slots()
          .filter((slot) => s.app.world.readColumns(RigidBody2D).sleeping[slot] === 1).length;
      // A running motor or belt keeps the whole pile awake.
      s.app.world.query(Write(Joint2D)).each((_e, joint) => void (joint.motorSpeed = 0));
      s.app.world.query(Write(SurfaceVelocity2D)).each((_e, surface) => void (surface.vx = 0));
      s.app.stepN(1500);
      expect(sleepers()).toBeGreaterThan(50);
      const snapshot = s.app.world.snapshot();
      const run = (on: typeof s) => {
        on.log = [];
        const hashes: number[] = [];
        for (let i = 0; i < 240; i++) {
          if (i === 10) on.body({ x: 0, y: 0 }, circle(20), {}, { vx: 300, vy: 900 });
          on.app.step();
          hashes.push(on.app.world.stateHash());
        }
        return { hashes, log: on.log };
      };
      const first = run(s);
      s.app.world.restore(snapshot);
      expect(run(s)).toEqual(first);
      const other = pile();
      other.app.world.restore(snapshot);
      expect(run(other)).toEqual(first);
    },
  );
}
