import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp, type App } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { type ComponentInit, type EntityId } from "@takten/ecs";
import { Collider3D, Physics3D, RigidBody3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { headlessPlatform } from "@takten/platform/headless";
import { Tables } from "@takten/tables";
import { addTransform3D, transform3D, Transform3D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Action, Motion } from "./control";
import { Life, Member } from "./match";
import type { Transfer, Operation } from "./inventory";

let game: Awaited<ReturnType<typeof createTestGame>>;
let items: typeof import("./items");
let layout: typeof import("./layout");
let inventory: typeof import("./inventory");
let catalog: typeof import("@project/tables");
beforeAll(async () => {
  game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  game.step(1);
  items = await import("./items");
  layout = await import("./layout");
  inventory = await import("./inventory");
  catalog = await import("@project/tables");
}, 30000);
afterAll(async () => game.close());

function setup(app?: App) {
  const { world } =
    app ??
    buildTestApp(
      createApp({ maxEntities: 512 })
        .use(transform3D())
        .component(...layout.royaleLayout.components),
    );
  const tables = game.app.get(Tables);
  const origin = { x: 0, y: 40, z: 0 };
  const ctx = {
    world,
    tables,
    physics: (app ?? game.app).get(Physics3D),
    floorAt: () => 1,
    dropPoint: () => origin,
    unlocked: () => true,
  };
  const { Inventory, Pickup } = items;
  function operator(id: number) {
    const actor = world.spawn();
    addTransform3D(world, actor, origin);
    world.add(actor, Member, { actor: id, controller: id === 1 ? "bot" : "human" });
    world.add(actor, Life);
    world.add(actor, Motion, { phase: "walking" });
    world.add(actor, Action);
    world.add(actor, Inventory);
    return actor;
  }
  const actor = operator(2);
  function loot(data: ComponentInit<typeof Pickup.schema>) {
    const source = world.spawn();
    addTransform3D(world, source, { ...origin, x: 1 });
    world.add(source, Pickup, { floor: 1, quantity: 1, ...data });
    return source;
  }
  function request(operation: Operation, who = actor): Transfer {
    return {
      actor: who,
      life: 1,
      generation: 0,
      revision: world.getField(who, Inventory, "revision"),
      sequence: 1,
      operation,
    };
  }
  function execute(operation: Operation) {
    return inventory.transfer(ctx, request(operation));
  }
  function take(source: EntityId, quantity = 1) {
    return execute({
      kind: "take",
      source,
      slot: 0,
      revision: world.getField(source, Pickup, "revision"),
      quantity,
    });
  }
  return {
    ctx,
    world,
    actor,
    tables,
    operator,
    loot,
    request,
    execute,
    take,
    bag: () => world.get(actor, Inventory),
  };
}

test("floor contact and an intervening operator allow looting while a solid wall blocks it", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(
        createApp({ maxEntities: 512, deterministic: true, rollback: true })
          .use(transformPlugin)
          .use(physics3dPlugin({ backend: rapierPhysics3d() }))
          .component(...layout.royaleLayout.components),
      );
      const { world, actor, loot, take, operator } = setup(app);
      world.set(actor, Transform3D, { y: 0.8 });
      const floor = world.spawn();
      addTransform3D(world, floor, { y: -0.25 });
      world.add(floor, RigidBody3D, { type: "fixed" });
      world.add(floor, Collider3D, { hx: 4, hy: 0.25, hz: 4 });
      const ground = loot({ item: "cell" });
      world.set(ground, Transform3D, { x: 0, y: 0 });
      const behind = loot({ item: "battery" });
      world.set(behind, Transform3D, { x: 1.6, y: 0.8 });
      const blocked = loot({ item: "syringe" });
      world.set(blocked, Transform3D, { x: 1.6, y: 0 });
      app.step();
      const onFloor = take(ground);
      const between = operator(1);
      world.set(between, Transform3D, { x: 0.8, y: 0.8 });
      world.add(between, RigidBody3D, { type: "kinematic" });
      world.add(between, Collider3D, {
        shape: "capsule",
        radius: 0.44,
        halfHeight: 0.38,
        membership: 2,
      });
      app.step();
      const pastOperator = take(behind);
      const wall = world.spawn();
      addTransform3D(world, wall, { x: 1.3, y: 1 });
      world.add(wall, RigidBody3D, { type: "fixed" });
      world.add(wall, Collider3D, { hx: 0.05, hy: 1, hz: 2, membership: 1 });
      app.step();
      expect(take(blocked)).toMatchObject({ ok: false, reason: "inaccessible" });
      expect([onFloor.ok, pastOperator.ok]).toEqual([true, true]);
    }),
    headlessPlatform({ readFile: (path) => Bun.file(path).bytes() }),
  ));

