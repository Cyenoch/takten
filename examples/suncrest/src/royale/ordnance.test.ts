import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import type { EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import { Collider3D, Physics3D, RigidBody3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { Tables } from "@takten/tables";
import { addTransform3D, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Action, Motion } from "./control";
import { Life, Member } from "./match";

let game: Awaited<ReturnType<typeof createTestGame>>;
let items: typeof import("./items");
let events: typeof import("./events");
let layout: typeof import("./layout");
let ordnance: typeof import("./ordnance");
let inventory: typeof import("./inventory");
beforeAll(async () => {
  game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  items = await import("./items");
  events = await import("./events");
  layout = await import("./layout");
  ordnance = await import("./ordnance");
  inventory = await import("./inventory");
}, 30000);
afterAll(async () => game.close());

function scene(app: App) {
  const { world } = app;
  const { Inventory } = items;
  const physics = app.get(Physics3D);
  const ctx = {
    match: 1,
    world,
    physics,
    tables: game.app.get(Tables),
    floorAt: (p: Vec3) => (p.y >= 2 ? 2 : 1),
  };
  const simulation = ordnance.ordnanceSystem(ctx);
  function box(x: number, y: number, z: number, hx: number, hy: number, hz: number) {
    const entity = world.spawn();
    addTransform3D(world, entity, { x, y, z });
    world.add(entity, RigidBody3D, { type: "fixed" });
    world.add(entity, Collider3D, { hx, hy, hz });
    return entity;
  }
  box(0, -0.25, 0, 20, 0.25, 20);
  function actor(id: number, x: number, y = 0.8, z = 0) {
    const entity = world.spawn();
    addTransform3D(world, entity, { x, y, z });
    world.add(entity, Member, { actor: id });
    world.add(entity, Life);
    world.add(entity, Action);
    world.add(entity, Motion, { phase: "walking" });
    world.add(entity, Inventory);
    return entity;
  }
  const owner = actor(10, 0);
  function arm(item: "frag" | "cryo-arc" | "thermite", sequence = 1, who = owner) {
    world.mutate(who, Inventory, (k) => {
      k.items.set(0, item);
      k.quantities.set(0, 1);
    });
    expect(simulation.prime(who, 0, 0, sequence)).toBe(true);
  }
  function advance(start: number, end: number) {
    for (let step = start; step <= end; step++) simulation.advance(step);
  }
  const hp = (entity: EntityId) => world.getField(entity, Life, "health");
  return { world, physics, simulation, box, actor, owner, arm, advance, hp, ctx, app };
}
function trial(check: (s: ReturnType<typeof scene>) => void) {
  return runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 512, deterministic: true, rollback: true })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() }))
          .component(...layout.royaleLayout.components),
      );
      check(scene(app));
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  );
}

test("a committed doorway blocks flight and radial damage, replay preserves the preview and attribution", () =>
  trial(({ world, app, actor, owner, arm, box, simulation, advance, hp }) => {
    const wall = box(2, 1, 0, 0.1, 1, 2);
    const exposed = actor(11, 1);
    const sheltered = actor(12, 2.5);
    app.step();
    arm("frag");
    inventory.cancelAction(world, owner);
    const velocity = { x: 9, y: 3, z: 0 };
    expect(simulation.release(owner, 0, velocity)).toBeUndefined();
    expect(world.get(owner, items.Inventory).quantities[0]).toBe(1);
    arm("frag", 2);
    const before = world.stateHash();
    const path = simulation.preview(owner, velocity);
    expect(world.stateHash()).toBe(before);
    expect(world.events.count(events.Detonation)).toBe(0);
    expect(path).toHaveLength(79);
    expect(Math.max(...path.map((point) => point.x))).toBeLessThan(1.9);
    const grenade = simulation.release(owner, 0, velocity)!;
    expect(simulation.release(owner, 0, velocity)).toBeUndefined();
    expect(world.get(owner, items.Inventory).quantities[0]).toBe(0);
    world.set(owner, Life, { phase: "eliminated" });
    advance(1, 30);
    const saved = world.snapshot();
    const replay = () => {
      advance(31, 77);
      expect(world.get(grenade, Transform3D)).toMatchObject(path[77]!);
      expect(hp(exposed)).toBe(100);
      const impacts = simulation.advance(78);
      expect(
        world.events.drain(events.Detonation, (e) =>
          expect(e).toMatchObject({
            item: "frag",
            match: 1,
            actor: 10,
            life: 1,
            sequence: 2,
            x: path[78]!.x,
            z: path[78]!.z,
          }),
        ),
      ).toBe(1);
      expect(impacts).toContainEqual(
        expect.objectContaining({
          victim: exposed,
          actor: 10,
          life: 1,
          sequence: 2,
          cause: "frag",
        }),
      );
      expect(hp(exposed)).toBeLessThan(100);
      expect(hp(sheltered)).toBe(100);
      expect(world.isAlive(grenade)).toBe(false);
      return world.stateHash();
    };
    const hash = replay();
    world.restore(saved);
    expect(replay()).toBe(hash);
    world.remove(wall, Collider3D);
    app.step();
    world.set(owner, Life, { phase: "alive" });
    arm("frag", 3);
    expect(Math.max(...simulation.preview(owner, velocity).map((p) => p.x))).toBeGreaterThan(2);
  }));

