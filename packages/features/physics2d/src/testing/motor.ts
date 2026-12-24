import { describe, expect, test } from "bun:test";
import { entitySlot } from "@takten/ecs";
import { Transform2D, addTransform } from "@takten/transform";
import { moveAndSlide } from "../character";
import {
  BodyType,
  CharacterController2D,
  Collider2D,
  Physics2DSettings,
  PlatformLeave,
  SurfaceVelocity2D,
  Velocity2D,
} from "../components";
import type { Physics2DBackend } from "../contract";
import {
  CharacterMotor2D,
  claimMotor2D,
  displaceMotor2D,
  driveMotor2D,
  releaseMotor2D,
} from "../motor";
import { attachColliders, box, circle } from "../shapes";
import { StaticGround2D } from "../staticGround";
import { Scene } from "./scene";

export function motorTests(backend: () => Physics2DBackend) {
  describe("planar motor", () => {
    const idle = { x: 0, y: 0 };
    function platformer(y = -5.5) {
      const scene = new Scene(backend(), { gravityY: 3600 }, undefined, { motors: true });
      const { app } = scene;
      const { world } = app;
      const hero = scene.body({ x: 0, y }, box(5, 5), { type: BodyType.Kinematic });
      world.add(hero, CharacterController2D);
      world.add(hero, CharacterMotor2D, { jumpSpeed: 360, bufferSteps: 2, graceSteps: 2 });
      const read = () => world.get(hero, CharacterMotor2D);
      const { generation } = read();
      const jump = () => {
        driveMotor2D(world, hero, generation, { ...idle, jump: true });
        app.step();
      };
      return { scene, app, world, hero, read, jump, generation };
    }

    test("reattaching a planar motor revokes earlier writers across rollback", () => {
      const { scene, world, hero, read, generation } = platformer();
      const other = scene.body(idle, box(1, 1), { type: BodyType.Kinematic });
      world.add(other, CharacterController2D);
      world.add(other, CharacterMotor2D);
      expect(driveMotor2D(world, other, generation, idle)).toBeFalse();
      const old = claimMotor2D(world, hero, 2);
      world.remove(hero, CharacterMotor2D);
      const detached = world.snapshot();
      const remount = () => {
        world.add(hero, CharacterMotor2D, { buffered: 2, pendingX: 4 });
        const mounted = read();
        expect(mounted).toMatchObject({ buffered: 2, pendingX: 4 });
        expect(mounted.generation).toBeGreaterThan(old);
        expect(driveMotor2D(world, hero, generation, idle)).toBeFalse();
        expect(releaseMotor2D(world, hero, old)).toBeFalse();
        const manual = claimMotor2D(world, hero, 1);
        expect(releaseMotor2D(world, hero, mounted.generation)).toBeFalse();
        expect(driveMotor2D(world, hero, manual, { x: 60, y: 0 })).toBeTrue();
        expect(driveMotor2D(world, hero, old, idle)).toBeFalse();
        return [mounted.generation, manual];
      };
      const current = remount();
      world.restore(detached);
      expect(releaseMotor2D(world, hero, old)).toBeFalse();
      expect(driveMotor2D(world, hero, old, idle)).toBeFalse();
      expect(remount()).toEqual(current);
      scene.dispose();
    });

    test("top-down child filtering, ellipse, steering handoff and a single displacement", () => {
      const scene = new Scene(backend(), {}, undefined, { motors: true });
      const { app } = scene;
      const { world } = app;
      const hero = scene.body(
        idle,
        { ...circle(2), layer: 1, mask: 2 },
        { type: BodyType.Kinematic },
      );
      world.add(hero, CharacterController2D, { upY: 0 });
      world.add(hero, CharacterMotor2D, { yRatio: 0.5 });
      const initial = world.getField(hero, CharacterMotor2D, "generation");
      attachColliders(world, hero, [circle(2)], { offsetX: 5, layer: 4, mask: 8 });
      scene.fixed({ x: 15, y: 0 }, { ...box(1, 10), layer: 8, mask: 4 });
      driveMotor2D(world, hero, initial, { x: -300, y: 0 });
      const generation = claimMotor2D(world, hero, 4);
      expect(releaseMotor2D(world, hero, initial)).toBeFalse();
      driveMotor2D(world, hero, generation, { x: 600, y: 60 });
      expect(() => driveMotor2D(world, hero, generation, idle)).toThrow(/duplicate.*owner 4/);
      expect(() => moveAndSlide(app, hero)).toThrow(/moveAndSlide.*owner 4/);
      displaceMotor2D(world, hero, { x: 0, y: 2 });
      app.step();
      expect(scene.at(hero).x).toBeCloseTo(6.5, 3);
      expect(scene.at(hero).y).toBeCloseTo(3, 3);
      expect(world.get(hero, CharacterController2D).vy).toBeCloseTo(60);
      app.step();
      expect(scene.at(hero).y).toBeCloseTo(3, 3);
      expect(world.get(hero, CharacterMotor2D).gait).toBeCloseTo(0);
      scene.dispose();
    });

    test("binding after a direct slide cannot spend a second solve in the same step", () => {
      const scene = new Scene(backend(), {}, undefined, { motors: true });
      const { app } = scene;
      const { world } = app;
      const hero = scene.body(idle, box(1, 1), { type: BodyType.Kinematic });
      world.add(hero, CharacterController2D, { upY: 0, vx: 60 });
      const initial = world.snapshot();
      moveAndSlide(app, hero);
      expect(scene.at(hero).x).toBeCloseTo(1);
      const moved = world.snapshot();
      world.restore(initial);
      world.add(hero, CharacterMotor2D);
      app.step();
      expect(scene.at(hero).x).toBeCloseTo(0);
      const attach = (remount: boolean) => {
        if (remount) {
          world.remove(hero, CharacterController2D);
          world.add(hero, CharacterController2D, { upY: 0 });
        }
        world.add(hero, CharacterMotor2D);
        const generation = world.getField(hero, CharacterMotor2D, "generation");
        driveMotor2D(world, hero, generation, { x: 60, y: 0 });
        expect(() => app.step()).toThrow(/moveAndSlide.*CharacterMotor2D/);
        expect(scene.at(hero).x).toBeCloseTo(1);
      };
      for (const remount of [false, true]) {
        world.restore(moved);
        attach(remount);
        world.restore(initial);
        moveAndSlide(app, hero);
        attach(remount);
      }
      world.restore(moved);
      world.destroyImmediate(hero);
      const next = scene.body(idle, box(1, 1), { type: BodyType.Kinematic });
      expect(entitySlot(next)).toBe(entitySlot(hero));
      world.add(next, CharacterController2D, { upY: 0, vx: 60 });
      moveAndSlide(app, next);
      expect(scene.at(next).x).toBeCloseTo(1);
      scene.dispose();
    });

    for (const frozen of [false, true]) {
      test(`reject a ${frozen ? "frozen" : "late"} Velocity2D writer before integration`, () => {
        const scene = new Scene(backend(), {}, undefined, { motors: true });
        const { app } = scene;
        const { world } = app;
        const hero = scene.body(idle, box(1, 1), { type: BodyType.Kinematic });
        world.add(hero, CharacterController2D, { upY: 0 });
        world.add(hero, CharacterMotor2D, { frozen });
        const generation = claimMotor2D(world, hero, 7);
        const write = () => {
          expect(scene.at(hero).x).toBe(frozen ? 0 : 1);
          world.set(hero, Velocity2D, { vx: 60 });
        };
        if (frozen) write();
        else {
          driveMotor2D(world, hero, generation, { x: 60, y: 0 });
          scene.characterMotion = write;
        }
        const before = world.snapshot();
        expect(() => app.step()).toThrow(
          new RegExp(`${hero} Velocity2D.*CharacterMotor2D owner 7`),
        );
        if (!frozen) {
          expect(world.restoreStatus).toBe("faulted");
          expect(() => app.step()).toThrow(/faulted/);
          world.restore(before);
        }
        expect(world.snapshot()).toEqual(before);
        expect(scene.at(hero).x).toBe(0);
        expect(world.getField(hero, CharacterMotor2D, "achievedX")).toBe(0);
        scene.dispose();
      });
    }

    test("reject a motor on a dynamic body before movement", () => {
      const scene = new Scene(backend(), {}, undefined, { motors: true });
      const id = scene.body(idle, box(1, 1));
      scene.app.world.add(id, CharacterMotor2D);
      expect(() => scene.app.step()).toThrow(/CharacterMotor2D requires a kinematic/);
      scene.dispose();
    });

    for (const age of [2, 3]) {
      test(`jump buffer at age ${age} across freeze, pause and restore`, () => {
        const { scene, app, world, hero, read, jump } = platformer(age === 2 ? -7 : -10);
        scene.fixed({ x: 0, y: 5 }, box(50, 5));
        jump();
        world.set(hero, CharacterMotor2D, { frozen: true });
        app.stepN(4);
        world.set(hero, CharacterMotor2D, { frozen: false });
        world.resource(Physics2DSettings).paused = true;
        app.stepN(4);
        world.resource(Physics2DSettings).paused = false;
        expect(read().buffered).toBe(2);
        const snapshot = world.snapshot();
        const finish = () => {
          app.stepN(age);
          expect(read().takeoff).toBe(age === 2);
          return world.stateHash();
        };
        const hash = finish();
        world.restore(snapshot);
        expect(finish()).toBe(hash);
        scene.dispose();
      });
      test(`ledge grace decision ${age}, held jump cannot repeat`, () => {
        const { scene, app, world, hero, read, jump } = platformer();
        const floor = scene.fixed({ x: 0, y: 5 }, box(50, 5));
        app.step();
        displaceMotor2D(world, hero, { x: 70, y: 0 });
        app.step();
        expect(world.get(hero, CharacterController2D).grounded).toBeFalse();
        app.stepN(age - 1);
        jump();
        expect(read().takeoff).toBe(age === 2);
        world.set(floor, Transform2D, { x: 70, y: 25 });
        for (let i = 0; i < 30; i++) {
          jump();
          expect(read().takeoff).toBeFalse();
        }
        expect(world.get(hero, CharacterController2D).grounded).toBeTrue();
        scene.dispose();
      });
    }

    test("dropping through a one-way floor cancels the buffered action and grace on rewind", () => {
      const { scene, world, hero, app, jump, read } = platformer();
      scene.fixed({ x: 0, y: 5 }, { ...box(40, 5), oneWay: true });
      const lower = scene.fixed({ x: 0, y: 36 }, box(40, 5));
      app.step();
      expect(world.get(hero, CharacterController2D).grounded).toBeTrue();
      const checkpoint = world.snapshot();
      const drop = () => {
        world.set(hero, CharacterController2D, { dropThrough: true });
        jump();
        expect(read()).toMatchObject({ grace: 0, buffered: 0, takeoff: false });
        app.stepN(6);
        world.set(hero, CharacterController2D, { dropThrough: false });
        app.stepN(5);
        expect(world.get(hero, CharacterController2D).ground).toBe(lower);
        return world.stateHash();
      };
      const hash = drop();
      world.restore(checkpoint);
      expect(drop()).toBe(hash);
      scene.dispose();
    });

    test("release caps the rise, and only a clear two-leg sweep corrects a lip", () => {
      function rise(lip: number, side = false, hold = true) {
        const { scene, world, hero, app, jump, read } = platformer();
        scene.fixed({ x: 0, y: 5 }, box(50, 5));
        if (lip) scene.fixed({ x: 15.5 - lip, y: -16 }, box(10, 2));
        if (side) scene.fixed({ x: -7, y: -8 }, box(1, 9));
        world.set(hero, CharacterMotor2D, { releaseSpeed: 90, cornerLimit: 2 });
        app.step();
        jump();
        const first = read();
        let apex = scene.at(hero).y;
        for (let i = 0; i < 8; i++) {
          if (hold) jump();
          else app.step();
          apex = Math.min(apex, scene.at(hero).y);
        }
        scene.dispose();
        return { first, apex };
      }
      expect(rise(0, false, false).apex).toBeGreaterThan(rise(0).apex + 5);
      const clear = rise(0.9);
      expect(clear.first.correctionX).toBeCloseTo(-1);
      expect(clear.first.gait).toBeCloseTo(0);
      expect(clear.apex).toBeCloseTo(rise(0).apex);
      for (const blocked of [rise(0.9, true), rise(2.1)]) {
        expect(blocked.first.correctionX).toBe(0);
        expect(blocked.apex).toBeGreaterThan(clear.apex + 5);
      }
    });

    for (const change of ["removed", "sensor", "masked"] as const) {
      test(`a ${change} support cannot launch a rider or lend leave velocity`, () => {
        const { scene, app, world, hero, read, jump } = platformer();
        const deck = scene.body({ x: 0, y: 5 }, box(100, 5), { type: BodyType.Kinematic });
        world.set(hero, CharacterMotor2D, { graceSteps: 0 });
        app.step();
        expect(world.get(hero, CharacterController2D).ground).toBe(deck);
        if (change === "removed") world.remove(deck, Collider2D);
        else if (change === "sensor") world.set(deck, Collider2D, { isSensor: true });
        else world.set(deck, Collider2D, { mask: 0 });
        world.set(deck, Velocity2D, { vx: 60 });
        jump();
        expect(read()).toMatchObject({ takeoff: false, externalX: 0, carryX: 0 });
        expect(world.get(hero, CharacterController2D)).toMatchObject({ grounded: false, vx: 0 });
        app.stepN(2);
        expect(scene.at(hero).x).toBeCloseTo(0);
        scene.dispose();
      });
    }

    test("a tagged static belt lends its velocity only while its chunk is present", () => {
      const { scene, app, world, hero, read, jump } = platformer();
      world.set(hero, CharacterMotor2D, { graceSteps: 0 });
      const owner = world.spawn();
      addTransform(world, owner, { y: 5 });
      const chunks = app.get(StaticGround2D).addSource({
        shapesOf: () => [{ ...box(100, 5), tag: 7, velocityX: 60 }],
      });
      chunks.put(owner, 0, 0);
      app.step();
      expect(world.get(hero, CharacterController2D)).toMatchObject({ ground: owner, groundTag: 7 });
      const standing = world.snapshot();
      jump();
      expect(read().takeoff).toBeTrue();
      expect(world.get(hero, CharacterController2D).vx).toBeCloseTo(60);
      world.restore(standing);
      chunks.remove(owner, 0, 0);
      jump();
      expect(read()).toMatchObject({ takeoff: false, externalX: 0, carryX: 0 });
      scene.dispose();
    });

    for (const [steps, vx] of [
      [0, 60],
      [3, 60],
      [6, 60],
      [3, 0],
      [3, -60],
    ] as const) {
      test(`after ${steps} frozen steps takeoff inherits only the current speed of ${vx}`, () => {
        const { scene, app, world, hero, read, jump } = platformer();
        const deck = scene.body(
          { x: 0, y: 5 },
          box(100, 5),
          { type: BodyType.Kinematic },
          { vx: 60 },
        );
        app.step();
        const start = scene.at(hero).x;
        world.set(hero, CharacterMotor2D, { frozen: true });
        app.stepN(steps);
        world.set(deck, Velocity2D, { vx });
        world.set(hero, CharacterMotor2D, { frozen: false });
        jump();
        expect(read().takeoff).toBeTrue();
        expect(read().carryX).toBeCloseTo(steps);
        expect(world.get(hero, CharacterController2D).vx).toBeCloseTo(vx);
        expect(scene.at(hero).x - start).toBeCloseTo(steps + vx / 60);
        scene.dispose();
      });
    }

    test("a single transform step supplies leave velocity after catching up on a frozen ride", () => {
      const { scene, app, world, hero, read, jump } = platformer();
      const deck = scene.body({ x: 0, y: 5 }, box(100, 5), { type: BodyType.Kinematic });
      app.step();
      world.set(hero, CharacterMotor2D, { frozen: true });
      app.stepN(3);
      world.set(deck, Transform2D, { x: 3 });
      world.set(hero, CharacterMotor2D, { frozen: false });
      app.step();
      expect(read().carryX).toBeCloseTo(3);
      expect(world.get(hero, CharacterController2D).platformVx).toBeCloseTo(0);
      world.set(deck, Transform2D, { x: 4 });
      jump();
      expect(world.get(hero, CharacterController2D).vx).toBeCloseTo(60);
      scene.dispose();
    });

    test("a frozen jump uses the child collider still underfoot on resume", () => {
      const { scene, app, world, hero, read, jump } = platformer();
      const deck = scene.body({ x: 0, y: 5 }, null, { type: BodyType.Kinematic });
      const child = attachColliders(world, deck, [box(100, 5)])[0]!;
      world.set(hero, CharacterMotor2D, { graceSteps: 0 });
      world.set(hero, CharacterController2D, { snapDistance: 0 });
      app.step();
      expect(world.get(hero, CharacterController2D).ground).toBe(child);
      world.set(hero, CharacterMotor2D, { frozen: true });
      jump();
      world.set(deck, Velocity2D, { vx: 60 });
      world.set(hero, CharacterMotor2D, { frozen: false });
      const resume = world.snapshot();
      app.step();
      expect(read().takeoff).toBeTrue();
      expect(world.get(hero, CharacterController2D).vx).toBeCloseTo(60);
      world.restore(resume);
      world.set(child, Transform2D, { x: 200 });
      app.step();
      expect(read()).toMatchObject({ takeoff: false, carryX: 0, externalX: 0 });
      expect(scene.at(hero).x).toBeCloseTo(0);
      scene.dispose();
    });

    test("losing a floor just after landing spends grace without borrowing motion", () => {
      const { scene, app, world, hero, read, jump } = platformer();
      const deck = scene.body({ x: 0, y: 5 }, box(100, 5), { type: BodyType.Kinematic });
      app.step();
      world.set(deck, Velocity2D, { vx: 60 });
      world.remove(deck, Collider2D);
      app.step();
      expect(read()).toMatchObject({ phase: "falling", carryX: 0, externalX: 0 });
      jump();
      expect(read().takeoff).toBeTrue();
      expect(scene.at(hero).x).toBeCloseTo(0);
      scene.dispose();
    });

    test("a fresh world joins a jump with the chosen platform-leave momentum", () => {
      for (const policy of [
        PlatformLeave.AddVelocity,
        PlatformLeave.AddUpward,
        PlatformLeave.Nothing,
      ]) {
        const { scene, app, world, hero, jump } = platformer();
        world.set(hero, CharacterController2D, { platformLeave: policy });
        scene.body({ x: 0, y: 5 }, box(100, 5), { type: BodyType.Kinematic }, { vx: 60, vy: 30 });
        app.stepN(2);
        jump();
        const controller = world.get(hero, CharacterController2D);
        expect(controller.vx).toBeCloseTo(policy === PlatformLeave.Nothing ? 0 : 60);
        expect(controller.vy).toBeCloseTo(policy === PlatformLeave.AddVelocity ? -330 : -360);
        const checkpoint = world.snapshot();
        const joined = platformer();
        joined.world.restore(checkpoint);
        for (let i = 0; i < 4; i++) {
          app.step();
          joined.app.step();
          expect(world.get(hero, CharacterController2D).vx).toBeCloseTo(controller.vx);
          expect(joined.world.stateHash()).toBe(world.stateHash());
        }
        scene.dispose();
        joined.scene.dispose();
      }
    });

    test("actual belt and platform carry, clipping and overlap recovery are excluded from gait", () => {
      const { scene, app, world, hero, read, generation } = platformer();
      const deck = scene.body(
        { x: 0, y: 5 },
        box(100, 5),
        { type: BodyType.Kinematic },
        { vx: 60 },
      );
      world.add(deck, SurfaceVelocity2D, { vx: 120 });
      scene.fixed({ x: 11, y: -5 }, box(1, 20));
      app.step();
      expect(read().beltX).toBeCloseTo(2);
      expect(read().carryX).toBeCloseTo(3);
      expect(read().gait).toBeCloseTo(0);
      const checkpoint = world.snapshot();
      const ride = () => {
        app.step();
        expect(read().requestedCarryX).toBeCloseTo(3);
        expect(read().carryX).toBeCloseTo(1.5, 3);
        expect(read().gait).toBeCloseTo(0, 3);
        driveMotor2D(world, hero, generation, { x: -240, y: 0 });
        app.step();
        expect(read().gait).toBeCloseTo(240, 2);
        return world.stateHash();
      };
      const hash = ride();
      world.restore(checkpoint);
      expect(ride()).toBe(hash);
      world.set(hero, Transform2D, { x: 7 });
      world.set(deck, Velocity2D, { vx: 0 });
      app.step();
      expect(read().correctionX).toBeLessThan(-1);
      expect(read().gait).toBeCloseTo(0, 2);
      scene.dispose();
    });
  });
}