test("a contested pickup commits once by actor ID across duplicate input and restore", () => {
  const { ctx, world, actor, operator, loot, request } = setup();
  const bot = operator(1);
  const source = loot({ item: "cell" });
  const claim = { kind: "take", source, slot: 0, revision: 0, quantity: 1 } as const;
  const human = request(claim);
  const first = request(claim, bot);
  const snapshot = world.snapshot();
  const run = (commands: Transfer[]) => {
    const results = inventory.resolveTransfers(ctx, commands);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(world.get(bot, items.Inventory).quantities[0]).toBe(1);
    expect(world.get(actor, items.Inventory).quantities[0]).toBe(0);
    expect(world.get(source, items.Pickup).quantity).toBe(0);
    return world.stateHash();
  };
  const hash = run([human, first, first]);
  world.restore(snapshot);
  expect(run([first, human, first])).toBe(hash);
});

test("all five grids fill partial stacks first, keep the remainder and reject a lossy exchange", () => {
  const { world, tables, actor, bag, take, loot, execute } = setup();
  for (const [i, pack] of catalog.backpacks.ids.entries()) {
    const size = [8, 10, 12, 14, 16][i]!;
    world.set(actor, items.Inventory, { backpack: pack });
    expect(inventory.capacity(tables, bag())).toBe(size);
    for (const row of [
      ...tables.all(catalog.ammo),
      ...tables.all(catalog.healing),
      ...tables.all(catalog.ordnance),
    ]) {
      const { stack, id } = row;
      const contents = bag();
      contents.items.fill("stock-1", 0, size);
      contents.quantities.fill(1, 0, size);
      contents.items[size - 1] = "none";
      contents.quantities[size - 1] = 0;
      if (stack > 1) {
        contents.items[1] = id;
        contents.quantities[1] = stack - 1;
      }
      world.set(actor, items.Inventory, contents);
      const source = loot({ item: id, quantity: stack + 2 });
      expect(take(source, stack + 2)).toMatchObject({
        ok: true,
        moved: stack + (stack > 1 ? 1 : 0),
      });
      expect(bag().quantities[size - 1]).toBe(stack);
      expect(world.getField(source, items.Pickup, "quantity")).toBe(stack > 1 ? 1 : 2);
      const before = world.stateHash();
      expect(take(source)).toMatchObject({ ok: false, reason: "full" });
      expect(execute({ kind: "exchange", source, slot: 0, revision: 1, to: "primary" }).ok).toBe(
        false,
      );
      expect(world.stateHash()).toBe(before);
    }
  }
});

test("split, merge, quick swap, box exchange and recover a dropped stack on the same floor", () => {
  const { world, actor, bag, execute, take, loot } = setup();
  expect(take(loot({ item: "shells", quantity: 16 }), 16).ok).toBe(true);
  expect(execute({ kind: "move", from: 0, to: 4, quantity: 6 }).ok).toBe(true);
  expect(bag().quantities.slice(0, 5)).toEqual([10, 0, 0, 0, 6]);
  expect(execute({ kind: "move", from: 4, to: 0, quantity: 6 }).ok).toBe(true);
  expect(execute({ kind: "swap", from: 0, to: 7 }).ok).toBe(true);
  const box = world.spawn();
  addTransform3D(world, box, world.get(actor, Transform3D));
  world.add(box, items.Inventory);
  world.mutate(box, items.Inventory, (k) => {
    k.items.set(0, "battery");
    k.quantities.set(0, 2);
  });
  expect(execute({ kind: "exchange", source: box, slot: 0, to: 7, revision: 0 }).ok).toBe(true);
  expect(bag().items[7]).toBe("battery");
  expect(world.get(box, items.Inventory).quantities[0]).toBe(16);
  const result = execute({ kind: "drop", from: 7, quantity: 1 });
  if (!result.ok) throw Error(result.reason);
  expect(world.get(result.dropped[0]!, items.Pickup)).toMatchObject({
    floor: 1,
    item: "battery",
    quantity: 1,
  });
  expect(take(result.dropped[0]!).ok).toBe(true);
  expect(bag().quantities[7]).toBe(2);
});