test("Cryo-Arc follows the struck local offset, falls on life loss and refreshes a single slow", () =>
  trial(({ world, app, actor, owner, arm, simulation, advance, hp, physics, ctx }) => {
    const host = actor(11, 2);
    world.add(host, RigidBody3D, { type: "kinematic" });
    world.add(host, Collider3D, { membership: 2, hx: 0.3, hy: 0.8, hz: 0.3 });
    const teammate = actor(12, 5, 0.8, 1);
    const squad = world.spawn();
    world.set(owner, Member, { squad });
    world.set(teammate, Member, { squad });
    app.step();
    arm("cryo-arc");
    const grenade = simulation.release(owner, 0, { x: 18, y: 0, z: 0 })!;
    advance(1, 10);
    expect(world.get(grenade, items.Ordnance)).toMatchObject({ phase: "stuck", host, hostLife: 1 });
    const old = world.get(grenade, Transform3D);
    physics.target(host, { x: 5, y: 0.8, z: 0, qy: 1, qw: 0, qx: 0, qz: 0 });
    app.step();
    advance(11, 12);
    const moved = world.get(grenade, Transform3D);
    expect(moved.x).toBeCloseTo(5 + (2 - old.x));
    const saved = world.snapshot();
    world.set(host, Life, { life: 2 });
    advance(13, 14);
    expect(world.get(grenade, items.Ordnance).phase).toBe("flying");
    expect(world.get(grenade, Transform3D).y).toBeLessThan(moved.y);
    world.restore(saved);
    world.destroyImmediate(owner);
    world.set(host, Life, { slowedUntil: 120 });
    advance(13, 89);
    expect(hp(host)).toBe(100);
    const hits = simulation.advance(90);
    expect(world.events.drain(events.Detonation, (e) => expect(e.item).toBe("cryo-arc"))).toBe(1);
    expect(hits.map((hit) => hit.victim)).toEqual([host]);
    expect(hp(host)).toBe(55);
    expect(hp(teammate)).toBe(100);
    expect(world.getField(host, Life, "slowedUntil")).toBe(210);
    expect(ordnance.slowFactor(ctx, host, 209)).toBe(0.65);
    expect(ordnance.slowFactor(ctx, host, 210)).toBe(1);
  }));

test("two patches burn once per source every 30 steps on one floor and retire at 240", () =>
  trial(({ world, app, box, actor, arm, owner, simulation, advance, hp }) => {
    box(0, 2, 0, 2, 0.05, 2);
    const upstairs = actor(11, 0, 2.85);
    const opponent = actor(12, 1);
    const other = actor(13, 0);
    app.step();
    const velocity = { x: 0, y: -6, z: 0 };
    arm("thermite", 1);
    const contact = simulation.preview(owner, velocity).length - 1;
    const first = simulation.release(owner, 0, velocity)!;
    arm("thermite", 2, other);
    const second = simulation.release(other, 0, velocity)!;
    world.destroyImmediate(owner);
    world.destroyImmediate(other);
    advance(1, contact);
    expect(world.events.drain(events.Detonation, (e) => expect(e.item).toBe("thermite"))).toBe(2);
    expect(world.get(first, items.Ordnance)).toMatchObject({
      phase: "burning",
      expiresAt: contact + 240,
    });
    for (let i = 1; i <= 8; i++) {
      const pulse = contact + i * 30;
      advance(pulse - 29, pulse - 1);
      expect(hp(opponent)).toBe(100);
      const impacts = simulation.advance(pulse);
      expect(impacts.map((hit) => hit.actor)).toEqual([10, 13]);
      expect(simulation.advance(pulse)).toHaveLength(0);
      expect(hp(upstairs)).toBe(100);
      expect(hp(opponent)).toBe(76);
      world.setField(opponent, Life, "health", 100);
    }
    expect(world.isAlive(first)).toBe(false);
    expect(world.isAlive(second)).toBe(false);
    expect(world.events.count(events.Detonation)).toBe(0);
  }));
