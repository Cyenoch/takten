import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { createWorld, defineComponent } from "@takten/ecs";
import { Action, Aim, Intent, Motion, OperatorView, buttons, hitZones } from "./control";
import { Life, Match, Member, RecoveryRight, Ring, Squad, rescue } from "./match";

// createTestGame generates and links the project's typed table contracts on a cold checkout.
test("restore a Royale match across Worlds, rejecting stale revisions before publication", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { royaleLayout, Deployment } = await import("./layout");
    const { Pickup, Inventory, Weapon, Shield, Ordnance } = await import("./items");
    const { Damage, DamageRecap, Outcome, ShotTracer } = await import("./events");
    const world = createWorld(royaleLayout);
    const match = world.spawn();
    const squad = world.spawn();
    const actor = world.spawn();
    const box = world.spawn();
    const gun = world.spawn();
    const armor = world.spawn();
    const guard = world.spawn();
    world.add(match, Match, { id: 12, phase: "active", mode: "duos", seed: 42 });
    world.mutate(match, Match, (state) => state.roster.set(31, actor));
    world.add(match, Deployment, {
      route: "west-east",
      hotZone: "airfield",
      startX: -256,
      endX: 256,
      arrival: 780,
    });
    world.add(match, Ring, {
      phase: "closing",
      round: 4,
      targetX: [9, 14, 20, 25, 27, 28],
      radius: 42.75,
    });
    world.add(squad, Squad, { match, id: 19, jumpmaster: actor });
    world.add(actor, Member, {
      actor: 93,
      slot: 31,
      squad,
      seat: 32,
      controller: "human",
      generation: 4,
      entry: "duos",
      kills: 3,
      damage: 800,
      survivalSteps: 2000,
    });
    world.add(actor, Life, {
      phase: "alive",
      life: 3,
      segment: 8,
    });
    world.add(actor, Motion, {
      phase: "climbing",
      tangentSpeed: 14.25,
      boostReadyAt: 2060,
      flareY: 32.5,
      climbNormalX: 0,
      climbNormalZ: 1,
      climbTopY: 6.4,
      climbTicks: 14,
      climbStamina: 46,
      climbHasTop: true,
    });
    world.add(actor, OperatorView, {
      heading: 0.4,
      pitch: 0.25,
      recoilPitch: 0.04,
      recoilYaw: -0.02,
    });
    world.add(actor, Intent, {
      levels: buttons.ads | buttons.jump,
      lurch: 3,
      aim: "ray",
      originY: 125.25,
      dirY: -0.5,
      sourceRevision: 41,
    });
    world.add(actor, Action, { weaponReadyAt: 2010, bufferedGun: gun, bufferedSequence: 48 });
    world.add(actor, Aim, {
      ads: true,
      pointerX: 320,
      endX: 18.25,
      zone: "left_leg",
      target: 15,
      life: 8,
      segment: 2,
      offsetZ: -0.125,
      contactStep: 1988,
    });
    world.add(box, RecoveryRight, { match, squad, victim: 15, life: 7, floor: 2 });
    const pickup = world.spawn();
    world.add(pickup, Pickup, { item: "cell", quantity: 3, floor: 2, revision: 4 });
    world.add(box, Inventory, {
      backpack: "pack-4",
      helmet: "helmet-2",
      evo: armor,
      knockdown: guard,
      lastHeal: "phoenix",
      lastThrow: "cryo-arc",
    });
    world.mutate(box, Inventory, (kit) => {
      kit.guns.set(1, gun);
      kit.items.set(15, "sniper");
      kit.quantities.set(15, 24);
    });
    world.add(gun, Weapon, {
      gun: "summit-bolt",
      loaded: 7,
      magazine: "sniper-mag-2",
      optic: "optic-4x-8x",
    });
    world.add(armor, Shield, { item: "evo-2", charge: 51, progress: 350 });
    world.add(guard, Shield, { item: "knockdown-3", charge: 273 });
    const grenade = world.spawn();
    world.add(grenade, Ordnance, {
      item: "cryo-arc",
      phase: "stuck",
      host: actor,
      hostLife: 3,
      offsetY: 0.25,
      expiresAt: 2090,
    });
    const recap = world.spawn();
    world.add(recap, DamageRecap, {
      actor: 93,
      life: 3,
      other: 15,
      direction: "outgoing",
      zone: "head",
      cause: "summit-bolt",
      damage: 112,
      hits: 1,
    });
    const restored = createWorld(royaleLayout);
    restored.restore(world.snapshot());
    expect(restored.stateHash()).toBe(world.stateHash());
    for (const entity of [match, squad, actor, box, gun, armor, guard, grenade, recap, pickup]) {
      expect(restored.inspect(entity)).toEqual(world.inspect(entity));
    }
    expect(restored.get(match, Match).roster[31]).toBe(actor);
    expect(restored.get(box, Inventory).items[15]).toBe("sniper");
    expect(restored.get(actor, Aim)).toMatchObject({ zone: "left_leg", offsetZ: -0.125 });
    expect(hitZones).toHaveLength(6);
    world.mutate(actor, Action, (action) => {
      action.kind = "recovering";
      action.target = box;
      action.targetLife = 7;
      action.start = 2010;
      action.completeAt = action.start + rescue.recover;
    });
    restored.restore(world.snapshot());
    expect(restored.get(actor, Action)).toMatchObject({
      kind: "recovering",
      target: box,
      completeAt: 2370,
    });
    world.mutate(actor, Life, (life) => {
      life.phase = "downed";
      life.downedHealth = 50;
      life.shieldRaised = "raised";
      life.bleedOutAt = 2400 + rescue.bleedOut;
    });
    restored.restore(world.snapshot());
    expect(restored.get(actor, Life)).toMatchObject({
      phase: "downed",
      bleedOutAt: 3600,
      shieldRaised: "raised",
    });
    for (const phase of ["eliminated", "respawning", "alive"] as const) {
      world.setField(actor, Life, "phase", phase);
      restored.restore(world.snapshot());
      expect(restored.getField(actor, Life, "phase")).toBe(phase);
    }
    const legacyMatch = defineComponent(Match.name, Match.schema, {
      storage: "sparse",
      capacity: 1,
      compatibility: "suncrest/royale/0",
    });
    const stale = createWorld({
      components: royaleLayout.components.map((def) => (def === Match ? legacyMatch : def)),
      events: royaleLayout.events,
    });
    const before = restored.stateHash();
    const publications = restored.restoreCount;
    expect(() => restored.restore(stale.snapshot())).toThrow(/different layout/);
    expect(restored.stateHash()).toBe(before);
    expect(restored.restoreCount).toBe(publications);
    const occurrence = { match: 12, actor: 93, life: 3, generation: 4, sequence: 48, step: 2010 };
    restored.events.emit(Outcome, (event) => Object.assign(event, occurrence, { kind: "shot" }));
    restored.events.emit(Damage, (event) =>
      Object.assign(event, occurrence, {
        cause: "summit-bolt",
        zone: "head",
        victim: 15,
        health: 28,
      }),
    );
    expect(
      restored.events.drain(Outcome, (event) =>
        expect(event).toMatchObject({ ...occurrence, kind: "shot" }),
      ),
    ).toBe(1);
    expect(
      restored.events.drain(Damage, (event) =>
        expect(event).toMatchObject({ ...occurrence, zone: "head", health: 28 }),
      ),
    ).toBe(1);
    restored.events.emit(ShotTracer, (event) =>
      Object.assign(event, {
        match: 12,
        shooter: 93,
        gun: "summit-bolt",
        ex: 18.25,
        surface: "shield",
        hit: true,
        shieldBroken: true,
        zone: "head",
      }),
    );
    expect(
      restored.events.drain(ShotTracer, (event) =>
        expect(event).toMatchObject({
          shooter: 93,
          surface: "shield",
          shieldBroken: true,
          zone: "head",
        }),
      ),
    ).toBe(1);
  } finally {
    await game.close();
  }
}, 30_000);

test("browser entry and shared layouts have no server or host imports", async () => {
  const build = await Bun.build({
    entrypoints: [
      import.meta.dir + "/../main.ts",
      import.meta.dir + "/layout.ts",
      import.meta.dir + "/handling.ts",
    ],
    target: "browser",
    packages: "external",
    metafile: true,
  });
  const inputs = Object.entries(build.metafile!.inputs);
  expect(inputs.some(([file]) => file.endsWith("items.ts"))).toBe(true);
  expect(inputs.some(([file]) => file.endsWith("simulation.ts"))).toBe(true);
  const paths = inputs.flatMap(([file, input]) => [
    file,
    ...input.imports.map((edge) => edge.path),
  ]);
  expect(
    paths.filter((path) => /(^|\/)server(\/|$)|\.server\.|^(node:|bun:|bun$)/.test(path)),
  ).toEqual([]);
});