test("downgrade compacts first, rejects loss and permits explicit ordered overflow", () => {
  const { world, actor, bag, execute, take, loot } = setup();
  expect(take(loot({ item: "pack-4" })).ok).toBe(true);
  const full = bag();
  full.items.fill("cell");
  full.quantities.fill(2);
  world.set(actor, items.Inventory, full);
  const snapshot = world.snapshot();
  expect(execute({ kind: "drop", from: "backpack", quantity: 1 })).toMatchObject({ ok: true });
  expect(bag().quantities.slice(0, 8)).toEqual(Array(8).fill(4));
  world.restore(snapshot);
  full.items.fill("frag");
  full.quantities.fill(1);
  full.items[15] = "thermite";
  world.set(actor, items.Inventory, full);
  const source = loot({ item: "pack-1" });
  const exchange = { kind: "exchange", source, slot: 0, revision: 0, to: "backpack" } as const;
  const hash = world.stateHash();
  expect(execute(exchange).ok).toBe(false);
  expect(world.stateHash()).toBe(hash);
  const result = execute({ ...exchange, dropOverflow: true });
  if (!result.ok) throw Error(result.reason);
  expect(result.dropped.map((id) => world.getField(id, items.Pickup, "item"))).toEqual([
    "frag",
    "frag",
    "frag",
    "frag",
    "frag",
    "thermite",
  ]);
  expect(bag().items.slice(10)).toEqual(Array(6).fill("none"));
  expect(world.getField(source, items.Pickup, "item")).toBe("pack-4");
});

test("ownership, range, floor, life and closed containers gate transfers", () => {
  const { world, ctx, actor, operator, loot, request } = setup();
  const source = loot({ item: "syringe", floor: 2 });
  const command = request({ kind: "take", source, slot: 0, revision: 0, quantity: 1 });
  expect(inventory.transfer(ctx, command).ok).toBe(false);
  world.set(source, items.Pickup, { floor: 1 });
  world.set(source, Transform3D, { x: 2.01 });
  expect(inventory.transfer(ctx, command).ok).toBe(false);
  world.set(source, Transform3D, { x: 2 });
  expect(inventory.transfer({ ...ctx, unlocked: () => false }, command).ok).toBe(false);
  expect(
    inventory.transfer(
      ctx,
      request({ kind: "take", source: operator(1), slot: 0, revision: 0, quantity: 1 }),
    ).ok,
  ).toBe(false);
  world.set(actor, Life, { phase: "downed" });
  expect(inventory.transfer(ctx, command).ok).toBe(false);
  expect(world.getField(source, items.Pickup, "quantity")).toBe(1);
});

test("fire all ten guns to empty, gate cycling and held fire, reload only compatible reserves", async () => {
  const { draw, fire, startReload, finishReload, reserves } = await import("./arsenal");
  const { world, actor, ctx, tables, bag, take, loot } = setup();
  const snapshot = world.snapshot();
  for (const gun of tables.all(catalog.weapons)) {
    world.restore(snapshot);
    const instance = world.spawn();
    world.add(instance, items.Weapon, { gun: gun.id, loaded: gun.magazine });
    expect(take(loot({ item: gun.id, instance })).ok).toBe(true);
    expect(draw(ctx, actor, "primary")).toBe(true);
    const unrelated = gun.ammo === "heavy" ? "light" : "heavy";
    expect(take(loot({ item: unrelated, quantity: 20 }), 20).ok).toBe(true);
    for (let i = 0; i < gun.magazine; i++) {
      const step = 100 + i * gun.interval;
      if (!gun.automatic) expect(fire(ctx, actor, step, "held")).toBeUndefined();
      expect(fire(ctx, actor, step, gun.automatic ? "held" : "press")?.pellets).toBe(gun.pellets);
      expect(fire(ctx, actor, step + gun.interval - 1, "press")).toBeUndefined();
    }
    expect(fire(ctx, actor, 1000, "press")).toBeUndefined();
    expect(startReload(ctx, actor, 1000, 1)).toBe(false);
    expect(take(loot({ item: gun.ammo, quantity: 3 }), 3).ok).toBe(true);
    expect(startReload(ctx, actor, 1000, 2)).toBe(true);
    expect(finishReload(ctx, actor, 999 + gun.reload)).toBe(false);
    expect(reserves(bag(), gun.ammo)).toBe(3);
    expect(finishReload(ctx, actor, 1000 + gun.reload)).toBe(true);
    expect(world.getField(instance, items.Weapon, "loaded")).toBe(3);
    expect(reserves(bag(), gun.ammo)).toBe(0);
    expect(reserves(bag(), unrelated)).toBe(20);
  }
});

