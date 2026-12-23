import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { gridOutlines } from "@takten/math";
import { ChildOf, Transform2D, addTransform } from "@takten/transform";

import { moveAndSlide } from "../character";
import {
  BodyType,
  CharacterController2D,
  Collider2D,
  PlatformLeave,
  RigidBody2D,
  SurfaceVelocity2D,
  Velocity2D,
} from "../components";
import {
  attachColliders,
  box,
  capsule,
  chain,
  circle,
  polygon,
  type ColliderInit,
} from "../shapes";
import type { CharacterInit, Contract, Place } from "./scene";

export function characterTests({ scene }: Contract): void {
  describe("character controller", () => {
    const GRAVITY = 980;
    /** A character walking with `input.vx`, under gravity; `input.jump` is used up by the next step. */
    const platformer = (
      at: Place,
      init: CharacterInit = {},
      shape: ColliderInit = capsule(8, 8),
    ) => {
      const input = { vx: 0, jump: 0 };
      const s = scene({}, (app) => {
        const c = app.world.get(hero, CharacterController2D);
        app.world.set(hero, CharacterController2D, {
          vx: input.vx,
          vy: input.jump > 0 ? -input.jump : c.vy + GRAVITY * app.stepDt,
        });
        input.jump = 0;
        moveAndSlide(app, hero);
      });
      const hero = s.body(at, shape, { type: BodyType.Kinematic });
      s.app.world.add(hero, CharacterController2D, init);
      return { s, hero, input, state: () => s.app.world.get(hero, CharacterController2D) };
    };

    test("lands on the ground, stays at rest, walks, jumps and lands again", () => {
      const { s, hero, input, state } = platformer({ x: 0, y: -100 });
      const floor = s.fixed({ x: 0, y: 10 }, box(1000, 10));
      s.app.stepN(5);
      expect(state().grounded).toBe(false);
      s.app.stepN(60);
      expect(state()).toMatchObject({ grounded: true, ground: floor, vy: 0 });
      const rest = s.at(hero);
      expect(Math.abs(rest.y + 16)).toBeLessThan(1);
      s.app.stepN(60);
      expect(s.at(hero).x).toBe(rest.x);
      expect(s.at(hero).y).toBeCloseTo(rest.y, 6);
      input.vx = 120;
      s.app.stepN(60);
      expect(s.at(hero).x).toBeCloseTo(120, 0);
      expect(state().grounded).toBe(true);
      input.jump = 300;
      s.app.stepN(5);
      expect(state().grounded).toBe(false);
      expect(s.at(hero).y).toBeLessThan(rest.y - 15);
      s.app.stepN(60);
      expect(state().grounded).toBe(true);
    });

    for (const [label, shape] of [
      ["capsule", capsule(8, 8)],
      ["box", box(8, 16)],
    ] as const) {
      test(`a ${label} walks up a slope below maxSlope and not one above it`, () => {
        for (const degrees of [35, 55]) {
          const { s, hero, input, state } = platformer(
            { x: -40, y: -20 },
            { maxSlope: Math.PI / 4 },
            shape,
          );
          s.fixed({ x: -200, y: 10 }, box(250, 10));
          const height = 200 * Math.tan((degrees * Math.PI) / 180);
          s.fixed({ x: 0, y: 0 }, polygon([0, 0, 200, -height, 200, 0]));
          s.app.stepN(20);
          input.vx = 100;
          s.app.stepN(90);
          if (degrees === 35) {
            expect(s.at(hero).y).toBeLessThan(-60);
            expect(state().grounded).toBe(true);
            // Standing still on the slope does not slide down.
            input.vx = 0;
            s.app.step();
            const { x, y } = s.at(hero);
            s.app.stepN(60);
            expect(Math.abs(s.at(hero).x - x) + Math.abs(s.at(hero).y - y)).toBeLessThan(0.01);
            // Walking down keeps the feet on it.
            input.vx = -100;
            for (let i = 0; i < 30; i++) {
              s.app.step();
              expect(state().grounded).toBe(true);
            }
          } else {
            expect(s.at(hero).y).toBeGreaterThan(-22);
            expect(s.at(hero).x).toBeLessThan(10);
            expect(state().onWall).toBe(true);
          }
        }
      });
    }

    test("walks over a row of tiles at full speed without leaving the ground", () => {
      const { s, hero, input, state } = platformer({ x: 20, y: -14 }, {}, box(6, 12));
      for (let i = 0; i < 40; i++) s.fixed({ x: i * 16, y: 8 }, box(8, 8));
      s.app.stepN(10);
      const { x, y } = s.at(hero);
      input.vx = 150;
      for (let i = 0; i < 180; i++) {
        s.app.step();
        expect(state()).toMatchObject({ grounded: true, onWall: false });
        expect(s.at(hero).y).toBeCloseTo(y, 3);
      }
      expect(s.at(hero).x - x).toBeCloseTo(450, 1);
    });

    test("walks over the joints of a chain, up its slopes and not through its walls", () => {
      for (const shape of [capsule(8, 8), box(8, 16)]) {
        const { s, hero, input, state } = platformer({ x: 30, y: -17 }, { stepHeight: 4 }, shape);
        const ground = s.app.world.spawn();
        addTransform(s.app.world, ground);
        const flat = [0, 0, 40, 0, 80, 0, 110, 0];
        const slopeThenLedge = [170, -30, 230, -30, 260, -30, 260, -33, 300, -33];
        const wall = [340, -33, 340, -90, 400, -90];
        attachColliders(s.app.world, ground, chain([...flat, ...slopeThenLedge, ...wall]));
        s.app.stepN(5);
        input.vx = 120;
        for (let i = 0; i < 200; i++) {
          s.app.step();
          expect(state().grounded).toBe(true);
        }
        expect(Math.abs(s.at(hero).x - 332)).toBeLessThan(1);
        expect(Math.abs(s.at(hero).y + 49)).toBeLessThan(1);
        expect(state().onWall).toBe(true);
      }
    });

    test("in a cave made of chains, characters and fast bodies never get into the rock", () => {
      const s = scene({ gravityY: 980 }, (app) => {
        for (const e of walkers) {
          const c = app.world.get(e, CharacterController2D);
          const turn = rng.nextFloat() < 0.03;
          app.world.set(e, CharacterController2D, {
            vx: turn ? rng.nextFloat() * 800 - 400 : c.onWall ? -c.vx : c.vx,
            vy: c.grounded && rng.nextFloat() < 0.1 ? -450 : c.vy + GRAVITY * app.stepDt,
          });
          moveAndSlide(app, e);
        }
      });
      const rng = s.app.world.rng;
      const size = 24;
      const cells = Array.from(
        { length: size * size },
        (_, i) =>
          i % size === 0 ||
          i % size === size - 1 ||
          i < size ||
          i >= size * (size - 1) ||
          rng.nextFloat() < 0.22,
      );
      const solid = (x: number, y: number) => cells[y * size + x] === true;
      const level = s.app.world.spawn();
      addTransform(s.app.world, level);
      for (const loop of gridOutlines(size, size, solid)) {
        const points = loop.map((v) => v * 32);
        attachColliders(s.app.world, level, chain(points, { closed: true }));
      }
      const walkers: EntityId[] = [];
      const bodies: EntityId[] = [];
      for (let y = 1; y < size - 1; y++) {
        for (let x = 1; x < size - 1; x++) {
          if (solid(x, y) || (x + y) % 5 !== 0) continue;
          const at = { x: x * 32 + 16, y: y * 32 + 16 };
          if (x % 2 === 0) {
            const e = s.body(at, capsule(4, 7), { type: BodyType.Kinematic });
            s.app.world.add(e, CharacterController2D, { stepHeight: 3 });
            s.app.world.set(e, Collider2D, { layer: 2, mask: 1 });
            walkers.push(e);
          } else {
            const shape = [circle(6), box(7, 5), polygon([-7, 4, 0, -8, 7, 4])][x % 3]!;
            bodies.push(
              s.body(
                at,
                { ...shape, restitution: 0.6 },
                {},
                { vx: rng.nextFloat() * 4000 - 2000, vy: rng.nextFloat() * 4000 - 2000 },
              ),
            );
          }
        }
      }
      expect(walkers.length).toBeGreaterThan(15);
      expect(bodies.length).toBeGreaterThan(15);
      for (let i = 0; i < 600; i++) {
        s.app.step();
        for (const e of [...walkers, ...bodies]) {
          const { x, y } = s.at(e);
          expect(solid(Math.floor(x / 32), Math.floor(y / 32))).toBe(false);
        }
      }
    });

    test("falling onto a slope that is too steep slides down it", () => {
      const { s, hero, state } = platformer({ x: 100, y: -260 });
      s.fixed({ x: 0, y: 0 }, polygon([0, 0, 200, -400, 200, 0]));
      s.app.stepN(40);
      expect(state().grounded).toBe(false);
      expect(s.at(hero).x).toBeLessThan(90);
    });

    test("climbs ledges up to stepHeight and is stopped by higher ones", () => {
      for (const [ledge, climbs] of [
        [6, true],
        [14, false],
      ] as const) {
        const { s, hero, input, state } = platformer(
          { x: 0, y: -17 },
          { stepHeight: 8 },
          box(8, 16),
        );
        s.fixed({ x: 0, y: 10 }, box(1000, 10));
        s.fixed({ x: 100, y: -ledge / 2 }, box(50, ledge / 2));
        s.app.stepN(2);
        input.vx = 100;
        s.app.stepN(60);
        expect(state().grounded).toBe(true);
        if (climbs) {
          expect(s.at(hero).x).toBeGreaterThan(90);
          expect(Math.abs(s.at(hero).y + 16 + ledge)).toBeLessThan(1);
        } else {
          expect(Math.abs(s.at(hero).x - 42)).toBeLessThan(1);
          expect(state().onWall).toBe(true);
        }
      }
    });

    test("a ceiling ends the jump", () => {
      const { s, hero, input, state } = platformer({ x: 0, y: -17 });
      s.fixed({ x: 0, y: 10 }, box(1000, 10));
      s.fixed({ x: 0, y: -60 }, box(1000, 10));
      s.app.stepN(2);
      input.jump = 600;
      let highest = 0;
      let bumped = 0;
      for (let i = 0; i < 10; i++) {
        s.app.step();
        if (state().onCeiling) bumped++;
        highest = Math.min(highest, s.at(hero).y);
      }
      expect(bumped).toBe(1);
      expect(highest).toBeGreaterThan(-34.1);
      s.app.stepN(30);
      expect(state().grounded).toBe(true);
    });

    test("jumps up through a one-way platform, stands on it, and drops through on request", () => {
      const { s, hero, input, state } = platformer({ x: 0, y: -17 });
      const floor = s.fixed({ x: 0, y: 10 }, box(1000, 10));
      const shelf = s.fixed({ x: 0, y: -50 }, { ...box(100, 4), oneWay: true });
      s.app.stepN(2);
      input.jump = 420;
      s.app.stepN(90);
      expect(state()).toMatchObject({ grounded: true, ground: shelf });
      expect(Math.abs(s.at(hero).y + 70)).toBeLessThan(1);
      s.app.world.set(hero, CharacterController2D, { dropThrough: true });
      s.app.stepN(10);
      s.app.world.set(hero, CharacterController2D, { dropThrough: false });
      s.app.stepN(60);
      expect(state()).toMatchObject({ grounded: true, ground: floor });
    });

    test("top-down: a squashed foot keeps solid children and their own collision filters", () => {
      const s = scene({ gravityY: 0 }, (app) => moveAndSlide(app, hero, { yRatio: 0.5 }));
      const hero = s.body(
        { x: 0, y: 0 },
        { ...circle(2), layer: 1, mask: 2 },
        { type: BodyType.Kinematic },
      );
      const { world } = s.app;
      world.add(hero, CharacterController2D, { upY: 0, vx: 1200 });
      attachColliders(world, hero, [circle(2)], { offsetX: 5, layer: 4, mask: 8 });
      attachColliders(world, hero, [circle(2)], { offsetX: 9, layer: 4, mask: 8, isSensor: true });
      s.fixed({ x: 15, y: 0 }, { ...box(1, 5), layer: 8, mask: 4 });

      s.app.step();
      // Wall at x=14, child reaches 7 units ahead, skin is 0.5.
      expect(s.at(hero).x).toBeCloseTo(6.5, 4);
      expect(world.get(hero, CharacterController2D).onWall).toBe(true);

      // Only the upper half of the full-size child overlaps this new obstacle.
      s.fixed({ x: 11.5, y: -2.5 }, { ...box(2, 1), layer: 8, mask: 4 });
      s.app.step();
      expect(s.at(hero).y).toBeCloseTo(1, 4);
    });

    test("top-down: a squashed foot rotates its offset but stays aligned with world y", () => {
      const s = scene({ gravityY: 0 }, (app) => moveAndSlide(app, hero, { yRatio: 0.5 }));
      const hero = s.body(
        { x: 0, y: 0, rotation: Math.PI / 2 },
        { ...circle(2), offsetX: 10 },
        { type: BodyType.Kinematic },
      );
      s.app.world.add(hero, CharacterController2D, { upY: 0, vy: -1200 });
      s.fixed({ x: 0, y: 1 }, box(4, 1));

      s.app.step();
      // The offset puts the circle at (0, 10). Its foot spans y=10..12.
      expect(s.at(hero).y).toBeCloseTo(-7.5, 4);
    });

    test("top-down: slides along walls and stops in corners without entering them", () => {
      const s = scene({ gravityY: 0 }, (app) => {
        app.world.set(hero, CharacterController2D, { vx: 100, vy: 100 });
        moveAndSlide(app, hero);
      });
      const hero = s.body({ x: 0, y: 0 }, circle(10), { type: BodyType.Kinematic });
      s.app.world.add(hero, CharacterController2D, { upX: 0, upY: 0 });
      s.fixed({ x: 60, y: 0 }, box(10, 300));
      s.app.stepN(60);
      expect(Math.abs(s.at(hero).x - 40)).toBeLessThan(1);
      expect(s.at(hero).y).toBeCloseTo(100, 0);
      s.fixed({ x: 0, y: 160 }, box(300, 10));
      s.app.stepN(120);
      expect(Math.abs(s.at(hero).x - 40)).toBeLessThan(1);
      expect(Math.abs(s.at(hero).y - 140)).toBeLessThan(1);
    });

    describe("on ground that moves", () => {
      /** A hero that stands on a platform with its top at y = 0. */
      const onPlatform = (init: CharacterInit = {}) => {
        const w = platformer({ x: 0, y: -17 }, init);
        const platform = w.s.body({ x: 0, y: 5 }, box(60, 5), { type: BodyType.Kinematic });
        w.s.app.stepN(10);
        expect(w.state().ground).toBe(platform);
        const offset = () => ({
          x: w.s.at(w.hero).x - w.s.at(platform).x,
          y: w.s.at(w.hero).y - w.s.at(platform).y,
        });
        return { ...w, platform, offset };
      };

      for (const [label, velocity, expected] of [
        ["sideways", { vx: 150 }, { platformVx: 150 }],
        ["up", { vy: -150 }, { platformVy: -150 }],
        ["down", { vy: 150 }, { platformVy: 150 }],
      ] as const) {
        test(`keeps its place on a platform moving ${label}, and walks on it as on firm ground`, () => {
          const { s, input, state, platform, offset } = onPlatform();
          const start = offset();
          s.app.world.set(platform, Velocity2D, velocity);
          for (let i = 0; i < 60; i++) {
            s.app.step();
            expect(state().grounded).toBe(true);
            expect(Math.abs(offset().x - start.x)).toBeLessThan(0.01);
            expect(Math.abs(offset().y - start.y)).toBeLessThan(0.6);
          }
          expect(state()).toMatchObject({ platformVx: 0, platformVy: 0, ...expected });
          input.vx = 60;
          s.app.stepN(30);
          expect(offset().x - start.x).toBeCloseTo(30, 0);
          expect(state()).toMatchObject({ grounded: true, vx: 60 });
        });
      }

      test("follows a platform that is moved by its transform, but not back after being put elsewhere", () => {
        const { s, hero, platform, offset, state } = onPlatform();
        const start = offset();
        for (let i = 0; i < 30; i++) {
          s.app.world.mutate(platform, Transform2D, (t) => {
            t.x += 2;
            t.y -= 1;
          });
          s.app.step();
          expect(Math.abs(offset().x - start.x)).toBeLessThan(0.01);
          expect(Math.abs(offset().y - start.y)).toBeLessThan(0.6);
        }
        expect(state().platformVx).toBeCloseTo(120, 3);
        s.app.world.mutate(hero, Transform2D, (t) => void (t.x -= 20));
        s.app.step();
        expect(offset().x).toBeCloseTo(start.x - 20, 3);
      });

      test("goes around with a turning disc", () => {
        const { s, hero, platform, input } = onPlatform();
        s.app.world.destroyImmediate(platform);
        const wheel = s.body({ x: 0, y: 200 }, circle(200), { type: BodyType.Kinematic });
        input.vx = 0;
        s.app.stepN(5);
        s.app.world.set(wheel, Velocity2D, { angular: 0.4 });
        s.app.stepN(60);
        const { x, y } = s.at(hero);
        expect(Math.atan2(x, 200 - y)).toBeCloseTo(0.4, 1);
      });

      test("does not move twice as a child of the platform or in a group that moves", () => {
        const { s, hero, platform, offset } = onPlatform();
        const world = s.app.world;
        const group = world.spawn();
        addTransform(world, group, {});
        world.relate(hero, ChildOf, group);
        world.relate(platform, ChildOf, group);
        const start = offset();
        for (let i = 0; i < 20; i++) {
          world.mutate(group, Transform2D, (t) => void (t.x += 3));
          s.app.step();
        }
        expect(offset().x).toBeCloseTo(start.x, 3);
        world.relate(hero, ChildOf, platform);
        world.set(hero, Transform2D, { x: 10, y: start.y });
        world.set(platform, Velocity2D, { vx: 100 });
        s.app.stepN(30);
        expect(s.at(hero).x).toBeCloseTo(10, 1);
      });

      test("is stopped by a wall while the platform goes on, and falls when it is gone", () => {
        const { s, hero, platform, state } = onPlatform();
        s.fixed({ x: 60, y: -30 }, box(10, 20));
        s.app.world.set(platform, Velocity2D, { vx: 100 });
        s.app.stepN(40);
        expect(s.at(hero).x).toBeGreaterThan(41);
        expect(s.at(hero).x).toBeLessThan(42.5);
        s.app.stepN(60);
        expect(s.at(hero).x).toBeLessThan(42.5);
        expect(state().grounded).toBe(false);
      });

      test("takes the velocity of the platform along when it jumps or walks off, as platformLeave says", () => {
        const jump = (leave: number, velocity: { vx?: number; vy?: number }) => {
          const { s, state, input, platform } = onPlatform({ platformLeave: leave });
          s.app.world.set(platform, Velocity2D, velocity);
          s.app.stepN(2);
          input.jump = 300;
          s.app.step();
          expect(state().grounded).toBe(false);
          return { vx: state().vx, vy: state().vy };
        };
        const { AddVelocity, AddUpward, Nothing } = PlatformLeave;
        expect(jump(AddVelocity, { vx: 100, vy: -50 })).toEqual({ vx: 100, vy: -350 });
        expect(jump(AddVelocity, { vx: 100, vy: 50 })).toEqual({ vx: 100, vy: -250 });
        expect(jump(AddUpward, { vx: 100, vy: -50 })).toEqual({ vx: 100, vy: -350 });
        expect(jump(AddUpward, { vx: 100, vy: 50 })).toEqual({ vx: 100, vy: -300 });
        expect(jump(Nothing, { vx: 100, vy: -50 })).toEqual({ vx: 0, vy: -300 });
        const { s, input, state, platform } = onPlatform();
        s.app.world.set(platform, Velocity2D, { vx: 100 });
        input.vx = 200;
        while (state().grounded) s.app.step();
        expect(state().vx).toBeCloseTo(300, 3);
      });

      test("is carried by a belt", () => {
        const { s, hero, platform, state } = onPlatform();
        s.app.world.add(platform, SurfaceVelocity2D, { vx: -50 });
        s.app.stepN(30);
        expect(s.at(hero).x).toBeCloseTo(-25, 0);
        expect(state()).toMatchObject({ vx: 0, platformVx: -50 });
      });
    });

    describe("pushing", () => {
      const shove = (init: CharacterInit, density = 1, stepHeight = 0) => {
        const w = platformer({ x: 0, y: -17 }, { ...init, stepHeight });
        w.s.fixed({ x: 0, y: 10 }, box(2000, 10));
        const crate = w.s.body({ x: 40, y: -12 }, { ...box(12, 12), friction: 0.3, density });
        w.s.app.stepN(60);
        w.input.vx = 100;
        return { ...w, crate };
      };
      /** Enough for the friction of the crate and to get it moving at once. */
      const STRONG = 1e7;

      test("moves a crate along at walking speed, never faster, and a sleeping one too", () => {
        const { s, hero, crate, state } = shove({ pushForce: STRONG });
        expect(s.app.world.getField(crate, RigidBody2D, "sleeping")).toBe(true);
        for (let i = 0; i < 120; i++) {
          s.app.step();
          expect(s.velocity(crate).vx).toBeLessThan(101);
          expect(s.at(crate).x - s.at(hero).x).toBeGreaterThan(19.5);
        }
        expect(s.at(hero).x).toBeGreaterThan(170);
        expect(s.at(crate).x - s.at(hero).x).toBeLessThan(23);
        expect(state().onWall).toBe(true);
        expect(state().vx).toBeGreaterThan(80);
      });

      test("is stopped by a crate that is too heavy for pushForce, and by any with 0", () => {
        for (const [init, density] of [
          [{ pushForce: 100_000 }, 10],
          [{ pushForce: 0 }, 1],
        ] as const) {
          const { s, hero, crate } = shove(init, density);
          s.app.stepN(120);
          expect(s.at(crate).x).toBeCloseTo(40, 1);
          expect(s.at(hero).x).toBeLessThan(20.1);
        }
      });

      test("works top-down, and through another body only as far as that one moves", () => {
        const s = scene({ gravityY: 0 }, (app) => {
          app.world.set(hero, CharacterController2D, { vx: 100, vy: 0 });
          moveAndSlide(app, hero);
        });
        const hero = s.body({ x: 0, y: 0 }, circle(8), { type: BodyType.Kinematic });
        s.app.world.add(hero, CharacterController2D, { upX: 0, upY: 0, pushForce: STRONG });
        const crate = s.body({ x: 40, y: 0 }, box(10, 10));
        s.fixed({ x: 200, y: 0 }, box(10, 100));
        s.app.stepN(60);
        expect(s.at(crate).x).toBeGreaterThan(100);
        s.app.stepN(120);
        expect(s.at(crate).x).toBeLessThan(181);
        expect(s.at(hero).x).toBeLessThan(163);
      });
    });

    test("oneWayMargin lifts a character and a body that are a little too low onto the platform", () => {
      for (const margin of [0, 6]) {
        const { s, hero, state } = platformer({ x: 0, y: -12 });
        const platform = { ...box(50, 10), oneWay: true, oneWayMargin: margin };
        s.fixed({ x: 0, y: 10 }, platform);
        s.fixed({ x: 100, y: 10 }, platform);
        const body = s.body({ x: 100, y: -4 }, circle(8));
        s.app.stepN(60);
        expect(state().grounded).toBe(margin > 0);
        if (margin === 0) {
          expect(s.at(hero).y).toBeGreaterThan(50);
          expect(s.at(body).y).toBeGreaterThan(50);
        } else {
          expect(Math.abs(s.at(hero).y + 16)).toBeLessThan(1);
          expect(Math.abs(s.at(body).y + 8)).toBeLessThan(1);
        }
      }
    });

    test("is pushed out of a collider it starts inside of", () => {
      const { s, hero, state } = platformer({ x: 0, y: -8 });
      s.fixed({ x: 0, y: 10 }, box(1000, 10));
      s.app.stepN(2);
      expect(state().grounded).toBe(true);
      expect(s.at(hero).y).toBeLessThan(-16);
    });

    test("is pushed out of bodies only where nothing static is, and by each one that leaves a way", () => {
      const run = (floor: "collider" | "static body", ...movers: Place[]) => {
        const s = scene({ gravityY: 0 }, (app) => moveAndSlide(app, hero));
        if (floor === "collider") s.fixed({ x: 0, y: 110 }, box(200, 10));
        else s.body({ x: 0, y: 110 }, box(200, 10), { type: BodyType.Static });
        for (const at of movers) s.body(at, box(10, 10), { type: BodyType.Kinematic });
        const hero = s.body({ x: 0, y: 89.5 }, circle(10), { type: BodyType.Kinematic });
        s.app.world.add(hero, CharacterController2D, { upX: 0, upY: 0 });
        s.app.stepN(10);
        return s.at(hero);
      };
      for (const floor of ["collider", "static body"] as const) {
        // Straight from above there is none.
        const pressed = run(floor, { x: 0, y: 75 });
        expect(pressed.x).toBeCloseTo(0, 1);
        expect(pressed.y).toBeCloseTo(89.5, 1);
        // From the left, also if another one presses it down.
        const pushed = run(floor, { x: -17, y: 89.5 }, { x: 0, y: 75 });
        expect(pushed.x).toBeGreaterThan(2.9);
        expect(pushed.y).toBeCloseTo(89.5, 1);
      }
    });
  });
}
