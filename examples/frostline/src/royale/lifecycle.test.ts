import { afterAll, expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { createWorld, NULL_ENTITY, type EntityId } from "@takten/ecs";
import { detHypot } from "@takten/math";
import {
  addTransform3D,
  ChildOf,
  GlobalTransform3D,
  PrevTransform3D,
  Transform3D,
} from "@takten/transform";
import { Action, Aim, buttons, Intent, Motion } from "./control";
import type { Impact } from "./lifecycle";
import { Life, Match, Member, RecoveryRight, Ring, Squad } from "./match";

const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
afterAll(() => game.close());
const { royaleLayout } = await import("./layout");
const { createStorm, exposed } = await import("./storm");
const { Shield, Weapon, Inventory } = await import("./items");
const { Damage, Outcome } = await import("./events");
const { createLifecycle } = await import("./lifecycle");

function arena(seed = 42) {
  const world = createWorld({
    ...royaleLayout,
    components: [...royaleLayout.components, Transform3D, GlobalTransform3D, PrevTransform3D],
    relations: [ChildOf],
  });
  const match = world.spawn();
  world.add(match, Match, { seed, mode: "duos", phase: "active", id: 71 });
  world.add(match, Ring);
  return { world, match };
}

test("seeded forecasts nest, interpolate and pulse at each table boundary including the centre", () => {
  const { world, match } = arena();
  const storm = createStorm(game.app, world, match, () => true);
  const initial = world.get(match, Ring);
  expect(exposed(initial, { x: 256, z: -256 })).toBe(false);
  const other = arena(123);
  createStorm(game.app, other.world, other.match, () => true);
  expect(other.world.get(other.match, Ring).targetX).not.toEqual(initial.targetX);
  const phases = [
    [960, 1740, 205, 1],
    [780, 1440, 132, 3],
    [600, 1080, 78, 5],
    [480, 900, 40, 10],
    [360, 660, 16, 16],
    [300, 540, 0, 25],
  ] as const;
  let start = 0;
  for (const [i, [wait, close, radius, damage]] of phases.entries()) {
    const prior = world.get(match, Ring);
    const x = prior.targetX[i]!;
    const z = prior.targetZ[i]!;
    expect(storm.preview()).toEqual({ centerX: x, centerZ: z, radius });
    expect(detHypot(x - prior.centerX, z - prior.centerZ) + radius).toBeLessThanOrEqual(
      prior.radius,
    );
    expect(prior).toMatchObject({ phase: "waiting", round: i + 1, until: start + wait });
    expect(exposed(prior, { x: prior.centerX + prior.radius, z: prior.centerZ })).toBe(false);
    expect(exposed(prior, { x: prior.centerX + prior.radius + 0.001, z: prior.centerZ })).toBe(
      true,
    );
    const end = start + wait + close;
    for (let tick = start + 1; tick <= end; tick++) {
      const pulse = storm.advance(tick);
      if (tick === end) expect(pulse).toBe(phases[i + 1]?.[3] ?? damage);
      else if (tick % 30 === 0 || pulse !== 0) expect(pulse).toBe(tick % 30 === 0 ? damage : 0);
      if (tick === start + wait - 1)
        expect(world.get(match, Ring)).toEqual({ ...prior, nextPulse: tick + 1 });
      if (tick === start + wait)
        expect(world.get(match, Ring)).toMatchObject({
          phase: "closing",
          until: end,
          radius: prior.radius,
        });
      if (tick === end - close / 2) {
        const mid = world.get(match, Ring);
        expect(mid.radius).toBeCloseTo((prior.radius + radius) / 2, 10);
        expect(mid.centerX).toBe((prior.centerX + x) / 2);
        expect(mid.centerZ).toBe((prior.centerZ + z) / 2);
      }
    }
    expect(world.get(match, Ring)).toMatchObject({ centerX: x, centerZ: z, radius });
    start = end;
  }
  const final = world.get(match, Ring);
  expect(final.phase).toBe("final");
  expect(exposed(final, { x: final.centerX, z: final.centerZ })).toBe(true);
  expect(storm.advance(start + 30)).toBe(25);
});

function battle(sizes = [2, 2, 1], phase: "active" | "carrier" = "active") {
  const { world, match } = arena();
  world.setField(match, Match, "phase", phase);
  const actors: EntityId[] = [];
  const squads: EntityId[] = [];
  for (const size of sizes) {
    const squad = world.spawn();
    world.add(squad, Squad, { match, id: squads.length + 1 });
    squads.push(squad);
    for (let i = 0; i < size; i++) {
      const slot = actors.length;
      const entity = world.spawn();
      actors.push(entity);
      world.mutate(match, Match, (state) => state.roster.set(slot, entity));
      world.add(entity, Member, {
        actor: 100 + slot,
        squad,
        slot,
        seat: slot + 1,
        generation: 1,
        entry: size === 2 ? "duos" : "solo",
        controller: "human",
      });
      world.add(entity, Life);
      world.add(entity, Motion, { phase: "walking" });
      world.add(entity, Action);
      world.add(entity, Intent);
      world.add(entity, Aim);
      addTransform3D(world, entity, { x: i, y: 4 });
      const evo = world.spawn();
      const knockdown = world.spawn();
      world.add(evo, Shield, { item: "evo-1", charge: 50 });
      world.add(knockdown, Shield, { item: "knockdown-1", charge: 100 });
      world.add(entity, Inventory, { evo, knockdown });
    }
  }
  const terrain = {
    floor: (_entity: EntityId) => 1,
    boxPosition: (entity: EntityId, _floor: number) => {
      const { x, y, z } = world.get(entity, Transform3D);
      return { x, y, z };
    },
    sight: () => true,
    reachable: () => true,
    anchors: () => [] as { x: number; y: number; z: number }[],
    clear: (_point: { x: number; y: number; z: number }, _floor: number) => true,
  };
  const sim = createLifecycle(game.app, world, match, terrain);
  const outcomes: ReturnType<typeof Outcome.factory>[] = [];
  const damage: ReturnType<typeof Damage.factory>[] = [];
  function step(hits: Impact[] = []) {
    sim.step(hits);
    world.events.drain(Outcome, (event) => outcomes.push({ ...event }));
    world.events.drain(Damage, (event) => damage.push({ ...event }));
    world.advanceTick();
  }
  function run(count: number) {
    for (let i = 0; i < count; i++) step();
  }
  function hit(from: number, to: number, amount = 150, extra: Partial<Impact> = {}): Impact {
    return {
      actor: 100 + from,
      life: world.getField(actors[from]!, Life, "life"),
      generation: world.getField(actors[from]!, Member, "generation"),
      victim: 100 + to,
      victimLife: world.getField(actors[to]!, Life, "life"),
      victimSegment: world.getField(actors[to]!, Life, "segment"),
      sequence: world.tick + 1,
      pellet: 0,
      cause: "carbine",
      zone: "torso",
      amount,
      dirX: 0,
      dirZ: 1,
      ...extra,
    };
  }
  function boxes() {
    const ids: EntityId[] = [];
    world.query(RecoveryRight).each((id) => ids.push(id));
    return ids;
  }
  return { world, match, actors, squads, sim, terrain, outcomes, damage, step, run, hit, boxes };
}

test("a carrier forecast starts its clocks at active play after the 780-step flight", () => {
  const { world, match, actors, sim, run, step, damage } = battle([1, 1], "carrier");
  world.setField(actors[0]!, Transform3D, "x", 400);
  const preview = sim.preview();
  expect(preview.radius).toBe(205);
  run(780);
  expect(damage).toHaveLength(0);
  const aboard = world.get(match, Ring);
  world.set(match, Match, { phase: "active", phaseStart: 780 });
  run(30);
  expect(damage).toHaveLength(0);
  step();
  expect(damage.map((hit) => hit.step)).toEqual([810]);
  expect(aboard).toMatchObject({ phase: "pending", round: 1, nextPulse: 0, until: 0 });
  expect(sim.preview()).toEqual(preview);
  run(929);
  expect(world.get(match, Ring)).toMatchObject({ phase: "waiting", until: 1740 });
  step();
  expect(world.get(match, Ring)).toMatchObject({ phase: "closing", until: 3480 });
  expect(world.get(actors[0]!, Life).health).toBe(68);
});

test("restoring before forecast generation reproduces the preview and first active pulse", () => {
  const { world, match } = arena();
  const pending = world.snapshot();
  const storm = createStorm(game.app, world, match, () => true);
  const preview = storm.preview();
  expect(storm.advance(30)).toBe(1);
  const hash = world.stateHash();
  world.restore(pending);
  expect(storm.preview()).toEqual(preview);
  expect(world.snapshot()).toEqual(pending);
  expect(storm.advance(30)).toBe(1);
  expect(world.stateHash()).toBe(hash);
});

test("a Breacher volley stops at the knockdown segment and a fresh shot can finish", () => {
  const { world, actors, hit, step, damage, boxes } = battle([2, 1]);
  const victim = actors[0]!;
  world.setField(victim, Life, "health", 20);
  world.setField(world.getField(victim, Inventory, "evo"), Shield, "charge", 0);
  const pellets = Array.from({ length: 9 }, (_, pellet) =>
    hit(2, 0, 22, { cause: "breacher", zone: "head", pellet }),
  );
  step(pellets);
  expect(world.get(victim, Life)).toMatchObject({ phase: "downed", segment: 1, downedHealth: 100 });
  expect(damage.map((loss) => loss.health)).toEqual([20]);
  expect(world.get(actors[2]!, Member)).toMatchObject({ damage: 20, knocks: 1, kills: 0 });
  expect(boxes()).toHaveLength(0);
  step([hit(2, 0, 100)]);
  expect(world.get(victim, Life).phase).toBe("eliminated");
  expect(boxes()).toHaveLength(1);
});

test("current-time blasts still damage the new downed pose after a gun hit", () => {
  const { world, actors, hit, step } = battle([2, 1]);
  step([hit(2, 0, 45, { cause: "frag", zone: "none" }), hit(2, 0)]);
  expect(world.get(actors[0]!, Life)).toMatchObject({ phase: "downed", downedHealth: 55 });
});

test("both duos can trade accepted lethal hits before last-standing resolution, dropping full kits once", () => {
  const { world, actors, match, squads, hit, step, boxes, outcomes } = battle([2, 2]);
  const player = actors[0]!;
  const gun = world.spawn();
  world.add(gun, Weapon, { gun: "carbine", loaded: 7, optic: "optic-2x" });
  world.mutate(player, Inventory, (kit) => {
    kit.guns.set(1, gun);
    kit.backpack = "pack-4";
    for (let i = 0; i < 16; i++) {
      kit.items.set(i, "light");
      kit.quantities.set(i, 60);
    }
  });
  const kit = world.get(player, Inventory);
  step([hit(2, 0), hit(3, 1), hit(0, 2), hit(1, 3)]);
  expect(world.get(match, Match)).toMatchObject({
    phase: "results",
    result: "draw",
    winner: NULL_ENTITY,
  });
  for (const squad of squads)
    expect(world.get(squad, Squad)).toMatchObject({ placement: 1, status: "draw" });
  for (const actor of actors) {
    expect(world.get(actor, Member)).toMatchObject({ kills: 1, knocks: 1, survivalSteps: 1 });
    expect(world.has(actor, Inventory)).toBe(false);
  }
  expect(boxes()).toHaveLength(4);
  expect(world.get(boxes()[0]!, Inventory)).toEqual(kit);
  expect(world.get(gun, Weapon)).toMatchObject({ loaded: 7, optic: "optic-2x" });
  step([hit(2, 0)]);
  expect(boxes()).toHaveLength(4);
  expect(outcomes.filter((e) => e.kind === "elimination")).toHaveLength(4);
});

const owner = { match: 71, actor: 100, seat: 1 };
const first = { match: 71, actor: 100, life: 1, generation: 1 };

test("a crawling partner can only guard frontal fire with the remaining Lv1–3 charge", async () => {
  const { knockdown } = await import("@project/tables");
  const { Tables } = await import("@takten/tables");
  const profiles = game.app.get(Tables).all(knockdown);
  expect(profiles.map(({ hp }) => hp)).toEqual([100, 200, 300]);
  for (const { id, hp } of profiles) {
    const { world, actors, sim, hit, step, damage } = battle();
    const player = actors[0]!;
    const guard = world.getField(player, Inventory, "knockdown");
    world.set(guard, Shield, { item: id, charge: hp });
    step([hit(2, 0)]);
    expect(world.get(player, Motion).phase).toBe("crawling");
    const intent = world.get(player, Intent);
    sim.input(first, {
      ...intent,
      levels: buttons.fire | buttons.heal | buttons.interact,
      request: "pickup",
    });
    expect(world.get(player, Intent)).toMatchObject({ levels: buttons.fire, request: "none" });
    step([hit(2, 0, 12, { dirZ: -1 }), hit(0, 2)]);
    expect(world.get(player, Life)).toMatchObject({ downedHealth: 88, shieldRaised: "raised" });
    expect(world.get(guard, Shield).charge).toBe(hp);
    expect(world.get(actors[2]!, Life).health).toBe(100);
    step([hit(2, 0, hp + 8)]);
    expect(damage.at(-1)).toMatchObject({ health: 8, knockdown: hp });
    expect(world.get(player, Life)).toMatchObject({
      downedHealth: 80,
      bleedOutAt: 1200,
      shieldRaised: "lowered",
    });
  }
});

test("release, distance, sight, floor and damage interrupt the revive before a fresh 300-step hold", () => {
  const { world, actors, terrain, step, run, hit, outcomes } = battle();
  const player = actors[0]!;
  const rescuer = actors[1]!;
  const kit = world.get(player, Inventory);
  step([hit(2, 0)]);
  world.setField(rescuer, Intent, "levels", buttons.interact);
  for (const interrupt of [
    () => world.setField(rescuer, Intent, "levels", 0),
    () => world.setField(rescuer, Transform3D, "x", 2.01),
    () => (terrain.sight = () => false),
    () => (terrain.floor = (entity) => (entity === player ? 2 : 1)),
  ]) {
    run(3);
    expect(world.get(rescuer, Action).kind).toBe("reviving");
    interrupt();
    step();
    expect(world.get(rescuer, Action).kind).toBe("idle");
    world.setField(rescuer, Intent, "levels", buttons.interact);
    world.setField(rescuer, Transform3D, "x", 2);
    terrain.sight = () => true;
    terrain.floor = () => 1;
  }
  run(299);
  step([hit(2, 1, 1)]);
  expect(world.get(player, Life)).toMatchObject({ phase: "downed", bleedOutAt: 1200 });
  run(299);
  expect(world.get(player, Life).phase).toBe("downed");
  step();
  expect(world.get(player, Life)).toMatchObject({
    phase: "alive",
    health: 30,
    segment: 2,
    bleedOutAt: 0,
  });
  expect(world.get(player, Inventory)).toEqual(kit);
  expect(world.get(kit.evo, Shield).charge).toBe(0);
  expect(outcomes.filter((e) => e.kind === "revive")).toHaveLength(1);
});

test("bleed-out beats a last-tick revive and a simultaneous wipe cannot duplicate attribution", () => {
  const { world, actors, hit, step, run, boxes, outcomes, sim } = battle();
  step([hit(2, 0)]);
  run(900);
  world.setField(actors[1]!, Intent, "levels", buttons.interact);
  run(299);
  const before = world.snapshot();
  step();
  expect(outcomes.some((e) => e.kind === "revive")).toBe(false);
  expect(boxes()).toHaveLength(1);
  expect(sim.recap(owner, 1, () => true)?.entries.at(-1)).toMatchObject({
    cause: "bleed_out",
    other: 0,
    damage: 100,
    head: 0,
    body: 0,
  });
  expect(world.get(actors[2]!, Member)).toMatchObject({ kills: 1, knocks: 1 });
  world.restore(before);
  step([hit(3, 1)]);
  expect(boxes()).toHaveLength(2);
  expect(world.get(actors[2]!, Member)).toMatchObject({ kills: 1, knocks: 1 });
  expect(world.get(actors[3]!, Member)).toMatchObject({ kills: 1, knocks: 0 });
});

function waiting() {
  const state = battle();
  const { actors, world, boxes, hit, step } = state;
  const player = actors[0]!;
  const partner = actors[1]!;
  step([hit(2, 0)]);
  step([hit(3, 0, 100)]);
  const box = boxes()[0]!;
  world.setField(partner, Intent, "levels", buttons.interact);
  return { ...state, player, partner, box };
}

test("the right survives looting, failed placement and restore; the next life starts with only fresh gear", () => {
  const { world, sim, player, partner, box, terrain, step, run, hit, boxes, outcomes } = waiting();
  const kit = world.get(box, Inventory);
  const looter = world.spawn();
  world.add(looter, Inventory, kit);
  world.remove(box, Inventory);
  world.add(box, Inventory);
  const intent = world.get(partner, Intent);
  expect(sim.input(first, intent)).toBe(false);
  terrain.clear = () => false;
  run(360);
  expect(world.get(box, RecoveryRight).state).toBe("available");
  expect(world.get(player, Life).phase).toBe("eliminated");
  terrain.anchors = () => [
    { x: 4, y: 4, z: 0 },
    { x: 1, y: 4, z: 0 },
  ];
  terrain.clear = (point, floor) => floor === 1 && (point.x === 4 || point.z === 1);
  world.set(player, Aim, { target: 102, ads: true });
  world.set(player, Action, { bufferedGun: kit.evo });
  world.set(player, Intent, { levels: buttons.fire, request: "use" });
  run(359);
  expect(world.get(player, Life).life).toBe(1);
  const snapshot = world.snapshot();
  step();
  const hash = world.stateHash();
  expect(outcomes.filter((e) => e.kind === "respawn")).toHaveLength(1);
  world.restore(snapshot);
  step();
  expect(world.stateHash()).toBe(hash);
  expect(world.get(box, RecoveryRight).state).toBe("spent");
  expect(world.get(looter, Inventory)).toEqual(kit);
  expect(world.get(player, Life)).toMatchObject({
    phase: "alive",
    health: 50,
    life: 2,
    segment: 3,
    protectedUntil: world.tick + 120,
  });
  expect(world.get(player, Member)).toMatchObject({
    generation: 2,
    controller: "human",
    survivalSteps: 2,
  });
  expect(world.get(player, Transform3D)).toMatchObject({ x: 0, y: 4, z: 1 });
  expect(world.get(player, Aim)).toMatchObject({ target: 0, ads: false });
  expect(world.get(player, Action)).toMatchObject({ kind: "idle", bufferedGun: NULL_ENTITY });
  expect(world.get(player, Intent)).toMatchObject({ levels: 0, request: "none" });
  const fresh = world.get(player, Inventory);
  expect(fresh.guns).toEqual([NULL_ENTITY, NULL_ENTITY]);
  expect(fresh.items).toEqual(Array(16).fill("none"));
  expect(fresh.evo).not.toBe(kit.evo);
  expect(fresh.knockdown).not.toBe(kit.knockdown);
  expect(world.get(fresh.evo, Shield)).toEqual({ item: "evo-1", charge: 25, progress: 0 });
  expect(world.get(fresh.knockdown, Shield)).toEqual({
    item: "knockdown-1",
    charge: 100,
    progress: 0,
  });
  const next = { ...first, generation: 2, life: 2 };
  expect(sim.input({ ...next, generation: 1 }, intent)).toBe(false);
  expect(sim.input({ ...next, life: 1 }, intent)).toBe(false);
  expect(sim.input(next, intent)).toBe(true);
  step([hit(2, 0)]);
  expect(world.get(fresh.evo, Shield).charge).toBe(25);
  expect(sim.hostile(first)).toBe(false);
  expect(sim.hostile(next)).toBe(true);
  step([hit(2, 0, 150, { victimLife: 1 }), hit(0, 2, 25, { life: 1 })]);
  expect(world.get(fresh.evo, Shield).charge).toBe(25);
  expect(world.get(player, Member).damage).toBe(0);
  step([hit(2, 0)]);
  step([hit(2, 0, 100)]);
  expect(boxes()).toHaveLength(2);
  expect(world.get(boxes()[1]!, RecoveryRight)).toMatchObject({ life: 2, state: "available" });
  expect(world.get(boxes()[1]!, Inventory)).toEqual(fresh);
  expect(world.get(player, Member).survivalSteps).toBe(6);
});

test("channel interruptions, control replacement, departure and a terminal trade beat recovery", () => {
  const { world, terrain, box, sim, step, run, player, partner, hit, boxes, outcomes } = waiting();
  const start = world.snapshot();
  for (const interrupt of [
    () => world.setField(partner, Intent, "levels", 0),
    () => world.setField(partner, Intent, "levels", buttons.interact | buttons.cancel),
    () => world.setField(partner, Transform3D, "x", 3),
    () => (terrain.sight = () => false),
    () => (terrain.floor = () => 2),
    () => world.setField(partner, Member, "generation", 2),
  ]) {
    world.restore(start);
    terrain.sight = () => true;
    terrain.floor = () => 1;
    run(2);
    expect(world.get(partner, Action).kind).toBe("recovering");
    interrupt();
    step();
    expect(world.get(partner, Action).kind).toBe("idle");
  }
  world.restore(start);
  run(359);
  const last = world.snapshot();
  step([hit(2, 1, 1)]);
  expect(world.get(partner, Action).kind).toBe("idle");
  step();
  expect(world.get(partner, Action).start).toBe(world.tick - 1);
  world.restore(last);
  sim.depart(100);
  step();
  expect(world.get(box, RecoveryRight).state).toBe("revoked");
  world.restore(last);
  step([hit(2, 1), hit(2, 4, 150, { pellet: 1 })]);
  expect(sim.summary(owner)).toMatchObject({ status: "eliminated", placement: 2 });
  expect(world.get(box, RecoveryRight).state).toBe("revoked");
  expect(world.get(player, Life).life).toBe(1);
  expect(boxes()).toHaveLength(3);
  expect(outcomes.some((e) => e.kind === "respawn")).toBe(false);
  world.restore(last);
  step([hit(4, 2), hit(4, 3, 150, { pellet: 1 }), hit(2, 4)]);
  expect(sim.summary(owner)).toMatchObject({ status: "champion", placement: 1 });
  expect(world.get(box, RecoveryRight).state).toBe("revoked");
  expect(world.get(player, Life).life).toBe(1);
});

test("each damaging pellet counts once, authorized recap and member totals span lives", () => {
  const { world, actors, sim, hit, step, run } = battle();
  const pellet = hit(0, 2, 20, { cause: "breacher", zone: "head" });
  step([
    pellet,
    pellet,
    { ...pellet, pellet: 1 },
    hit(2, 0, 20, { zone: "left_arm" }),
    hit(3, 0, 20, { zone: "head" }),
  ]);
  step([hit(2, 0, 500)]);
  step([hit(3, 0, 180)]);
  expect(sim.recap({ ...owner, seat: 3 }, 1, () => true)).toBeUndefined();
  expect(sim.recap({ ...owner, match: 70 }, 1, () => true)).toBeUndefined();
  const page = sim.recap(owner, 1, (actor) => actor === 102)!;
  expect(page).toMatchObject({ incoming: 250, outgoing: 40, total: 5 });
  expect(page.entries).toContainEqual({
    other: 102,
    direction: "outgoing",
    cause: "breacher",
    zone: "head",
    hits: 2,
    head: 2,
    body: 0,
    damage: 40,
  });
  expect(page.entries).toContainEqual({
    other: 102,
    direction: "incoming",
    cause: "carbine",
    zone: "left_arm",
    hits: 1,
    head: 0,
    body: 1,
    damage: 20,
  });
  expect(page.entries.some((r) => r.other === 103)).toBe(false);
  expect(page.entries.some((r) => r.other === null)).toBe(true);
  expect(world.get(actors[2]!, Member)).toMatchObject({ knocks: 1, assists: 1, kills: 0 });
  expect(world.get(actors[3]!, Member)).toMatchObject({ kills: 1, damage: 120 });
  world.setField(actors[1]!, Intent, "levels", buttons.interact);
  run(360);
  step([hit(0, 2, 15)]);
  expect(sim.recap(owner, 1, (actor) => actor === 102)).toEqual(page);
  expect(sim.recap(owner, 2, () => true)).toMatchObject({ outgoing: 15, incoming: 0 });
  expect(sim.recap(owner, NaN, () => true)).toBeUndefined();
  expect(sim.recap(owner, 1.5, () => true)).toBeUndefined();
  expect(world.get(actors[0]!, Member)).toMatchObject({ damage: 55, survivalSteps: 4 });
  expect(world.get(actors[1]!, Member).survivalSteps).toBe(364);
});

test("tied early solo wipes freeze authorized results through retries, delayed hazards and final settlement", () => {
  const { world, actors, squads, sim, hit, step, outcomes, boxes, match } = battle([1, 1, 1, 1]);
  world.setField(match, Match, "mode", "solo");
  const grenade = hit(0, 3, 20, { cause: "frag", zone: "none" });
  expect(sim.summary(owner)).toBeUndefined();
  step([hit(2, 0), hit(3, 1), hit(0, 2, 10)]);
  const frozen = sim.summary(owner);
  expect(frozen).toEqual({
    match: 71,
    status: "eliminated",
    placement: 3,
    settledAt: 0,
    members: [{ actor: 100, kills: 0, knocks: 0, assists: 0, damage: 10, survivalSteps: 1 }],
  });
  expect(world.get(squads[1]!, Squad).placement).toBe(3);
  expect(world.get(match, Match).phase).toBe("active");
  expect(world.get(actors[2]!, Member).knocks).toBe(0);
  expect(sim.summary({ ...owner, match: 72 })).toBeUndefined();
  expect(sim.summary({ ...owner, actor: 101 })).toBeUndefined();
  expect(sim.summary({ ...owner, seat: 0 })).toBeUndefined();
  const early = world.snapshot();
  step([grenade]);
  expect(world.get(world.getField(actors[3]!, Inventory, "evo"), Shield).charge).toBe(30);
  step([hit(2, 3)]);
  expect(sim.summary(owner)).toEqual(frozen);
  expect(world.get(match, Match)).toMatchObject({ result: "champion", winner: squads[2] });
  expect(outcomes.filter((e) => e.kind === "settle" && e.actor === 100)).toHaveLength(1);
  expect(boxes()).toHaveLength(3);
  const terminal = world.stateHash();
  world.restore(early);
  expect(sim.summary(owner)).toEqual(frozen);
  step([grenade]);
  step([hit(2, 3)]);
  expect(world.stateHash()).toBe(terminal);
  expect(sim.summary(owner)).toEqual(frozen);
});

test("an assist expires after 600 steps and the downing attacker keeps a wipe kill", () => {
  for (const age of [600, 601]) {
    const { world, actors, step, hit, run } = battle();
    step([hit(3, 0, 1)]);
    run(age - 2);
    step([hit(2, 0)]);
    step([hit(4, 1)]);
    expect(world.get(actors[2]!, Member)).toMatchObject({ kills: 1, knocks: 1 });
    expect(world.get(actors[3]!, Member).assists).toBe(age === 600 ? 1 : 0);
  }
});

test("a bot can recover an unlooted partner; protection lasts 120 steps but never stops storm pulses", () => {
  const { world, player, partner, box, run, step, hit, sim, match } = waiting();
  world.setField(partner, Member, "controller", "bot");
  const original = world.get(box, Inventory);
  run(360);
  expect(world.get(box, Inventory)).toEqual(original);
  const shield = world.getField(player, Inventory, "evo");
  world.setField(player, Transform3D, "x", 400);
  run(119);
  step([hit(2, 0, 20)]);
  expect(world.get(player, Life).health).toBe(46);
  expect(world.get(shield, Shield).charge).toBe(25);
  expect(sim.recap(owner, 2, () => false)?.entries).toEqual([
    {
      other: 0,
      cause: "storm",
      direction: "incoming",
      zone: "none",
      hits: 4,
      damage: 4,
      head: 0,
      body: 0,
    },
  ]);
  step([hit(2, 0, 20)]);
  expect(world.get(shield, Shield).charge).toBe(5);
  step([hit(0, 2), hit(0, 3, 150, { pellet: 1 }), hit(1, 4)]);
  expect(world.get(match, Match).result).toBe("champion");
  expect(sim.summary(owner)).toEqual(sim.summary({ ...owner, actor: 101, seat: 2 }));
  expect(sim.summary(owner)?.members[0]).toMatchObject({
    kills: 2,
    knocks: 2,
    damage: 300,
    survivalSteps: 124,
  });
});

test("round four removes 100 HP in ten pulses; the centre collapses and the last pulse replays bit-for-bit", () => {
  const { world, actors, match, sim, run, step, damage, boxes } = battle([1, 1, 1]);
  const ring = world.get(match, Ring);
  const centre = { x: ring.targetX[5]!, z: ring.targetZ[5]! };
  for (const actor of actors) world.set(actor, Transform3D, centre);
  const player = actors[0]!;
  const shield = world.getField(player, Inventory, "evo");
  run(6601);
  expect(world.get(match, Ring)).toMatchObject({ round: 4, phase: "waiting", radius: 78 });
  world.setField(player, Transform3D, "x", 240);
  run(299);
  expect(world.get(player, Life).health).toBe(10);
  step();
  expect(world.get(player, Life).phase).toBe("eliminated");
  expect(world.get(shield, Shield).charge).toBe(50);
  expect(damage.map((loss) => loss.health)).toEqual(Array(10).fill(10));
  expect(sim.summary(owner)?.placement).toBe(3);
  run(9840 - world.tick);
  expect(world.get(actors[1]!, Life).health).toBe(100);
  step();
  expect(world.get(match, Ring)).toMatchObject({ phase: "final", radius: 0 });
  expect(world.get(actors[1]!, Life).health).toBe(75);
  run(89);
  expect(world.get(actors[2]!, Life).health).toBe(25);
  const before = world.snapshot();
  step();
  expect(world.get(match, Match).result).toBe("draw");
  expect(boxes()).toHaveLength(3);
  const hash = world.stateHash();
  const after = world.snapshot();
  const losses = damage.slice(-2);
  world.restore(before);
  step();
  expect(world.stateHash()).toBe(hash);
  expect(world.snapshot()).toEqual(after);
  expect(damage.slice(-2)).toEqual(losses);
  expect(sim.summary(owner)?.placement).toBe(3);
});

test("the final pulse bypasses a raised knockdown shield and credits the downing attacker", () => {
  const { world, actors, step, run, hit, match } = battle();
  const player = actors[0]!;
  const kit = world.get(player, Inventory);
  world.set(match, Ring, { phase: "final", radius: 0, round: 6, nextPulse: 1 });
  step([hit(2, 0)]);
  world.setField(player, Intent, "levels", buttons.fire);
  step();
  expect(world.get(player, Life)).toMatchObject({ downedHealth: 75, shieldRaised: "raised" });
  expect(world.get(kit.knockdown, Shield).charge).toBe(100);
  run(90);
  expect(world.get(player, Life).phase).toBe("eliminated");
  expect(world.get(actors[2]!, Member).kills).toBe(1);
});

test("a departing rescuer or victim revokes recovery, including departure while still standing", () => {
  const { world, box, step, sim, run, player, partner, boxes } = waiting();
  run(359);
  sim.depart(101);
  step();
  expect(world.get(box, RecoveryRight).state).toBe("revoked");
  expect(world.get(partner, Life).phase).toBe("eliminated");
  expect(world.get(player, Life).life).toBe(1);
  expect(boxes()).toHaveLength(2);
  const live = battle();
  live.sim.depart(100);
  live.step();
  expect(live.world.get(live.boxes()[0]!, RecoveryRight).state).toBe("revoked");
  expect(live.world.get(live.actors[0]!, Member).survivalSteps).toBe(0);
});

test("full roster rollback drops abandoned recap rows and pages only the requesting life", () => {
  const { world, actors, sim, step, hit } = battle(Array(32).fill(1));
  const before = world.snapshot();
  const contacts = actors.slice(1).map((_, index) => hit(index + 1, 0, 1));
  step(contacts);
  step([hit(2, 0, 3, { zone: "head" }), hit(3, 0, 2, { zone: "left_leg" })]);
  const firstPage = sim.recap(owner, 1, () => true)!;
  expect(firstPage).toMatchObject({ incoming: 36, total: 33 });
  expect(firstPage.entries).toHaveLength(32);
  const more = sim.recap(owner, 1, () => true, 32)!;
  expect(more.entries).toHaveLength(1);
  expect(more.entries[0]).toMatchObject({ other: 103, zone: "left_leg" });
  expect(more.incoming).toBe(36);
  world.restore(before);
  step([hit(3, 0, 5, { zone: "left_leg" })]);
  expect(sim.recap(owner, 1, () => true)).toMatchObject({ incoming: 5, total: 1 });
});

test("unreachable sites never become forecasts and a pending storm rejects an empty route", () => {
  const { world, match } = arena();
  expect(() => createStorm(game.app, world, match, () => false)).toThrow(/round 1/);
  expect(world.get(match, Ring).phase).toBe("pending");
  const storm = createStorm(game.app, world, match, (point) => point.x === 0 && point.z === -26);
  expect(storm.preview()).toEqual({ centerX: 0, centerZ: -26, radius: 205 });
  expect(world.get(match, Ring).targetZ).toEqual(Array(6).fill(-26));
});

test("a different squad cannot take over an available right and a spent right cannot recover a later life", () => {
  const { world, actors, player, partner, box, run, step, hit, boxes } = waiting();
  world.setField(partner, Intent, "levels", 0);
  world.setField(actors[2]!, Intent, "levels", buttons.interact);
  run(360);
  expect(world.get(player, Life).life).toBe(1);
  world.setField(partner, Intent, "levels", buttons.interact);
  run(360);
  expect(world.get(box, RecoveryRight).state).toBe("spent");
  run(120);
  step([hit(2, 0)]);
  step([hit(2, 0, 100)]);
  const nextBox = boxes()[1]!;
  world.setField(nextBox, Transform3D, "x", 10);
  run(360);
  expect(world.get(player, Life)).toMatchObject({ life: 2, phase: "eliminated" });
  expect(world.get(nextBox, RecoveryRight).state).toBe("available");
});