test("holstering and choosing a third gun interrupt reload without moving reserves", async () => {
  const { draw, fire, startReload, finishReload, reserves } = await import("./arsenal");
  const { world, actor, ctx, bag, take, loot, execute } = setup();
  const guns = (["carbine", "kite", "flurry"] as const).map((gun, i) => {
    const instance = world.spawn();
    world.add(instance, items.Weapon, { gun, loaded: 10 + i });
    return { instance, source: loot({ instance, item: gun }) };
  });
  const [a, b, c] = [guns[0]!, guns[1]!, guns[2]!];
  expect(take(a.source).ok).toBe(true);
  expect(take(b.source).ok).toBe(true);
  expect(take(c.source).ok).toBe(false);
  expect(take(loot({ item: "light", quantity: 40 }), 40).ok).toBe(true);
  draw(ctx, actor, "primary");
  expect(startReload(ctx, actor, 0, 1)).toBe(true);
  expect(execute({ kind: "drop", from: 0, quantity: 10 }).ok).toBe(false);
  draw(ctx, actor, "holstered");
  expect(fire(ctx, actor, 108, "press")).toBeUndefined();
  expect(finishReload(ctx, actor, 108)).toBe(false);
  expect(take(c.source).ok).toBe(false);
  draw(ctx, actor, "primary");
  expect(startReload(ctx, actor, 109, 2)).toBe(true);
  expect(
    execute({ kind: "exchange", source: c.source, slot: 0, revision: 0, to: "primary" }).ok,
  ).toBe(true);
  expect(finishReload(ctx, actor, 217)).toBe(false);
  expect(bag().guns).toEqual([c.instance, b.instance]);
  expect(world.getField(c.source, items.Pickup, "instance")).toBe(a.instance);
  expect(world.getField(a.instance, items.Weapon, "loaded")).toBe(10);
  expect(reserves(bag(), "light")).toBe(40);
  expect(startReload(ctx, actor, 218, 3)).toBe(true);
  expect(finishReload(ctx, actor, 314)).toBe(true);
  expect(world.getField(c.instance, items.Weapon, "loaded")).toBe(22);
  expect(reserves(bag(), "light")).toBe(30);
});

test("fitted handling composes all sockets, measured zoom endpoints and tier changes", async () => {
  const { weaponStats, fit } = await import("./attachments");
  const { world, tables } = setup();
  const entity = world.spawn();
  world.add(entity, items.Weapon, { gun: "summit-bolt" });
  const gun = world.get(entity, items.Weapon);
  for (const tier of [1, 2, 3] as const) {
    for (const id of ["stock", "sniper-mag", "stabilizer"] as const)
      expect(fit(tables, gun, tables.get(catalog.attachments, `${id}-${tier}`))).toBeDefined();
    const stats = weaponStats(tables, gun);
    expect(stats.magazine).toBe(5 + tier);
    expect(stats.adsSteps).toBe(12 - tier);
    expect(stats.reload).toBe([165, 157, 148][tier - 1]!);
    expect(stats.verticalKick).toBeCloseTo([3.78, 3.36, 2.94][tier - 1]!);
    expect(stats.strafe).toBeCloseTo([0.5775, 0.605, 0.6325][tier - 1]!);
  }
  for (const row of tables.all(catalog.weapons)) {
    world.set(entity, items.Weapon, { gun: row.id });
    for (const part of tables.all(catalog.attachments)) {
      const sample = world.get(entity, items.Weapon);
      const mounted = fit(tables, sample, part);
      expect(mounted !== undefined).toBe(row.sockets.includes(part.socket));
      if (mounted === undefined) continue;
      const stats = weaponStats(tables, sample);
      if (part.socket === "laser")
        expect(stats.hipSpread).toBeCloseTo(row.hipSpread * [0.85, 0.7, 0.55][part.level - 1]!);
      if (part.socket === "bolt")
        expect(stats.interval).toBe(
          (row.id === "rime" ? [22, 19, 17] : [49, 43, 38])[part.level - 1]!,
        );
      if (part.socket.startsWith("optic-")) {
        expect(stats.magnification).toBe(part.minZoom);
        expect(stats.sight.reach).toBeLessThanOrEqual(row.range);
        if (part.maxZoom === 8) {
          expect(stats.sight.height).toBe(9);
          expect(weaponStats(tables, sample, 8)).toMatchObject({
            magnification: 8,
            sight: { height: 5, reach: row.range },
          });
        }
      }
    }
  }
});

