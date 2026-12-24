import { describe, expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { ChildOf, Transform2D } from "@takten/transform";

import { BodyType, RigidBody2D, Velocity2D } from "../components";
import { JointBreak2D, type JointBreakEvent2D } from "../events";
import { Frames, frame } from "../hierarchy";
import { Joint2D, JointA, JointB, JointKind, addJoint } from "../joints";
import { box, circle } from "../shapes";
import type { Contract, Scene } from "./scene";

export function jointTests({ scene }: Contract): void {
  const distance = (s: Scene, a: EntityId, b: EntityId) =>
    Math.hypot(s.at(b).x - s.at(a).x, s.at(b).y - s.at(a).y);
  const asleep = (s: Scene, e: EntityId) => s.app.world.getField(e, RigidBody2D, "sleeping");
  const joint = (s: Scene, e: EntityId) => s.app.world.get(e, Joint2D);
  const set = (s: Scene, e: EntityId, values: Partial<ReturnType<typeof joint>>) =>
    s.app.world.mutate(e, Joint2D, (j) => void Object.assign(j, values));

  describe("joints", () => {
    test("a revolute joint holds the anchors together while the body swings like a pendulum", () => {
      const s = scene();
      const post = s.fixed({ x: 0, y: 0 }, box(5, 5));
      const bob = s.body({ x: 100, y: 0 }, circle(10));
      addJoint(s.app.world, post, bob, { kind: JointKind.Revolute, x: 0, y: 0 });
      let lowest = 0;
      let left = 0;
      for (let i = 0; i < 240; i++) {
        s.app.step();
        expect(Math.abs(distance(s, post, bob) - 100)).toBeLessThan(1);
        lowest = Math.max(lowest, s.at(bob).y);
        left = Math.min(left, s.at(bob).x);
        // The bob turns with the arm.
        const { rotation, x, y } = s.at(bob);
        expect(Math.hypot(detCos(rotation) * 100 - x, detSin(rotation) * 100 - y)).toBeLessThan(1);
      }
      expect(lowest).toBeGreaterThan(98);
      // It nearly gets back to its height on the other side.
      expect(left).toBeLessThan(-90);
    });

    test("a revolute joint can turn more than once before it stops at its limit", () => {
      const s = scene({ gravityY: 0 });
      const wheel = s.body({ x: 0, y: 0 }, circle(10));
      const axle = addJoint(s.app.world, wheel, null, {
        kind: JointKind.Revolute,
        x: 0,
        y: 0,
        limited: true,
        lower: -8,
        upper: 8,
        motorSpeed: 6,
        motorMax: 3e5,
      });
      let farthest = 0;
      const run = () => {
        farthest = 0;
        for (let i = 0; i < 200; i++) {
          s.app.step();
          farthest = Math.max(farthest, Math.abs(s.at(wheel).rotation));
        }
      };
      run();
      const end = s.at(wheel).rotation;
      expect(Math.abs(Math.abs(end) - 8)).toBeLessThan(0.05);
      expect(farthest).toBeLessThan(8.15);
      set(s, axle, { motorSpeed: -6 });
      run();
      expect(Math.abs(s.at(wheel).rotation + end)).toBeLessThan(0.1);
    });

    test("a limited revolute joint stops at its angles, its motor turns it there and gives way above its torque", () => {
      const s = scene({ gravityY: 0 });
      const door = s.body({ x: 50, y: 0 }, box(50, 5));
      const hinge = addJoint(s.app.world, door, null, { kind: JointKind.Revolute, x: 0, y: 0 });
      // With the world as `b` the angle of the door counts backwards.
      set(s, hinge, {
        limited: true,
        lower: -1,
        upper: 0.5,
        motorSpeed: -2,
        motorMax: 1e9,
      });
      s.app.stepN(15);
      expect(s.velocity(door).angular).toBeCloseTo(2, 1);
      s.app.stepN(60);
      expect(s.at(door).rotation).toBeCloseTo(1, 1);
      set(s, hinge, { motorSpeed: 2 });
      s.app.stepN(90);
      expect(s.at(door).rotation).toBeCloseTo(-0.5, 1);
      expect(s.at(door).x).toBeCloseTo(50 * detCos(0.5), 0);
      // Far too weak to lift the door against gravity.
      const heavy = scene();
      const flap = heavy.body({ x: 50, y: 0 }, box(50, 5));
      addJoint(heavy.app.world, flap, null, {
        kind: JointKind.Revolute,
        x: 0,
        y: 0,
        motorSpeed: 0,
        motorMax: 10,
      });
      heavy.app.stepN(20);
      expect(heavy.at(flap).rotation).toBeGreaterThan(0.3);
    });

    test("a distance joint is a rod, with limits a rope, with hertz a spring", () => {
      const s = scene();
      const world = s.app.world;
      const hang = (x: number, at: number) => {
        const ball = s.body({ x, y: at }, circle(5), { linearDamping: 0.5 });
        return { ball, at: { x, y: at, endX: x, endY: 0 } };
      };
      const rod = hang(0, 60);
      addJoint(world, rod.ball, null, { kind: JointKind.Distance, ...rod.at });
      const rope = hang(100, 60);
      addJoint(world, rope.ball, null, {
        kind: JointKind.Distance,
        ...rope.at,
        limited: true,
        lower: 0,
        upper: 100,
      });
      const spring = hang(200, 60);
      const coil = addJoint(world, spring.ball, null, {
        kind: JointKind.Distance,
        ...spring.at,
        hertz: 1,
        damping: 0.3,
      });
      s.app.stepN(12);
      // The rope is still slack.
      expect(s.velocity(rope.ball).vy).toBeGreaterThan(150);
      let lowest = 0;
      for (let i = 0; i < 400; i++) {
        s.app.step();
        expect(Math.abs(s.at(rod.ball).y - 60)).toBeLessThan(0.5);
        expect(s.at(rope.ball).y).toBeLessThan(101);
        lowest = Math.max(lowest, s.at(spring.ball).y);
      }
      expect(s.at(rope.ball).y).toBeCloseTo(100, 0);
      // It hangs where the spring carries the weight: g / (2 pi hertz)^2 below its length.
      const sag = 980 / (4 * Math.PI * Math.PI);
      expect(Math.abs(s.at(spring.ball).y - 60 - sag)).toBeLessThan(2);
      expect(lowest).toBeGreaterThan(60 + 1.2 * sag);
      expect(joint(s, coil).force / (Math.PI * 25 * 980)).toBeCloseTo(1, 1);
    });

    test("a prismatic joint only lets the body slide along the axis, driven by its motor up to the limit", () => {
      const s = scene();
      const rail = s.fixed({ x: 0, y: 0 }, box(5, 5));
      const lift = s.body({ x: 40, y: 0 }, box(20, 5));
      const j = addJoint(s.app.world, rail, lift, {
        kind: JointKind.Prismatic,
        x: 40,
        y: 0,
        axis: -Math.PI / 2,
        limited: true,
        lower: 0,
        upper: 80,
        motorSpeed: 60,
        motorMax: 1e7,
      });
      // Off centre, so that it would tip.
      s.body({ x: 55, y: -11 }, box(5, 5));
      s.app.stepN(60);
      expect(s.at(lift).y).toBeLessThan(-50);
      expect(s.at(lift).y).toBeGreaterThan(-70);
      s.app.stepN(60);
      expect(s.at(lift).y).toBeCloseTo(-80, 0);
      expect(s.at(lift).x).toBeCloseTo(40, 0);
      expect(Math.abs(s.at(lift).rotation)).toBeLessThan(0.02);
      set(s, j, { motorMax: 0 });
      s.app.stepN(90);
      expect(s.at(lift).y).toBeCloseTo(0, 0);
    });

    test("a groove joint carries a car on sprung wheels that its motor turns", () => {
      const s = scene();
      s.fixed({ x: 0, y: 50 }, { ...box(2000, 10), friction: 1 });
      const car = s.body({ x: 0, y: 0 }, box(40, 8));
      const wheels = [-30, 30].map((x) => {
        const wheel = s.body({ x, y: 20 }, { ...circle(12), friction: 1 });
        addJoint(s.app.world, car, wheel, {
          kind: JointKind.Groove,
          x,
          y: 20,
          axis: Math.PI / 2,
          hertz: 4,
          damping: 0.7,
          motorSpeed: 8,
          motorMax: 1e7,
        });
        return wheel;
      });
      s.app.stepN(120);
      expect(s.at(car).x).toBeGreaterThan(60);
      expect(s.velocity(car).vx).toBeCloseTo(8 * 12, -1);
      expect(Math.abs(s.at(car).rotation)).toBeLessThan(0.2);
      for (const [i, wheel] of wheels.entries()) {
        const { rotation, x, y } = s.at(car);
        const dx = s.at(wheel).x - x;
        const dy = s.at(wheel).y - y;
        const along = detCos(rotation) * dx + detSin(rotation) * dy;
        expect(along).toBeCloseTo(i === 0 ? -30 : 30, 0);
        // The springs give way a little under the weight.
        expect(detCos(rotation) * dy - detSin(rotation) * dx).toBeLessThan(20);
      }
    });

    test("a weld keeps two bodies in place and angle to each other", () => {
      const s = scene();
      const a = s.body({ x: 0, y: 0 }, box(20, 5), {}, { angular: 3, vx: 50 });
      const b = s.body({ x: 40, y: 0, rotation: 1 }, box(5, 20));
      addJoint(s.app.world, a, b, { kind: JointKind.Weld, x: 20, y: 0 });
      s.fixed({ x: 0, y: 150 }, box(500, 10));
      s.app.stepN(180);
      expect(Math.abs(s.at(b).rotation - s.at(a).rotation - 1)).toBeLessThan(0.05);
      expect(Math.abs(distance(s, a, b) - 40)).toBeLessThan(1);
    });

    test("a weld with hertz bends under a load and springs back", () => {
      const s = scene({ gravityY: 0 });
      const branch = s.body({ x: 50, y: 0 }, box(50, 4));
      addJoint(s.app.world, branch, null, {
        kind: JointKind.Weld,
        x: 0,
        y: 0,
        hertz: 2,
        damping: 0.5,
      });
      s.physics.applyImpulse(branch, 0, 800 * 100, 100, 0);
      let most = 0;
      for (let i = 0; i < 300; i++) {
        s.app.step();
        most = Math.max(most, s.at(branch).rotation);
      }
      expect(most).toBeGreaterThan(0.05);
      expect(Math.abs(s.at(branch).rotation)).toBeLessThan(0.01);
      expect(Math.abs(s.at(branch).x - 50)).toBeLessThan(0.5);
    });

    test("joined bodies pass through each other unless `collide` is set, others do not", () => {
      for (const collide of [false, true]) {
        const s = scene({ gravityY: 0 });
        const a = s.body({ x: 0, y: 0 }, box(10, 10));
        const b = s.body({ x: 60, y: 0 }, box(10, 10), {}, { vx: -100 });
        const rope = addJoint(s.app.world, a, b, {
          kind: JointKind.Distance,
          x: 0,
          y: 0,
          endX: 60,
          endY: 0,
          limited: true,
          upper: 100,
          collide,
        });
        s.app.stepN(60);
        expect(s.count("begin")).toBe(collide ? 1 : 0);
        expect(s.at(b).x < s.at(a).x).toBe(!collide);
        if (collide) continue;
        // Without the joint they meet again.
        s.app.world.set(b, Transform2D, { x: s.at(a).x + 15, y: 0 });
        s.app.step();
        expect(s.count("begin")).toBe(0);
        s.app.world.destroyImmediate(rope);
        s.app.step();
        expect(s.count("begin")).toBe(1);
      }
    });

    for (const [name, type] of [
      ["static", BodyType.Static],
      ["kinematic", BodyType.Kinematic],
    ] as const) {
      test(`a weld stops reporting load when its last dynamic body becomes ${name}`, () => {
        const s = scene();
        const world = s.app.world;
        const load = s.body({ x: 5, y: 0 }, circle(5));
        const weld = addJoint(world, load, null, { kind: JointKind.Weld, x: 0, y: 0, hertz: 2 });
        const breaks: EntityId[] = [];
        s.app.onStepEvent(JointBreak2D, (ev) => void breaks.push(ev.joint));
        s.app.stepN(5);
        expect(joint(s, weld).force).toBeGreaterThan(0);
        expect(joint(s, weld).torque).toBeGreaterThan(0);
        world.set(load, RigidBody2D, { type });
        set(s, weld, { breakForce: 1, breakTorque: 1 });
        s.app.step();
        expect(breaks).toEqual([]);
        expect(joint(s, weld)).toMatchObject({ force: 0, torque: 0 });
        set(s, weld, { breakForce: 0, breakTorque: 0 });
        world.set(load, RigidBody2D, { type: BodyType.Dynamic });
        s.app.step();
        expect(joint(s, weld).force).toBeGreaterThan(0);
      });
    }

    test("a joint breaks above its force, tells so and lets go", () => {
      const s = scene();
      const breaks: JointBreakEvent2D[] = [];
      s.app.onStepEvent(JointBreak2D, (ev) => void breaks.push({ ...ev }));
      const weight = 400 * 980;
      const hang = (x: number, breakForce: number) => {
        const load = s.body({ x, y: 0 }, box(10, 10));
        return {
          load,
          joint: addJoint(s.app.world, load, null, { kind: JointKind.Weld, x, y: 0, breakForce }),
        };
      };
      const strong = hang(0, 1.5 * weight);
      const weak = hang(100, 0.8 * weight);
      s.app.stepN(60);
      expect(breaks.map((ev) => [ev.joint, ev.a])).toEqual([[weak.joint, weak.load]]);
      expect(breaks[0]!.force).toBeGreaterThan(0.8 * weight);
      expect(breaks[0]!.x).toBeCloseTo(100, 1);
      expect(s.app.world.isAlive(weak.joint)).toBe(false);
      expect(s.at(weak.load).y).toBeGreaterThan(100);
      expect(Math.abs(s.at(strong.load).y)).toBeLessThan(0.5);
      expect(joint(s, strong.joint).force / weight).toBeCloseTo(1, 1);
      // A hit is too much for the other one.
      s.physics.applyImpulse(strong.load, 0, weight);
      s.app.stepN(2);
      expect(breaks.length).toBe(2);
    });

    test("a joint with values that cannot be is named and changes nothing, and works once they are right", () => {
      const cases: [string, Partial<ReturnType<typeof joint>>][] = [
        ["unknown kind", { kind: 9 }],
        ["lower", { limited: true, lower: 1, upper: -1 }],
        ["damping", { hertz: 2, damping: -0.1 }],
        ["hertz", { hertz: -1 }],
        ["axis", { axis: 1e12 }],
        ["restAngle", { restAngle: -1e12 }],
        ["axis", { axis: NaN }],
      ];
      for (const [message, values] of cases) {
        const s = scene();
        const door = s.body({ x: 50, y: 0 }, box(50, 5));
        const hinge = addJoint(s.app.world, door, null, { kind: JointKind.Revolute, x: 0, y: 0 });
        s.app.stepN(3);
        const { axis, damping, hertz, kind, limited, restAngle } = joint(s, hinge);
        const at = s.at(door);
        const checkpoint = s.app.world.snapshot();
        set(s, hinge, values);
        expect(() => s.app.step()).toThrow(new RegExp(`joint ${hinge}: .*${message}`));
        expect(s.at(door)).toEqual(at);
        expect(s.app.world.restoreStatus).toBe("faulted");
        s.app.world.restore(checkpoint);
        set(s, hinge, { axis, damping, hertz, kind, limited, restAngle });
        s.app.stepN(3);
        expect(s.at(door).rotation).toBeGreaterThan(at.rotation);
      }
    });

    test("a joint needs JointA and a transform on each connected entity", () => {
      const s = scene();
      const world = s.app.world;
      const load = s.body({ x: 0, y: 0 }, circle(5));
      const pin = world.spawn();
      world.add(pin, Joint2D);
      world.relate(pin, JointB, load);
      expect(() => s.app.step()).toThrow(`joint ${pin} has no JointA`);
      const post = world.spawn();
      world.relate(pin, JointA, post);
      expect(() => s.app.step()).toThrow(`joint ${pin}: entity ${post} has no Transform2D`);
      world.add(post, Transform2D);
      s.app.step();
      expect(joint(s, pin).force).toBeGreaterThan(0);
    });

    test("joint endpoints must resolve to distinct bodies, even through children", () => {
      const s = scene();
      const world = s.app.world;
      const body = s.body({ x: 0, y: 0 }, circle(5));
      const pin = addJoint(world, body, body, { kind: JointKind.Weld, x: 0, y: 0 });
      const message = `joint ${pin} connects a body with itself`;
      expect(() => s.app.step()).toThrow(message);
      const child = s.fixed({ x: 10, y: 0 }, circle(2));
      world.relate(child, ChildOf, body);
      world.relate(pin, JointB, child);
      expect(() => s.app.step()).toThrow(message);
    });

    test("a joint goes with its body and may hold a child of one", () => {
      const s = scene();
      const world = s.app.world;
      const body = s.body({ x: 0, y: 0 }, box(10, 10), { gravityScale: 0 });
      const hand = s.fixed({ x: 30, y: 0 }, { ...circle(2), density: 0 });
      world.relate(hand, ChildOf, body);
      const ball = s.body({ x: 30, y: 40 }, circle(5));
      const rope = addJoint(world, hand, ball, {
        kind: JointKind.Distance,
        x: 30,
        y: 0,
        endX: 30,
        endY: 40,
      });
      s.app.step();
      // Holding the ball turns the body.
      expect(s.velocity(body).angular).toBeGreaterThan(0);
      world.destroyImmediate(body);
      expect(world.isAlive(rope)).toBe(false);
      s.app.stepN(30);
      expect(s.velocity(ball).vy).toBeGreaterThan(400);
    });

    test("a ragdoll of nested bodies moves like one of root bodies, also when its bones turn dynamic in flight", () => {
      const ragdoll = (nested: boolean) => {
        const s = scene();
        const world = s.app.world;
        s.fixed({ x: 0, y: 150 }, box(500, 10));
        const bones: EntityId[] = [];
        for (let i = 0; i < 4; i++) {
          const x = nested && i > 0 ? 24 : 24 * i;
          const bone = s.body({ x, y: 0 }, box(10, 4), { type: BodyType.Kinematic }, { vx: 100 });
          const above = bones.at(-1);
          if (above !== undefined) {
            if (nested) world.relate(bone, ChildOf, above);
            addJoint(world, above, bone, {
              kind: JointKind.Revolute,
              x: 24 * i - 12,
              y: 0,
              limited: true,
              lower: -1,
              upper: 1,
            });
          }
          bones.push(bone);
        }
        s.app.stepN(30);
        for (const e of bones) {
          world.mutate(e, RigidBody2D, (b) => void (b.type = BodyType.Dynamic));
          expect(s.velocity(e).vx).toBe(100);
        }
        const frames = new Frames(world);
        const places: ReturnType<typeof frame>[] = [];
        for (let i = 0; i < 90; i++) {
          s.app.step();
          for (const e of bones) {
            const place = frame();
            frames.of(e, place);
            places.push(place);
          }
        }
        return places;
      };
      const root = ragdoll(false);
      const nested = ragdoll(true);
      for (const [i, place] of nested.entries()) {
        expect(Math.abs(place.x - root[i]!.x)).toBeLessThan(1);
        expect(Math.abs(place.y - root[i]!.y)).toBeLessThan(1);
        expect(Math.abs(place.rotation - root[i]!.rotation)).toBeLessThan(0.05);
      }
      // It flew on from where it was, and fell.
      expect(root.at(-1)!.x).toBeGreaterThan(150);
      expect(root.at(-1)!.y).toBeGreaterThan(100);
    });

    describe("and sleeping", () => {
      /** A chain of three links hanging from a kinematic hook, asleep. */
      const chain = () => {
        const s = scene();
        const hook = s.body({ x: 0, y: 0 }, null, { type: BodyType.Kinematic });
        let above = hook;
        const links: EntityId[] = [];
        const joints: EntityId[] = [];
        for (let i = 0; i < 3; i++) {
          const link = s.body({ x: 0, y: 20 + 30 * i }, box(3, 15));
          joints.push(
            addJoint(s.app.world, above, link, { kind: JointKind.Revolute, x: 0, y: 5 + 30 * i }),
          );
          links.push(link);
          above = link;
        }
        s.app.stepN(60);
        expect(links.map((e) => asleep(s, e))).toEqual([true, true, true]);
        return { s, hook, links, joints };
      };

      const CAUSES: readonly (readonly [string, (w: ReturnType<typeof chain>) => void])[] = [
        ["an impulse on one link", ({ s, links }) => s.physics.applyImpulse(links[2]!, 5000, 0)],
        [
          "what it hangs from starts to move",
          ({ s, hook }) => s.app.world.set(hook, Velocity2D, { vx: 20 }),
        ],
        [
          "what it hangs from is put elsewhere",
          ({ s, hook }) => s.app.world.set(hook, Transform2D, { x: 3 }),
        ],
        [
          "a changed joint",
          ({ s, joints }) => set(s, joints[1]!, { motorSpeed: 1, motorMax: 1e8 }),
        ],
        ["a destroyed joint", ({ s, joints }) => void s.app.world.destroyImmediate(joints[0]!)],
        [
          "a new joint",
          ({ s, links }) =>
            void addJoint(s.app.world, links[2]!, null, {
              kind: JointKind.Distance,
              x: 0,
              y: 80,
              endX: 50,
              endY: 80,
              length: 30,
            }),
        ],
      ];
      for (const [cause, disturb] of CAUSES) {
        test(`a hanging chain sleeps as a whole and wakes up by ${cause}`, () => {
          const w = chain();
          const before = w.links.map((e) => w.s.at(e));
          w.s.app.stepN(30);
          expect(w.links.map((e) => w.s.at(e))).toEqual(before);
          disturb(w);
          w.s.app.step();
          expect(asleep(w.s, w.links[0]!)).toBe(false);
          w.s.app.stepN(5);
          expect(w.s.at(w.links[0]!)).not.toEqual(before[0]!);
        });
      }
    });
  });
}
