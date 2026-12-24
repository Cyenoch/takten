import { configureField } from "../main";
import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Tables } from "@takten/tables";
import { Transform3D, addTransform3D } from "@takten/transform";
import { Read, type EntityId } from "@takten/ecs";
import { Life, Member, Match, Ring } from "./match";
import { Action, Motion } from "./control";

async function field(seed: number) {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene: "scenes/valley.scene",
    seed,
    record: false,
  });
  game.step(2);
  const { app } = game,
    { world } = app;
  const { Inventory, Pickup } = await import("./items");
  const { lootContext, openBin } = await import("./loot");
  const { Deployment, Source } = await import("./layout");
  const tables = app.get(Tables),
    refs = await import("@project/tables");
  const ctx = lootContext(app);
  const match = world.query(Read(Match)).first();
  const sources = world.query(Read(Source));
  const bins: EntityId[] = [];
  sources.each((id, source) => {
    if (source.kind === "bin") bins.push(id);
  });
  function operator(n: number) {
    const actor = world.spawn();
    addTransform3D(world, actor, { x: 0, y: 0, z: 0 });
    world.add(actor, Member, { actor: n, controller: "human" });
    world.add(actor, Motion, { phase: "walking" });
    world.add(actor, Life);
    world.add(actor, Action);
    world.add(actor, Inventory);
    return actor;
  }
  const actor = operator(2);
  const pickups = world.query(Read(Pickup));
  function contents(source: EntityId) {
    const rows: EntityId[] = [];
    pickups.each((id, row) => {
      if (row.source === source) rows.push(id);
    });
    return rows.map((id) => ({ id, ...world.get(id, Pickup) }));
  }
  return {
    game,
    world,
    tables,
    refs,
    ctx,
    match,
    actor,
    operator,
    bins,
    contents,
    sources,
    Source,
    openBin,
    hot: world.getField(match, Deployment, "hotZone"),
  };
}