test("automatic upgrades prefer active gun, exchange retains incoming ties and all displaced rounds", async () => {
  const { draw } = await import("./arsenal");
  const { world, actor, ctx, bag, take, loot, execute } = setup();
  const primary = world.spawn(),
    secondary = world.spawn(),
    incoming = world.spawn();
  world.add(primary, items.Weapon, { gun: "flurry" });
  world.add(secondary, items.Weapon, {
    gun: "kite",
    magazine: "light-mag-3",
    loaded: 18,
    optic: "optic-4x-8x",
    barrel: "stabilizer-3",
  });
  world.add(incoming, items.Weapon, { gun: "carbine", loaded: 12, optic: "optic-3x" });
  world.set(actor, items.Inventory, { guns: [primary, secondary] });
  draw(ctx, actor, "secondary");
  expect(take(loot({ item: "stock-2" })).ok).toBe(true);
  expect(world.getField(secondary, items.Weapon, "stock")).toBe("stock-2");
  expect(take(loot({ item: "stock-1" })).ok).toBe(true);
  expect(world.getField(primary, items.Weapon, "stock")).toBe("stock-1");
  const source = loot({ item: "carbine", instance: incoming });
  const exchange = { kind: "exchange", source, slot: 0, to: "secondary", revision: 0 } as const;
  const full = bag();
  full.items.fill("frag", 0, 8);
  full.quantities.fill(1, 0, 8);
  world.set(actor, items.Inventory, full);
  const hash = world.stateHash();
  expect(execute(exchange).ok).toBe(false);
  expect(world.stateHash()).toBe(hash);
  expect(execute({ kind: "drop", from: 0, quantity: 1 }).ok).toBe(true);
  expect(execute(exchange).ok).toBe(true);
  expect(world.get(incoming, items.Weapon)).toMatchObject({
    magazine: "light-mag-3",
    stock: "stock-2",
    barrel: "stabilizer-3",
    loaded: 12,
    optic: "optic-3x",
  });
  expect(world.get(secondary, items.Weapon)).toMatchObject({
    magazine: "none",
    loaded: 12,
    optic: "optic-4x-8x",
  });
  expect(bag().items[0]).toBe("light");
  expect(bag().quantities[0]).toBe(6);
  expect(execute({ kind: "remove", gun: 1, mount: "magazine" }).ok).toBe(false);
  const result = execute({ kind: "remove", gun: 1, mount: "magazine", dropOverflow: true });
  if (!result.ok) throw Error(result.reason);
  expect(world.getField(result.dropped[0]!, items.Pickup, "item")).toBe("light-mag-3");
  expect(world.getField(incoming, items.Weapon, "magazine")).toBe("none");
});

test("enemy shield and HP losses advance the physical Evo through exact thresholds without refills", async () => {
  const { damage, hitDamage, spawnProtection } = await import("./evo");
  const { actor, world, ctx, tables, operator, bag, execute } = setup();
  const target = operator(1);
  spawnProtection(ctx, actor);
  spawnProtection(ctx, target);
  const armor = bag().evo;
  expect(world.get(armor, items.Shield)).toMatchObject({ item: "evo-1", charge: 50, progress: 0 });
  const source = {
    actor: 2,
    match: 1,
    generation: 1,
    sequence: 1,
    life: 1,
    squad: world.getField(actor, Member, "squad"),
    owner: actor,
    cause: "carbine" as const,
  };
  for (const [threshold, tier] of [
    [150, "evo-2"],
    [400, "evo-3"],
    [750, "evo-4"],
  ] as const) {
    world.set(armor, items.Shield, { progress: threshold - 2, charge: 17 });
    world.set(target, Life, { health: 100 });
    world.set(world.getField(target, items.Inventory, "evo"), items.Shield, { charge: 1 });
    expect(damage(ctx, target, source, 1).levels).toEqual([]);
    expect(damage(ctx, target, source, 1).levels).toEqual([tier]);
    expect(world.get(armor, items.Shield)).toMatchObject({
      item: tier,
      progress: threshold,
      charge: 17,
    });
  }
  world.set(target, Life, { health: 3 });
  expect(damage(ctx, target, source, 1000).health).toBe(3);
  expect(world.getField(armor, items.Shield, "progress")).toBe(753);
  world.set(target, Life, { phase: "downed", downedHealth: 100 });
  damage(ctx, target, source, 20);
  damage(ctx, actor, { ...source, cause: "frag" }, 10);
  damage(ctx, actor, { ...source, cause: "storm" }, 10);
  expect(world.getField(armor, items.Shield, "progress")).toBe(753);
  const gun = tables.get(catalog.weapons, "sentry");
  for (const [helmet, total] of [
    ["none", 40],
    ["helmet-1", 36],
    ["helmet-2", 32],
    ["helmet-3", 28],
  ] as const) {
    const base = { ...gun, damage: 20 };
    expect(hitDamage(tables, base, "head", helmet)).toBe(total);
    expect(hitDamage(tables, base, "left_arm", helmet)).toBe(16);
    expect(hitDamage(tables, base, "torso", helmet)).toBe(20);
  }
  const box = world.spawn();
  addTransform3D(world, box, world.get(actor, Transform3D));
  const fresh = world.spawn();
  world.add(fresh, items.Shield, { item: "evo-2", charge: 55, progress: 199 });
  world.add(box, items.Inventory, { evo: fresh });
  expect(execute({ kind: "exchange", source: box, slot: "evo", revision: 0, to: "evo" }).ok).toBe(
    true,
  );
  expect(bag().evo).toBe(fresh);
  expect(world.getField(box, items.Inventory, "evo")).toBe(armor);
  expect(world.get(armor, items.Shield)).toMatchObject({ charge: 7, progress: 753 });
});

