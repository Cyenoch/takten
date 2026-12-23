import { describe, expect, test } from "bun:test";
import { entitySlot, type EntityId } from "@takten/ecs";
import {
  ChildOf,
  CopyTransform,
  PrevGlobalTransform2D,
  Transform2D,
  addTransform,
} from "@takten/transform";
import { moveAndSlide } from "../character";
import {
  BodyType,
  CharacterController2D,
  Collider2D,
  Physics2DSettings,
  RigidBody2D,
  SurfaceVelocity2D,
  Velocity2D,
} from "../components";
import type { Physics2DBackend } from "../contract";
import { DrivePhase2D, KinematicDrive2D } from "../drive";
import { box } from "../shapes";
import { Scene } from "./scene";

export function driveTests(backend: () => Physics2DBackend) {
  describe("kinematic deck", () => {
    function setup(bound = true, early = false) {
      let rider: EntityId;
      const scene = new Scene(
        backend(),
        {},
        (app) => {
          if (early) moveAndSlide(app, rider);
        },
        { drives: {} },
      );
      const { app } = scene;
      const { world } = app;
      const driver = world.spawn();
      addTransform(world, driver, { y: 10 });
      const deck = scene.body(
        { x: 0, y: 10 },
        { ...box(180, 10), friction: 1 },
        { type: BodyType.Kinematic },
      );
      if (bound) world.add(deck, KinematicDrive2D, { driver });
      rider = scene.body({ x: 60, y: -10 }, box(8, 10), { type: BodyType.Kinematic });
      world.add(rider, CharacterController2D);
      scene.characterMotion = (a) => {
        world.mutate(rider, CharacterController2D, (c) => {
          c.vy += 980 * a.stepDt;
        });
        moveAndSlide(a, rider);
      };
      return { scene, app, world, deck, driver, rider };
    }

    test("a settled sleeping crate and rider match velocity control over 60 steps", () => {
      function travel(mode: "velocity" | "target" | "placement", friction = 1) {
        const { scene, app, world, deck, driver, rider } = setup(mode === "target");
        const crate = scene.body({ x: 0, y: -12 }, { ...box(10, 10), friction });
        app.stepN(120);
        expect(world.getField(crate, RigidBody2D, "sleeping")).toBe(true);
        const start = scene.at(crate).x;
        if (mode === "velocity") world.set(deck, Velocity2D, { vx: 60 });
        for (let x = 1; x <= 60; x++) {
          if (mode !== "velocity")
            world.set(mode === "placement" ? deck : driver, Transform2D, { x });
          app.step();
        }
        const result = { crate: scene.at(crate).x - start, rider: scene.at(rider).x - 60 };
        scene.dispose();
        return result;
      }
      const reference = travel("velocity");
      expect(reference.crate).toBeGreaterThan(58);
      const target = travel("target");
      expect(target.crate).toBeCloseTo(reference.crate, 2);
      expect(target.rider).toBeCloseTo(reference.rider, 3);
      expect(target.rider).toBeCloseTo(60, 3);
      const placement = travel("placement");
      expect(placement.crate).toBeCloseTo(0, 2);
      expect(placement.rider).toBeCloseTo(60, 3);
      expect(travel("target", 0).crate).toBeCloseTo(0, 2);
    });

    test("driver slot reuse, reassignment and removal release just the owned velocity", () => {
      const { app, scene, world, deck, driver } = setup();
      app.step();
      world.set(driver, Transform2D, { x: 1 });
      app.step();
      expect(scene.velocity(deck).vx).toBeCloseTo(60);
      world.destroyImmediate(driver);
      const next = world.spawn();
      expect(entitySlot(next)).toBe(entitySlot(driver));
      addTransform(world, next, { x: 500, y: 10 });
      app.stepN(2);
      expect(world.get(deck, KinematicDrive2D).phase).toBe(DrivePhase2D.Released);
      expect(scene.at(deck).x).toBeCloseTo(1);
      world.set(deck, KinematicDrive2D, { driver: next });
      app.step();
      expect(scene.velocity(deck).vx).toBe(0);
      world.set(next, Transform2D, { x: 501 });
      app.step();
      world.remove(deck, KinematicDrive2D);
      app.step();
      expect(scene.at(deck).x).toBeCloseTo(501);
      scene.dispose();
    });

    test("placement resets interpolation and support without sweeping a remote crate", () => {
      const { app, scene, world, deck, driver, rider } = setup(false);
      app.stepN(12);
      expect(world.get(rider, CharacterController2D).ground).toBe(deck);
      const crate = scene.body({ x: 300, y: 10 }, box(10, 10), { gravityScale: 0 });
      world.set(driver, Transform2D, { x: 600 });
      world.add(deck, KinematicDrive2D, { driver });
      app.step();
      expect(scene.at(rider).x).toBeCloseTo(60);
      expect(world.get(rider, CharacterController2D).grounded).toBe(false);
      expect(world.get(deck, PrevGlobalTransform2D).tx).toBeCloseTo(600);
      world.set(driver, Transform2D, { x: 0 });
      world.set(deck, KinematicDrive2D, { place: true });
      app.step();
      expect(scene.velocity(deck).vx).toBe(0);
      expect(scene.velocity(crate).vx).toBe(0);
      expect(scene.at(crate).x).toBeCloseTo(300);
      world.set(driver, Transform2D, { x: 1 });
      app.step();
      expect(scene.velocity(deck).vx).toBeCloseTo(60);
      scene.dispose();
    });

    test("rejects conflicting writers, invalid frames and cycles before a body moves", () => {
      for (const problem of [
        "Velocity2D",
        "RigidBody2D",
        "CharacterController2D",
        "cycle",
        "rigid Transform2D",
        "simulation driver",
      ]) {
        const { scene, app, world, deck, driver } = setup();
        world.set(driver, Transform2D, { x: 100 });
        switch (problem) {
          case "Velocity2D":
            world.set(deck, Velocity2D, { vx: 12 });
            break;
          case "RigidBody2D":
            world.set(deck, RigidBody2D, { type: BodyType.Dynamic });
            break;
          case "CharacterController2D":
            world.add(deck, CharacterController2D);
            break;
          case "cycle":
            world.relate(driver, ChildOf, deck);
            break;
          case "rigid Transform2D":
            world.set(driver, Transform2D, { scaleX: 0 });
            break;
          case "simulation driver":
            world.destroyImmediate(driver);
            break;
        }
        expect(() => app.step()).toThrow(new RegExp(`platform ${deck}.*${problem}`));
        expect(scene.at(deck).x).toBe(0);
        scene.dispose();
      }
    });

    for (const viaParent of [false, true]) {
      test(`rejects CopyTransform feedback through the driver's ${viaParent ? "parent" : "pose"}`, () => {
        const { scene, app, world, deck, driver } = setup();
        world.set(deck, Transform2D, { x: 100 });
        world.set(driver, Transform2D, { x: 100 });
        const source = world.spawn();
        addTransform(world, source, { x: 1 });
        world.relate(source, ChildOf, deck);
        let target = driver;
        if (viaParent) {
          const parent = world.spawn();
          addTransform(world, parent);
          world.relate(driver, ChildOf, parent);
          target = world.spawn();
          addTransform(world, target);
          world.add(target, CopyTransform, { target: parent });
        }
        world.add(source, CopyTransform, { target });
        expect(() => app.step()).toThrow(
          new RegExp(`platform ${deck}.*driver ${driver}.*CopyTransform.*cycle`),
        );
        expect(scene.at(deck).x).toBe(100);
        expect(world.getField(deck, KinematicDrive2D, "sampleStep")).toBe(-1);
        scene.dispose();
      });
    }

    test("a world-space copy into a deck child cannot feed its local offset to the driver", () => {
      const { scene, app, world, deck, driver } = setup();
      const anchor = world.spawn();
      addTransform(world, anchor, { x: 1, y: 10 });
      const marker = world.spawn();
      addTransform(world, marker);
      world.relate(marker, ChildOf, deck);
      world.add(anchor, CopyTransform, { target: marker, global: false });
      world.add(marker, CopyTransform, { target: driver, global: false });
      app.stepN(2);
      expect(scene.at(deck).x).toBeCloseTo(1);
      const sampleStep = world.getField(deck, KinematicDrive2D, "sampleStep");

      world.set(anchor, Transform2D, { x: 3 });
      world.set(anchor, CopyTransform, { global: true });
      expect(() => app.step()).toThrow(
        new RegExp(`platform ${deck}.*driver ${driver}.*CopyTransform.*cycle`),
      );
      expect(world.getField(deck, KinematicDrive2D, "sampleStep")).toBe(sampleStep);
      scene.dispose();
    });

    test("two decks can copy local offsets but cannot drive each other in world space", () => {
      const { scene, app, world, deck, driver } = setup();
      const otherDriver = world.spawn();
      addTransform(world, otherDriver, { x: 500, y: 10 });
      const other = scene.body({ x: 500, y: 10 }, box(10, 10), { type: BodyType.Kinematic });
      world.add(other, KinematicDrive2D, { driver: otherDriver });
      const marker = world.spawn();
      addTransform(world, marker, { x: 500, y: 10 });
      world.relate(marker, ChildOf, deck);
      world.add(marker, CopyTransform, { target: otherDriver, global: false });
      world.add(other, CopyTransform, { target: driver });
      app.step();
      world.set(marker, CopyTransform, { global: true });
      expect(() => app.step()).toThrow(/platform .*driver .*CopyTransform.*cycle/);
      expect(scene.at(deck).x).toBe(0);
      scene.dispose();
    });

    test("a second invalid deck cannot consume the first placement request", () => {
      const { scene, app, world, deck, driver } = setup();
      world.set(driver, Transform2D, { x: 100 });
      world.set(deck, KinematicDrive2D, { place: true });
      const second = scene.body({ x: 450, y: 10 }, box(20, 10));
      world.add(second, KinematicDrive2D, { driver });
      expect(() => app.step()).toThrow(new RegExp(`platform ${second}.*kinematic`));
      expect(scene.at(deck).x).toBe(0);
      expect(world.getField(deck, KinematicDrive2D, "place")).toBe(true);
      world.set(second, RigidBody2D, { type: BodyType.Kinematic });
      app.step();
      expect(scene.at(deck).x).toBeCloseTo(100);
      expect(scene.velocity(deck).vx).toBe(0);
      scene.dispose();
    });

    test("physics pause cannot lend stale velocity or sweep across skipped poses", () => {
      const { scene, app, world, deck, driver, rider } = setup();
      app.stepN(10);
      world.set(driver, Transform2D, { x: 1 });
      app.step();
      const before = scene.at(rider).x;
      const settings = world.resource(Physics2DSettings);
      settings.paused = true;
      world.set(driver, Transform2D, { x: 900 });
      app.stepN(2);
      expect(scene.at(deck).x).toBeCloseTo(1);
      expect(scene.at(rider).x).toBeCloseTo(before);
      settings.paused = false;
      app.step();
      expect(scene.at(deck).x).toBeCloseTo(900);
      expect(scene.velocity(deck).vx).toBe(0);
      expect(scene.at(rider).x).toBeCloseTo(before);
      scene.dispose();
    });

    test("a late transform writer fails before integration", () => {
      const { scene, app, world, deck } = setup();
      app.step();
      scene.characterMotion = () => world.set(deck, Transform2D, { x: 99 });
      expect(() => app.step()).toThrow(new RegExp(`platform ${deck}.*Transform2D`));
      scene.dispose();
    });

    test("moving the rider in update reports the platform and required phase", () => {
      const { scene, app, deck } = setup(true, true);
      expect(() => app.stepN(3)).toThrow(new RegExp(`platform ${deck}.*characterMotion`));
      scene.dispose();
    });

    test("an idle controller loses both deck and belt motion when its filter changes", () => {
      const { scene, app, world, deck, driver, rider } = setup();
      world.add(deck, SurfaceVelocity2D, { vx: 60 });
      app.stepN(3);
      expect(world.get(rider, CharacterController2D)).toMatchObject({ ground: deck, beltVx: 60 });
      const start = scene.at(rider);
      world.set(rider, Collider2D, { mask: 0 });
      world.set(driver, Transform2D, { x: 1 });
      app.step();
      expect(scene.at(deck).x).toBeCloseTo(1);
      expect(world.get(rider, CharacterController2D)).toMatchObject({
        grounded: false,
        vx: 0,
        platformVx: 0,
        beltVx: 0,
      });
      app.stepN(2);
      expect(scene.at(rider).x).toBeCloseTo(start.x);
      expect(scene.at(rider).y).toBeGreaterThan(start.y);
      scene.dispose();
    });

    test("a sensor deck lets riders through and the new support controls carry", () => {
      const { scene, app, world, deck, driver, rider } = setup();
      world.set(deck, Collider2D, { isSensor: true });
      const landing = scene.body({ x: 0, y: 60 }, box(180, 10), { type: BodyType.Kinematic });
      const crate = scene.body({ x: 0, y: -10 }, box(10, 10));
      for (let x = 0; x <= 40; x++) {
        world.set(driver, Transform2D, { x });
        app.step();
      }
      expect(scene.count("enter")).toBeGreaterThan(0);
      expect(scene.at(crate).x).toBeCloseTo(0, 1);
      expect(world.get(rider, CharacterController2D).ground).toBe(landing);
      expect(scene.at(rider).x).toBeCloseTo(60);
      world.set(landing, Velocity2D, { vx: -60 });
      world.set(driver, Transform2D, { x: 41 });
      app.step();
      expect(scene.at(rider).x).toBeCloseTo(59);
      scene.dispose();
    });

    test("point velocity, a belt, a wall and departure each contribute once", () => {
      const { scene, app, world, deck, driver, rider } = setup();
      app.stepN(10);
      world.set(driver, Transform2D, { rotation: 1 / 600 });
      app.step();
      const c = world.get(rider, CharacterController2D);
      expect(c.platformVy).toBeCloseTo(6, 2);
      expect(c.platformVx).toBeCloseTo(2, 1);
      app.step();
      expect(scene.velocity(deck).angular).toBe(0);
      world.set(driver, Transform2D, { rotation: 0 });
      app.step();
      expect(world.get(rider, CharacterController2D).platformVy).toBeLessThan(-5.9);
      world.add(deck, SurfaceVelocity2D, { vx: 60 });
      const start = scene.at(rider).x;
      world.set(driver, Transform2D, { x: 1 });
      app.step();
      expect(scene.at(rider).x - start).toBeCloseTo(2, 2);
      scene.fixed({ x: 78, y: -15 }, box(4, 15));
      for (let x = 2; x <= 10; x++) {
        world.set(driver, Transform2D, { x });
        app.step();
      }
      expect(scene.at(rider).x).toBeCloseTo(66 - c.skin, 3);
      world.set(rider, CharacterController2D, { vy: -300 });
      app.step();
      expect(world.get(rider, CharacterController2D).grounded).toBe(false);
      const x = scene.at(rider).x;
      world.set(driver, Transform2D, { x: -10 });
      app.step();
      expect(scene.at(rider).x).toBeCloseTo(x, 3);
      scene.dispose();
    });
  });
}