test("opening order and bot entropy cannot reroll district bundles or bins", async () => {
  const f = await field(42);
  try {
    const { world, bins, actor, tables, refs } = f;
    expect(bins).toHaveLength(10);
    const { Navigation3D } = await import("@takten/navigation/spatial");
    const nav = f.game.app.get(Navigation3D);
    const { physics } = f.ctx;
    const map = (await import("./valley")).valleyMap(tables);
    const approaches = new Map<EntityId, { x: number; y: number; z: number }>();
    f.sources.each((id, s) => {
      if (s.kind === "package") return;
      const p = world.get(id, Transform3D);
      const approach = p.z + (s.kind === "bin" ? 1.5 : 0);
      const target = nav.locate({
        point: [p.x, s.kind === "bin" ? map.elevation(approach) : p.y, approach],
        horizontal: 2,
        vertical: 0.65,
      });
      if (target.status !== "located") throw Error(s.key + ": " + target.status);
      const [x, ground, z] = target.point;
      const y = s.kind === "bin" ? map.elevation(z) : p.y;
      const center = { x, y: y + 0.836, z };
      if (s.kind === "bin") {
        expect(
          (x - p.x) ** 2 + (ground + 0.836 - p.y) ** 2 + (z - p.z) ** 2,
          s.key,
        ).toBeLessThanOrEqual(3.6);
        approaches.set(id, center);
      }
      expect(
        physics.overlap({ shape: "capsule", radius: 0.44, halfHeight: 0.38 }, center, {
          layers: 1,
        }),
        s.key,
      ).toHaveLength(0);
      expect(
        physics.ray(center, { x: 0, y: -1, z: 0 }, 2, { layers: 1 })[0]?.distance ?? -1,
        s.key,
      ).toBeCloseTo(0.836, 2);
    });
    for (const row of tables.all(refs.loot))
      for (const tier of ["common", "white", "blue", "purple", "gold"] as const) {
        const rarity = tables.get(refs.pool, tier);
        if (row[tier])
          expect(
            Object.values(rarity).some((entries) => Array.isArray(entries) && entries.length),
          ).toBe(true);
      }
    const saved = world.snapshot();
    function open(order: EntityId[]) {
      for (const bin of order) {
        world.set(actor, Transform3D, approaches.get(bin)!);
        expect(f.openBin(f.ctx, actor, bin)).toBe(true);
        expect(f.openBin(f.ctx, actor, bin)).toBe(false);
      }
      return bins.map((bin) => f.contents(bin));
    }
    const { transfer } = await import("./inventory");
    const bin = bins[0]!;
    world.set(actor, Transform3D, approaches.get(bin)!);
    const item = f.contents(bin)[0]!;
    const take = () =>
      transfer(f.ctx, {
        actor,
        life: 1,
        generation: 0,
        sequence: 1,
        revision: 0,
        operation: {
          kind: "take",
          source: item.id,
          slot: item.slot,
          quantity: item.quantity,
          revision: 0,
        },
      });
    expect(take().ok).toBe(false);
    expect(f.openBin(f.ctx, actor, bin)).toBe(true);
    expect(take().ok).toBe(true);
    expect(f.openBin(f.ctx, actor, bin)).toBe(false);
    expect(f.contents(bin)[0]!.quantity).toBe(0);
    world.restore(saved);
    const first = open(bins);
    world.restore(saved);
    for (let i = 0; i < 193; i++) world.rng.nextFloat();
    expect(open([...bins].reverse())).toEqual(first);
    f.sources.each((id, row) => {
      const items = f.contents(id);
      if (row.kind === "bin")
        expect(
          items.filter((_, i) => !i || !tables.has(refs.weapons, items[i - 1]!.item)),
        ).toHaveLength(3);
      if (row.kind === "weapon") expect(tables.has(refs.weapons, items[0]!.item)).toBe(true);
      if (row.kind === "medicine") expect(tables.has(refs.healing, items[0]!.item)).toBe(true);
      for (const [i, entry] of items.entries()) {
        const gun = tables.tryGet(refs.weapons, entry.item);
        if (gun) expect(items[i + 1]?.item).toBe(gun.ammo);
      }
    });
    const other = await field(93);
    try {
      expect(other.hot).not.toBe(f.hot);
      expect(other.bins.map(other.contents)).not.toEqual(first);
    } finally {
      await other.game.close();
    }
  } finally {
    await f.game.close();
  }
}, 30000);
test("waits two and four announce a safe drop, lock for 300 steps and retain one winner after restore", async () => {
  const f = await field(42);
  try {
    const { world, match, ctx, refs, tables, Source } = f;
    const { resolveTransfers } = await import("./inventory");
    const { announcedDrops } = await import("./carePackage");
    const { Inventory } = await import("./items");
    const rival = f.operator(1);
    for (const round of [1, 2, 3, 4, 5, 6] as const) {
      const { wait, radius } = tables.get(refs.rings, round);
      const step = world.tick + 1;
      world.set(match, Ring, {
        phase: "waiting",
        round,
        until: step + wait,
        centerX: 0,
        centerZ: -32,
        radius: radius + 60,
      });
      world.mutate(match, Ring, (r) => r.targetZ.set(round - 1, -32));
      f.game.step(1);
      const drops = announcedDrops(world);
      expect(drops).toHaveLength(round < 2 ? 0 : round < 4 ? 1 : 2);
      if (round !== 2 && round !== 4) continue;
      const { id, x, y, z } = drops.find((row) => row.round === round)!;
      expect(x * x + (z + 32) ** 2).toBeLessThan(radius ** 2);
      expect(world.getField(id, Source, "landing")).toBe(step + 300);
      const rows = f.contents(id);
      const { valleyMap } = await import("./valley");
      for (const span of [64, 512] as const) {
        const chart = valleyMap(tables).chart({ x, z }, span, f.hot, drops);
        const pin = chart.packages.find((p) => p.round === round)!;
        expect(chart.left + pin.u * span).toBe(x);
        expect(chart.top + pin.v * span).toBe(z);
      }
      const premium = ["purple", "gold"] as const;
      expect(
        premium.some((tier) =>
          Object.values(tables.get(refs.pool, tier)).some(
            (list) => Array.isArray(list) && list.includes(rows[0]!.item),
          ),
        ),
      ).toBe(true);
      expect(
        rows.filter((_, i) => !i || !tables.has(refs.weapons, rows[i - 1]!.item)),
      ).toHaveLength(4);
      const item = rows[0]!;
      const claims = [f.actor, rival].map((actor) => {
        world.set(actor, Transform3D, { x, y: y + 0.836, z: z + 1 });
        return {
          actor,
          generation: 0,
          life: 1,
          sequence: 1,
          revision: world.getField(actor, Inventory, "revision"),
          operation: {
            kind: "take" as const,
            slot: item.slot,
            source: item.id,
            revision: 0,
            quantity: 1,
          },
        };
      });
      f.game.step(299);
      expect(resolveTransfers(ctx, claims).map((r) => r.ok)).toEqual([false, false]);
      const snapshot = world.snapshot();
      function land() {
        f.game.step(1);
        expect(resolveTransfers(ctx, claims).map((r) => r.ok)).toEqual([true, false]);
        expect(f.contents(id)[0]!.quantity).toBe(0);
        f.game.step(2);
        expect(resolveTransfers(ctx, claims).every((r) => !r.ok)).toBe(true);
        return world.stateHash();
      }
      const expected = land();
      world.restore(snapshot);
      expect(land()).toBe(expected);
    }
  } finally {
    await f.game.close();
  }
}, 30000);