test("all five timed uses lock one stack and debit only on uninterrupted completion", async () => {
  const { spawnProtection, startHeal, finishHeal } = await import("./evo");
  const { actor, world, ctx, bag, take, loot } = setup();
  spawnProtection(ctx, actor);
  const armor = bag().evo;
  const snapshot = world.snapshot();
  for (const [item, ticks, hp, shield] of [
    ["syringe", 240, 93, 14],
    ["medkit", 420, 100, 14],
    ["cell", 150, 68, 39],
    ["battery", 270, 68, 50],
    ["phoenix", 540, 100, 50],
  ] as const) {
    world.restore(snapshot);
    take(loot({ item }));
    expect(startHeal(ctx, actor, 0, 0, 1)).toBe(false);
    world.set(actor, Life, { health: 68 });
    world.set(armor, items.Shield, { charge: 14 });
    expect(startHeal(ctx, actor, 0, 1, 2)).toBe(true);
    inventory.cancelAction(world, actor);
    expect(finishHeal(ctx, actor, 1 + ticks)).toBe(false);
    expect(startHeal(ctx, actor, 0, 1000, 3)).toBe(true);
    world.set(actor, Life, { phase: "downed" });
    expect(finishHeal(ctx, actor, 1000 + ticks)).toBe(false);
    world.set(actor, Life, { phase: "alive" });
    expect(startHeal(ctx, actor, 0, 2000, 4)).toBe(true);
    expect(finishHeal(ctx, actor, 1999 + ticks)).toBe(false);
    expect(bag().quantities[0]).toBe(1);
    expect(finishHeal(ctx, actor, 2000 + ticks)).toBe(true);
    expect(finishHeal(ctx, actor, 2000 + ticks)).toBe(false);
    expect(bag().quantities[0]).toBe(0);
    expect(world.getField(actor, Life, "health")).toBe(hp);
    expect(world.getField(armor, items.Shield, "charge")).toBe(shield);
  }
});

test("a compatible optic tie keeps the incoming part, while upgrades and manual fits preserve loose parts", async () => {
  const { world, actor, bag, loot, take, execute } = setup();
  const primary = world.spawn();
  const incoming = world.spawn();
  world.add(primary, items.Weapon, { gun: "marksman", optic: "optic-4x-8x", stock: "stock-1" });
  world.add(incoming, items.Weapon, { gun: "summit-bolt", optic: "optic-3x" });
  const kit = bag();
  kit.guns[0] = primary;
  kit.items.fill("frag", 0, 8);
  kit.quantities.fill(1, 0, 8);
  world.set(actor, items.Inventory, kit);
  const loose = loot({ item: "stock-3" });
  expect(take(loose).ok).toBe(true);
  expect(world.get(loose, items.Pickup)).toMatchObject({ item: "stock-1", quantity: 1 });
  const source = loot({ item: "summit-bolt", instance: incoming });
  expect(execute({ kind: "exchange", source, slot: 0, revision: 0, to: "primary" }).ok).toBe(true);
  expect(world.get(incoming, items.Weapon)).toMatchObject({ optic: "optic-3x", stock: "stock-3" });
  expect(world.getField(primary, items.Weapon, "optic")).toBe("optic-4x-8x");
  const optic = loot({ item: "optic-4x-8x" });
  expect(take(optic).ok).toBe(true);
  expect(world.getField(optic, items.Pickup, "item")).toBe("optic-3x");
  expect(execute({ kind: "drop", from: 0, quantity: 1 }).ok).toBe(true);
  expect(take(loot({ item: "optic-1x" })).ok).toBe(true);
  expect(execute({ kind: "fit", gun: 0, from: 0 }).ok).toBe(true);
  expect(bag().items[0]).toBe("optic-4x-8x");
  expect(world.getField(incoming, items.Weapon, "optic")).toBe("optic-1x");
});

test("a shield core preserves its charge and progress on the ground, and a stale life cannot spend a heal", async () => {
  const { spawnProtection, startHeal, finishHeal } = await import("./evo");
  const { ctx, actor, world, bag, take, loot } = setup();
  spawnProtection(ctx, actor);
  const initial = bag().evo;
  const better = world.spawn();
  world.add(better, items.Shield, { item: "evo-3", progress: 702, charge: 87 });
  const source = loot({ item: "evo-3", instance: better });
  expect(take(source).ok).toBe(true);
  expect(world.get(source, items.Pickup)).toMatchObject({
    instance: initial,
    item: "evo-1",
    quantity: 1,
  });
  expect(take(loot({ item: "cell", quantity: 2 }), 2).ok).toBe(true);
  expect(startHeal(ctx, actor, 0, 0, 1)).toBe(true);
  world.set(actor, Life, { life: 2 });
  expect(finishHeal(ctx, actor, 150)).toBe(false);
  expect(world.getField(better, items.Shield, "charge")).toBe(87);
  expect(startHeal(ctx, actor, 0, 151, 2)).toBe(true);
  expect(finishHeal(ctx, actor, 301)).toBe(true);
  expect(world.get(better, items.Shield)).toMatchObject({ charge: 100, progress: 702 });
  expect(bag().quantities[0]).toBe(1);
});

test("an interrupted manual magazine downgrade conserves the old gun, loose mag and reserves", async () => {
  const { actor, world, bag, execute, loot, take } = setup();
  const gun = world.spawn();
  world.add(gun, items.Weapon, { gun: "summit-bolt", magazine: "sniper-mag-3", loaded: 8 });
  const kit = bag();
  kit.guns[0] = gun;
  kit.items.fill("frag", 1, 8);
  kit.quantities.fill(1, 1, 8);
  world.set(actor, items.Inventory, kit);
  expect(take(loot({ item: "sniper-mag-1" })).ok).toBe(true);
  const before = world.stateHash();
  expect(execute({ kind: "fit", gun: 0, from: 0 }).ok).toBe(false);
  expect(world.stateHash()).toBe(before);
  const result = execute({ kind: "fit", gun: 0, from: 0, dropOverflow: true });
  if (!result.ok) throw Error(result.reason);
  expect(world.get(gun, items.Weapon)).toMatchObject({ magazine: "sniper-mag-1", loaded: 6 });
  expect(bag().items[0]).toBe("sniper-mag-3");
  expect(world.get(result.dropped[0]!, items.Pickup)).toMatchObject({
    item: "sniper",
    quantity: 2,
  });
});

test("CSV diagnostics reject inverted zoom and mismatched optic tier", async () => {
  const { parseTableCsvToData } = await import("@takten/tables/schema");
  const { default: db } = await import("../tables");
  const csv = await Bun.file(import.meta.dir + "/../../tables/attachments.csv").text();
  const parse = (text: string) =>
    parseTableCsvToData(db.tables.attachments, text, "attachments.csv");
  expect(() => parse(csv.replace(",4,8,optic-4x-8x.voxel", ",8,4,optic-4x-8x.voxel"))).toThrow(
    /minZoom/,
  );
  expect(() => parse(csv.replace("optic-2x,optic-2x,2", "optic-2x,optic-2x,3"))).toThrow(/level/);
});

test("an eliminated operator moves both guns, shields and all sixteen stacks to one box exactly once", async () => {
  const { actor, world, ctx, bag, operator, request } = setup();
  const { spawnProtection } = await import("./evo");
  spawnProtection(ctx, actor);
  const full = bag();
  full.backpack = "pack-4";
  full.items.fill("sniper");
  full.quantities.fill(24);
  for (let i = 0; i < 2; i++) {
    const gun = world.spawn();
    world.add(gun, items.Weapon, { gun: "traverse", loaded: 3 + i });
    full.guns[i] = gun;
  }
  world.set(actor, items.Inventory, full);
  const box = world.spawn();
  addTransform3D(world, box, world.get(actor, Transform3D));
  expect(inventory.moveToBox(world, actor, box)).toBe(false);
  world.set(actor, Life, { phase: "eliminated" });
  expect(inventory.moveToBox(world, actor, box)).toBe(true);
  expect(inventory.moveToBox(world, actor, box)).toBe(false);
  expect(world.has(actor, items.Inventory)).toBe(false);
  expect(world.get(box, items.Inventory)).toMatchObject({
    guns: full.guns,
    items: full.items,
    quantities: full.quantities,
    evo: full.evo,
    knockdown: full.knockdown,
  });
  const looter = operator(1);
  function claim(slot: "backpack" | number, quantity: number) {
    const revision = world.getField(box, items.Inventory, "revision");
    return inventory.transfer(
      ctx,
      request({ kind: "take", source: box, revision, slot, quantity }, looter),
    );
  }
  expect(claim("backpack", 1).ok).toBe(true);
  expect(world.getField(looter, items.Inventory, "backpack")).toBe("pack-4");
  expect(world.getField(box, items.Inventory, "backpack")).toBe("none");
  expect(claim(15, 24).ok).toBe(true);
  expect(world.get(box, items.Inventory).quantities).toEqual([...Array(15).fill(24), 0]);
  expect(world.get(looter, items.Inventory).quantities[0]).toBe(24);
  expect(claim(16, 1).ok).toBe(false);
});

test("dropping or replacing the secondary gun preserves the primary reload and its deadline", async () => {
  const { startReload, finishReload } = await import("./arsenal");
  const { actor, world, ctx, take, loot, execute } = setup();
  const primary = world.spawn(),
    secondary = world.spawn(),
    replacement = world.spawn();
  world.add(primary, items.Weapon, { gun: "carbine", loaded: 10 });
  world.add(secondary, items.Weapon, { gun: "sentry" });
  world.add(replacement, items.Weapon, { gun: "drift" });
  world.set(actor, items.Inventory, { guns: [primary, secondary], active: "primary" });
  const source = loot({ item: "drift", instance: replacement });
  expect(take(loot({ item: "light", quantity: 14 }), 14).ok).toBe(true);
  expect(startReload(ctx, actor, 100, 1)).toBe(true);
  const saved = world.snapshot();
  for (const operation of [
    { kind: "drop", from: "secondary", quantity: 1 },
    { kind: "exchange", source, slot: 0, revision: 0, to: "secondary" },
  ] as const) {
    world.restore(saved);
    expect(execute(operation).ok).toBe(true);
    expect(world.get(actor, Action)).toMatchObject({
      kind: "reloading",
      target: primary,
      completeAt: 208,
    });
    expect(finishReload(ctx, actor, 208)).toBe(true);
    expect(world.getField(primary, items.Weapon, "loaded")).toBe(24);
  }
  world.restore(saved);
  expect(execute({ kind: "drop", from: "primary", quantity: 1 }).ok).toBe(true);
  expect(world.getField(actor, Action, "kind")).toBe("idle");
  expect(finishReload(ctx, actor, 208)).toBe(false);
  expect(world.getField(primary, items.Weapon, "loaded")).toBe(10);
});

test("a buffered shot stays bound to its own gun until that gun leaves the inventory", () => {
  const { actor, world, execute } = setup();
  const primary = world.spawn(),
    secondary = world.spawn();
  world.add(primary, items.Weapon, { gun: "carbine" });
  world.add(secondary, items.Weapon, { gun: "drift" });
  world.set(actor, items.Inventory, { guns: [primary, secondary], active: "primary" });
  world.set(actor, Action, { bufferedGun: primary, bufferedSequence: 19, weaponReadyAt: 90 });
  expect(execute({ kind: "drop", from: "secondary", quantity: 1 }).ok).toBe(true);
  expect(world.get(actor, Action)).toMatchObject({
    bufferedGun: primary,
    bufferedSequence: 19,
    weaponReadyAt: 90,
  });
  expect(execute({ kind: "drop", from: "primary", quantity: 1 }).ok).toBe(true);
  expect(world.get(actor, Action)).toMatchObject({
    bufferedGun: 0,
    bufferedSequence: 0,
    weaponReadyAt: 90,
  });
});

test("a partial tactical reload spans stacks in order and allows unrelated loot", async () => {
  const { actor, world, ctx, take, loot, bag, execute } = setup();
  const { startReload, finishReload } = await import("./arsenal");
  const gun = world.spawn();
  world.add(gun, items.Weapon, { gun: "flurry", loaded: 12 });
  world.mutate(actor, items.Inventory, (k) => {
    k.guns.set(0, gun);
    k.active = "primary";
  });
  take(loot({ item: "light", quantity: 19 }), 19);
  execute({ kind: "move", from: 0, to: 4, quantity: 14 });
  expect(startReload(ctx, actor, 100, 4)).toBe(true);
  expect(take(loot({ item: "light" })).ok).toBe(false);
  expect(take(loot({ item: "heavy" })).ok).toBe(true);
  expect(finishReload(ctx, actor, 196)).toBe(true);
  expect(bag().quantities.slice(0, 5)).toEqual([0, 1, 0, 0, 9]);
  expect(world.getField(gun, items.Weapon, "loaded")).toBe(22);
});
