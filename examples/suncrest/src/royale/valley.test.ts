import { configureField } from "../main";
import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { NavAgent3D, Navigation3D } from "@takten/navigation/spatial";
import {
  Physics3D,
  CharacterController3D,
  CharacterMotor3D,
  Collider3D,
  RigidBody3D,
} from "@takten/physics3d";
import { Tables } from "@takten/tables";
import { addTransform3D, Transform3D } from "@takten/transform";
import type { Vec3 } from "@takten/math";
import { Action, Aim, Intent, Motion, buttons } from "./control";
import { Life, Member, Match, Squad, Ring, RecoveryRight, rescue } from "./match";
import { Read, type EntityId, type World } from "@takten/ecs";

const scene = "scenes/valley.scene";
test("both charts, valley bake and committed terrain agree from rim to rim", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    game.frame();
    const { app } = game;
    const nav = app.get(Navigation3D);
    expect(nav.scene).toBe(scene);
    const { bakeDocumentMaps3D } = await import("@takten/build/navigation3d");
    const { loadDocuments } = await import("@takten/scene");
    const { registry } = await import("../authoring");
    const { documents } = await loadDocuments(
      { readText: (path) => Bun.file(import.meta.dir + "/../../" + path).text() },
      registry,
      [scene],
    );
    const rebuilt = bakeDocumentMaps3D([{ scene, profile: nav.profile }], documents, registry);
    expect(rebuilt[scene]?.digest).toBe(nav.digest);
    const physics = app.get(Physics3D);
    const { valleyMap, valleyHeightfield, surfaceAt, BASIN_X, BASIN_Z, BASIN_SURFACE_Y } =
      await import("./valley");
    const map = valleyMap(app.get(Tables));
    expect(map.districts).toHaveLength(10);
    expect(valleyHeightfield.columns).toBe(128);
    expect(valleyHeightfield.rows).toBe(128);
    expect(valleyHeightfield.heights).toHaveLength(129 * 129);
    expect(map.elevation(BASIN_X, BASIN_Z)).toBeCloseTo(BASIN_SURFACE_Y, 4);
    expect(surfaceAt(BASIN_X, BASIN_Z)).toBe("water");
    expect(surfaceAt(0, -32)).toBe("hard");
    expect(surfaceAt(220, 0)).toBe("earth");
    // Verify distinct POI landmark assemblies exist across all 10 sites
    const entities = await import("@takten/scene/runtime").then(
      (m) => m.currentSceneContext(app.world)!.instance!.entities,
    );
    for (const marker of [
      "airfield-hangar-a",
      "rail-yard-train-n1",
      "clinic-tent-a",
      "solar-field-panel-0-0",
      "tank-farm-bridge-a",
      "sawmill-lumber-a",
      "relay-mast",
      "basin-pier-e",
      "north-array-dish-a",
      "depot-cont-a",
    ]) {
      expect(entities.has(marker), marker).toBe(true);
    }
    for (const edge of [-1, 1])
      for (const axis of ["x", "z"] as const) {
        const at = { x: 0, y: 21, z: 0, [axis]: 254 * edge };
        const hit = physics.ray(at, { x: 0, y: 0, z: 0, [axis]: edge }, 3)[0];
        expect(hit?.distance).toBeCloseTo(1.75);
        expect(
          nav.locate({
            point: [at.x * 1.02, map.elevation(at.x, at.z), at.z * 1.02],
            horizontal: 0.5,
            vertical: 0.4,
          }).status,
        ).toBe("outside");
      }
    for (const z of [-254, -136, -64, 0, 84, 148, 254]) {
      const x = 220;
      for (const span of [64, 512] as const) {
        const chart = map.chart({ x, z }, span, "relay");
        expect(chart.project({ x, z }).height).toBe(map.elevation(x, z));
        for (const mark of chart.landmarks) {
          expect(chart.left + mark.u * span).toBeCloseTo(mark.x, 6);
          expect(chart.top + mark.v * span).toBeCloseTo(mark.z, 6);
          expect(mark.hot).toBe(mark.id === "relay");
        }
      }
      const y = map.elevation(x, z);
      const hit = physics.ray({ x, y: 32, z }, { x: 0, y: -1, z: 0 }, 40)[0];
      expect(hit?.point?.y).toBeCloseTo(y, 3);
      const ground = nav.locate({ point: [x, y, z], horizontal: 0.5, vertical: 0.65 });
      expect(ground.status).toBe("located");
    }
  } finally {
    await game.close();
  }
}, 30000);

test("heightfield terrain stays strictly below every indoor station floor and water sheet (zero Z-fighting)", async () => {
  const { valleyMap, valleyHeightfield, stationScale, VALLEY_CELLS, VALLEY_SIZE } =
    await import("./valley");
  const { serverTables } = await import("../server/catalog");
  const snapshot = serverTables() as unknown as Record<
    string,
    { readonly rows: readonly unknown[] }
  >;
  const map = valleyMap({
    all: (ref: { readonly name: string }) => snapshot[ref.name]!.rows,
  } as unknown as Parameters<typeof valleyMap>[0]);

  // Exact triangle-interpolated Terrain3D heightfield query matching heightfieldMesh cell split
  function terrainTriangleY(x: number, z: number) {
    const fx = ((x + VALLEY_SIZE / 2) / VALLEY_SIZE) * VALLEY_CELLS;
    const fz = ((z + VALLEY_SIZE / 2) / VALLEY_SIZE) * VALLEY_CELLS;
    const gx = Math.min(VALLEY_CELLS - 1, Math.max(0, Math.floor(fx)));
    const gz = Math.min(VALLEY_CELLS - 1, Math.max(0, Math.floor(fz)));
    const tx = fx - gx;
    const tz = fz - gz;
    const stride = VALLEY_CELLS + 1;
    const h = valleyHeightfield.heights;
    const h00 = h[gx * stride + gz]!;
    const h10 = h[(gx + 1) * stride + gz]!;
    const h01 = h[gx * stride + gz + 1]!;
    const h11 = h[(gx + 1) * stride + gz + 1]!;
    // Check max of both diagonal splits so neither heightfield split can ever pierce a floor
    const triA =
      tx + tz <= 1
        ? h00 + (h10 - h00) * tx + (h01 - h00) * tz
        : h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - tz);
    const triB =
      tx >= tz
        ? h00 + (h10 - h00) * tx + (h11 - h10) * tz
        : h00 + (h01 - h00) * tz + (h11 - h01) * tx;
    return Math.max(triA, triB);
  }

  const halfW = 7.2 * stationScale;
  const halfD = 4.8 * stationScale;
  for (const site of map.districts) {
    for (let dx = -halfW; dx <= halfW; dx += 0.5) {
      for (let dz = -halfD; dz <= halfD; dz += 0.5) {
        const ty = terrainTriangleY(site.x + dx, site.z + dz);
        expect(ty, `${site.id} (${dx},${dz})`).toBeLessThanOrEqual(site.y - 0.12);
      }
    }
  }
});

test("zero trees or bushes stand inside the Hydro Basin or river-channel water footprint", async () => {
  const {
    BASIN_X,
    BASIN_Z,
    BASIN_RADIUS,
    BASIN_SURFACE_Y,
    basinMaskAt,
    padMaskAt,
    riverDistAt,
    elevation,
  } = await import("./valley");
  const { detHypot } = await import("@takten/math");
  const raw = JSON.parse(await Bun.file(import.meta.dir + "/../../scenes/valley.scene").text()) as {
    readonly entities: Record<
      string,
      {
        readonly Transform3D?: { readonly x?: number; readonly z?: number };
        readonly Model3D?: { readonly source?: string };
        readonly presentation?: {
          readonly components?: { readonly Model3D?: { readonly source?: string } };
        };
      }
    >;
  };
  let checked = 0;
  for (const [id, entity] of Object.entries(raw.entities)) {
    const src = entity.Model3D?.source ?? entity.presentation?.components?.Model3D?.source;
    if (src !== "spruce.voxel" && src !== "fir.voxel" && src !== "bush-cluster.voxel") continue;
    const x = entity.Transform3D?.x ?? 0;
    const z = entity.Transform3D?.z ?? 0;
    checked++;
    expect(detHypot(x - BASIN_X, z - BASIN_Z), `${id} basin dist`).toBeGreaterThanOrEqual(
      BASIN_RADIUS + 5.5,
    );
    expect(basinMaskAt(x, z), `${id} basinMaskAt`).toBeLessThanOrEqual(0.22);
    expect(elevation(x, z), `${id} elevation`).toBeGreaterThan(BASIN_SURFACE_Y + 0.15);
    if (padMaskAt(x, z) < 0.35) {
      expect(riverDistAt(x, z), `${id} riverDistAt`).toBeGreaterThanOrEqual(5.5);
    }
  }
  expect(checked).toBeGreaterThan(500);
});

function capsule(world: World, at: Vec3) {
  const id = world.spawn();
  addTransform3D(world, id, { ...at, y: at.y + 0.836 });
  world.add(id, RigidBody3D, { type: "kinematic" });
  world.add(id, Collider3D, {
    shape: "capsule",
    radius: 0.44,
    halfHeight: 0.38,
    membership: 2,
    filter: 1,
  });
  world.add(id, CharacterController3D, {
    skin: 0.016,
    snap: 0.28,
    stepHeight: 0.33,
    stepWidth: 0.2,
  });
  world.add(id, CharacterMotor3D);
  return id;
}

test("every compound has two open doors, window and sill, solid floors and two walkable flights", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    record: false,
  });
  try {
    const { app } = game;
    const { world } = app;
    const physics = app.get(Physics3D),
      nav = app.get(Navigation3D);
    const { valleyMap } = await import("./valley");
    const map = valleyMap(app.get(Tables));
    const id = capsule(world, { x: 0, y: 2, z: -32 });
    game.step(2);
    const motor = physics.staticMotor(id);
    const { occupancy, observer } = await import("./compound");
    const { viewFocus } = await import("./display");
    const { accessible } = await import("./inventory");
    const { lootContext } = await import("./loot");
    const ctx = lootContext(app, map);
    const { mate } = await partners(game, id);
    const match = world.query(Match).first();
    const loot = world.spawn();
    addTransform3D(world, loot, {});
    const { stationScale } = await import("./valley");
    for (const [index, { id: name, x, y, z }] of map.districts.entries()) {
      const outsideZ = 6.5 * stationScale;
      const stairX = 4.8 * stationScale;
      const stairRun = 3.6 * stationScale;
      world.set(id, Transform3D, { x, y: y + 0.836, z: z + outsideZ });
      expect(viewFocus(app, map, id, 24)).toBeUndefined();
      world.set(id, Transform3D, { x, y: y + 0.836, z });
      world.set(mate, Transform3D, { x, y: y + 7.236, z });
      const indoor = viewFocus(app, map, id, 24);
      expect(indoor).toMatchObject({ at: { world: "game", entity: id }, groups: 3 << (index * 2) });
      expect(viewFocus(app, map, mate, 24)).toBeUndefined();
      world.set(mate, Transform3D, { x, y: y + 4.036, z });
      world.set(loot, Transform3D, { x, y: y + 3.2, z });
      expect(accessible(ctx, id, loot, 1)).toBe(false);
      expect(accessible(ctx, mate, loot, 1)).toBe(true);
      expect(
        physics.occluded(world.get(id, Transform3D), { x: 0, y: 1, z: 0 }, 3.2, { layers: 1 }),
      ).toBe(true);
      world.setField(id, Life, "phase", "eliminated");
      expect(viewFocus(app, map, observer(world, match, id), 24)).toMatchObject({
        at: { entity: mate },
        groups: 2 << (index * 2),
      });
      world.setField(id, Life, "phase", "alive");
      world.set(id, Transform3D, { x, y: y + 0.836, z: z - outsideZ });
      expect(viewFocus(app, map, id, 24)).toBeUndefined();
      const line = (dx: number, dy: number, dz: number, sign: number) =>
        physics.occluded({ x: x + dx, y: y + dy, z: z + dz }, { x: 0, y: 0, z: sign }, 4.5, {
          layers: 1,
        });
      for (const sign of [-1, 1]) expect(line(0, 1.4, sign * 4.5, sign)).toBe(false);
      for (const h of [0, 3.2]) {
        expect(line(-stairX, h + 1.5, 4.5, 1)).toBe(false);
        expect(line(-stairX, h + 0.5, 4.5, 1)).toBe(true);
        expect(
          physics.ray({ x, y: y + h + 1, z }, { x: 0, y: 1, z: 0 }, 3, { layers: 1 })[0]?.distance,
        ).toBeCloseTo(2.04, 2);
        for (const direction of [-1, 1]) {
          let state: ReturnType<typeof motor.checkpoint> = {
            ...motor.checkpoint(),
            center: {
              x: x + stairX,
              y: y + h + 0.836 + (direction > 0 ? 3.2 : 0),
              z: z - direction * stairRun,
            },
          };
          for (let i = 0; i < 240 && direction * (state.center.z - z) < stairRun - 0.06; i++)
            state = motor.advance(state, 0, direction * 5, 0, 1 / 60);
          expect(
            direction * (state.center.z - z),
            name + " " + h + " " + direction,
          ).toBeGreaterThan(stairRun - 0.15);
          expect(state.center.y).toBeCloseTo(y + h + 0.836 + (direction < 0 ? 3.2 : 0), 1);
          const floor = h / 3.2 + Number(direction < 0);
          expect(occupancy(map, { ...state.center, y: state.center.y - 0.82 })).toEqual({
            index,
            floor,
            groups: [3, 2, 0][floor]! << (index * 2),
          });
        }
      }
      for (const height of [0, 3.2, 6.4]) {
        const p = nav.locate({ point: [x, y + height, z], horizontal: 0.5, vertical: 0.4 });
        const entrance = nav.locate({
          point: [x, y, z + 7.5 * stationScale],
          horizontal: 0.5,
          vertical: 0.4,
        });
        expect(entrance.status).toBe("located");
        if (entrance.status === "located")
          expect(p).toMatchObject({ status: "located", floor: entrance.floor });
      }
    }
  } finally {
    await game.close();
  }
}, 30000);

test("a long committed motor route refills and reaches an occupied upstairs room", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    record: false,
  });
  try {
    const { app } = game;
    const { world } = app;
    const nav = app.get(Navigation3D);
    const actor = capsule(world, { x: -200, y: 9, z: -76 });
    const { enlist, mate } = await partners(game, actor);

    const other = capsule(world, { x: -1, y: 5.2, z: -34 });
    world.add(other, NavAgent3D, { footOffset: 0.836 });
    game.step(2);
    enlist();
    const box = world.spawn();
    addTransform3D(world, box, { x: -5.5, y: 5.2, z: -32 });
    world.setField(mate, Life, "phase", "eliminated");
    world.add(box, RecoveryRight, {
      match: world.query(Read(Match)).first(),
      squad: world.getField(actor, Member, "squad"),
      victim: 2,
      life: 1,
      floor: 1,
      state: "available",
    });
    let peak = 0;
    for (let i = 0; i < 4500; i++) {
      game.step(1);
      peak = Math.max(peak, world.getField(actor, NavAgent3D, "suffixCount"));
      if (world.getField(actor, Intent, "levels") & buttons.interact) break;
    }
    const pose = world.get(actor, Transform3D);
    expect(peak).toBeGreaterThan(0);
    expect(
      world.getField(actor, Intent, "levels") & buttons.interact,
      JSON.stringify({ pose, peak, step: world.tick, status: nav.inspect(actor).status }),
    ).toBeTruthy();
    expect(pose.y).toBeCloseTo(6.036, 1);
    expect(world.getField(actor, Intent, "source")).toBe(box);
    game.step(rescue.recover);
    expect(world.getField(actor, Intent, "levels")).toBe(buttons.interact);
    world.setField(box, RecoveryRight, "state", "spent");
    game.step(1);
    expect(world.getField(actor, Intent, "levels") & buttons.interact).toBe(0);
  } finally {
    await game.close();
  }
}, 30000);
async function partners(game: Awaited<ReturnType<typeof createTestGame>>, actor: EntityId) {
  const { world } = game.app;
  const { Inventory } = await import("./items");

  const match = world.query(Read(Match)).first();
  const squad = world.spawn();
  world.add(squad, Squad, { id: 1, match });
  const mate = world.spawn();
  addTransform3D(world, mate, { x: -5.5, y: 6.036, z: -32 });
  world.add(mate, Member, { actor: 2, slot: 1, controller: "human", entry: "duos", squad });
  world.add(mate, Life);
  world.add(mate, Motion, { phase: "walking" });
  world.add(actor, Member, { actor: 1, controller: "human", entry: "duos", squad });
  world.add(actor, Life);
  world.add(actor, Inventory);
  world.add(actor, Motion, { phase: "walking" });
  world.add(actor, Intent);
  world.add(actor, Aim);
  world.add(actor, Action);
  world.mutate(match, Match, (m) => {
    m.roster.set(0, actor);
    m.roster.set(1, mate);
  });
  return {
    mate,
    enlist: () => world.setField(actor, Member, "controller", "bot"),
    down: () =>
      world.set(mate, Life, { phase: "downed", bleedOutAt: world.tick + rescue.bleedOut }),
  };
}
test("the same snapshot in a fresh valley makes identical route and rescue decisions", async () => {
  const warm = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 79,
    record: false,
  });
  try {
    const { world } = warm.app;
    const actor = capsule(world, { x: -183, y: 9, z: -80 });
    const crew = await partners(warm, actor);
    warm.step(2);
    crew.enlist();
    crew.down();
    warm.step(5);
    const checkpoint = world.snapshot();
    const cold = await createTestGame(import.meta.dir, {
      configure: configureField,
      scene,
      seed: 79,
      record: false,
    });
    try {
      cold.app.world.restore(checkpoint);
      for (let i = 0; i < 5; i++) {
        warm.step(24);
        cold.step(24);
        expect(cold.app.world.get(actor, Intent)).toEqual(world.get(actor, Intent));
        expect(cold.app.world.get(actor, NavAgent3D)).toEqual(world.get(actor, NavAgent3D));
        expect(cold.app.world.stateHash()).toBe(world.stateHash());
      }
    } finally {
      await cold.close();
    }
  } finally {
    await warm.close();
  }
}, 30000);

test("a bot secures a loaded weapon, hears an unseen shot, avoids fire and rotates to safety", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world } = game.app;
    const { Inventory, Weapon, Ordnance } = await import("./items");
    const { Bot } = await import("./layout");
    const actor = capsule(world, { x: 0, y: 2, z: -28.7 });
    const crew = await partners(game, actor);
    game.step(2);
    crew.enlist();
    game.step(2);
    const gun = world.get(actor, Inventory).guns[0]!;
    expect(world.getField(gun, Weapon, "loaded")).toBeGreaterThan(0);
    const { makeNoise3D } = await import("@takten/ai/spatial");
    makeNoise3D(world, { x: 0, y: 2.836, z: -24.7 }, 14);
    game.step(4);
    expect(world.getField(actor, Intent, "levels") & buttons.fire).toBe(0);
    expect(world.getField(actor, Bot, "mode")).toBe("investigate");
    const flame = world.spawn();
    addTransform3D(world, flame, { x: 1, y: 2, z: -28.7 });
    world.add(flame, Ordnance, { item: "thermite", phase: "burning", expiresAt: 400 });
    game.step(1);
    expect(world.getField(actor, Bot, "mode")).toBe("evade");
    world.destroyImmediate(flame);
    const match = world.query(Read(Match)).first();
    world.set(match, Ring, { phase: "closing", round: 4 });
    world.mutate(match, Ring, (r) => r.targetX.set(3, 100));
    game.step(1);
    expect(world.getField(actor, Bot, "mode")).toBe("rotate");
    expect(world.getField(actor, NavAgent3D, "goalX")).toBeCloseTo(100);
    world.setField(match, Ring, "phase", "pending");
    world.set(crew.mate, Transform3D, { x: 0.5, y: 2.836, z: -28.7 });
    world.set(actor, (await import("@takten/ai/spatial")).Senses3D, { known: false });
    game.step(1);
    expect(world.getField(actor, Bot, "mode")).toBe("space");
    crew.down();
    game.step(1);
    expect(world.getField(actor, Intent, "source")).toBe(crew.mate);
    expect(world.getField(actor, Intent, "levels")).toBe(buttons.interact);
    world.setField(actor, Member, "controller", "human");
    game.step(1);
    expect(world.has(actor, NavAgent3D)).toBe(false);
  } finally {
    await game.close();
  }
}, 30000);
test("the carrier distributes 16 squads with reachable paired approaches and replayable launches", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 61,
    record: false,
  });
  try {
    const { world } = game.app;
    const { boardCarrier, carrierMap, carrierStep } = await import("./carrier");

    const { Bot, Deployment } = await import("./layout");
    const match = world.query(Read(Match)).first();
    const tables = game.app.get(Tables);
    const roster: EntityId[] = [];
    for (let i = 0; i < 16; i++) {
      const squad = world.spawn();
      world.add(squad, Squad, { id: i, match });
      for (let j = 0; j < 2; j++) {
        const actor = world.spawn();
        addTransform3D(world, actor, { x: 0, y: 200, z: 0 });
        world.add(actor, Member, {
          actor: roster.length + 1,
          slot: roster.length,
          controller: "bot",
          entry: "duos",
          squad,
        });
        world.add(actor, Motion);
        world.add(actor, Action);
        world.add(actor, Intent);
        world.add(actor, Life);
        roster.push(actor);
      }
    }
    world.set(match, Match, { roster });
    boardCarrier(world, match, tables, 0);
    game.step(2);
    const route = world.get(match, Deployment),
      goals = roster.map((actor) => world.get(actor, Bot));
    const sites = new Set<number>();
    for (let i = 0; i < 32; i += 2) {
      const a = goals[i]!,
        b = goals[i + 1]!;
      const nav = game.app.get(Navigation3D);
      for (const goal of [a, b]) {
        expect(
          nav.locate({
            point: [goal.landingX, goal.landingY, goal.landingZ],
            horizontal: 0.47,
            vertical: 0.45,
          }).status,
        ).toBe("located");
      }
      expect(a.launch).toBe(b.launch);
      expect(Math.abs(a.landingX - b.landingX)).toBe(2);
      const ship = carrierMap(route, a.launch);
      expect(Math.sqrt((ship.x - a.landingX) ** 2 + (ship.z - a.landingZ) ** 2)).toBeLessThan(
        ((ship.y - a.landingY - 24) * 19) / 14,
      );
      sites.add(a.landingX);
    }
    expect(sites.size).toBeGreaterThanOrEqual(6);
    const takeover = roster[0]!;
    world.setField(takeover, Member, "controller", "human");
    game.step(1);
    world.setField(takeover, Member, "controller", "bot");
    game.step(1);
    expect(roster.map((actor) => world.get(actor, Bot))).toEqual(goals);
    const first = Math.min(...goals.map((row) => row.launch));
    game.step(first - world.tick);
    const saved = world.snapshot();
    const launches = carrierStep(world, match, first);
    expect(launches.length).toBe(goals.filter((g) => g.launch === first).length);
    game.step(1);
    expect(world.getField(launches[0]!.actor, Intent, "moveZ")).not.toBe(0);
    const expected = world.stateHash();
    world.restore(saved);
    expect(carrierStep(world, match, first)).toEqual(launches);
    game.step(1);
    expect(world.stateHash()).toBe(expected);
  } finally {
    await game.close();
  }
}, 30000);

test("bots mount a compatible upgrade and only fire with physical sight", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world } = game.app;
    const { Inventory, Weapon, Pickup } = await import("./items");
    const { Source } = await import("./layout");
    const { Senses3D } = await import("@takten/ai/spatial");
    const actor = capsule(world, { x: 0, y: 2, z: -28.7 });
    const crew = await partners(game, actor);
    game.step(2);
    crew.enlist();
    game.step(2);
    const gun = world.get(actor, Inventory).guns[0]!;
    const source = world.spawn();
    addTransform3D(world, source, { x: 0, y: 2, z: -28.7 });
    world.add(source, Source, { key: "range", kind: "floor" });
    for (const item of ["optic-2x", "optic-1x", "helmet-3"] as const) {
      const slot = world.spawn();
      world.add(slot, Pickup, { source, item, quantity: 1 });
    }
    game.step(4);
    expect(world.getField(gun, Weapon, "optic")).toBe("optic-1x");
    expect(world.getField(actor, Inventory, "helmet")).toBe("helmet-3");
    const opponent = capsule(world, { x: 0, y: 2, z: -34.7 });
    world.add(opponent, Member, { actor: 7, controller: "human" });
    world.add(opponent, Life);
    world.add(opponent, Motion, { phase: "walking" });
    game.step(1);
    world.set(actor, Senses3D, { every: 1, lookX: 0, lookZ: -1 });
    game.step(4);
    expect(
      world.getField(actor, Intent, "levels") & buttons.fire,
      JSON.stringify(world.get(actor, Senses3D)),
    ).toBeTruthy();
    const block = world.spawn();
    addTransform3D(world, block, { x: 0, y: 3, z: -31.7 });
    world.add(block, RigidBody3D, { type: "fixed" });
    world.add(block, Collider3D, { hx: 4, hy: 1, hz: 0.1 });
    game.step(3);
    expect(world.getField(actor, Intent, "levels") & buttons.fire).toBe(0);
  } finally {
    await game.close();
  }
}, 30000);
test("bots walk to and open all ten district bins through navigation", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world } = game.app;
    const { Source } = await import("./layout");
    const { Inventory } = await import("./items");
    const { elevation } = await import("./valley");
    const match = world.query(Read(Match)).first();
    const bins: EntityId[] = [];
    world.query(Read(Source)).each((id, s) => {
      if (s.kind === "bin") bins.push(id);
    });
    expect(bins).toHaveLength(10);
    const roster = bins.map((bin, slot) => {
      const p = world.get(bin, Transform3D),
        z = p.z + 3;
      const id = capsule(world, { x: p.x, y: elevation(p.x, z), z });
      world.add(id, Member, { actor: slot + 1, slot, controller: "human" });
      world.add(id, Intent);
      world.add(id, Action);
      world.add(id, Motion, { phase: "walking" });
      world.add(id, Life);
      world.add(id, Inventory);
      const squad = world.spawn();
      world.add(squad, Squad, { match, id: slot });
      world.setField(id, Member, "squad", squad);
      return id;
    });
    world.set(match, Match, { roster });
    game.step(2);
    for (const id of roster) world.setField(id, Member, "controller", "bot");
    game.step(60);
    expect(
      bins
        .filter((bin) => world.getField(bin, Source, "state") !== "open")
        .map((bin) => world.getField(bin, Source, "key")),
    ).toEqual([]);
  } finally {
    await game.close();
  }
}, 30000);

async function patrol(game: Awaited<ReturnType<typeof createTestGame>>) {
  const { world } = game.app;
  const { Inventory, Weapon } = await import("./items");
  const actor = capsule(world, { x: 100, y: 0, z: 32 });
  const crew = await partners(game, actor);
  const gun = world.spawn();
  world.add(gun, Weapon, { gun: "carbine", loaded: 24 });
  world.set(actor, Inventory, { active: "primary", guns: [gun] });
  const match = world.query(Read(Match)).first();
  function opponent(x: number, y: number) {
    const id = capsule(world, { x, y, z: 32 });
    world.add(id, Member, { actor: 3, slot: 2, controller: "human" });
    world.add(id, Motion, { phase: "walking" });
    world.add(id, Life);
    world.mutate(match, Match, (m) => m.roster.set(2, id));
    return id;
  }
  function screen() {
    world.set(crew.mate, Transform3D, { x: 104, y: 0.836, z: 32 });
    world.add(crew.mate, RigidBody3D, { type: "kinematic" });
    world.add(crew.mate, Collider3D, {
      shape: "capsule",
      radius: 0.44,
      halfHeight: 0.38,
      membership: 2,
      filter: 1,
    });
  }
  const { Senses3D } = await import("@takten/ai/spatial");
  function start() {
    game.step(2);
    crew.enlist();
    game.step(1);
    world.set(actor, Senses3D, { every: 1, lookX: 1, lookZ: 0 });
    game.step(1);
  }
  return {
    world,
    actor,
    gun,
    Inventory,
    Weapon,
    match,
    opponent,
    screen,
    start,
    Senses3D,
    ...crew,
  };
}
test("a nearer squadmate cannot mask a visible enemy or hide a gunshot behind cover", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world, actor, screen, opponent, start, Senses3D } = await patrol(game);
    screen();
    const enemy = opponent(111, 0);
    start();
    expect(world.getField(actor, Senses3D, "target")).toBe(enemy);
    expect(world.getField(actor, Intent, "levels") & buttons.fire).toBeTruthy();
    const wall = world.spawn();
    addTransform3D(world, wall, { x: 107, y: 1, z: 32 });
    world.add(wall, RigidBody3D, { type: "fixed" });
    world.add(wall, Collider3D, { hx: 0.1, hy: 1, hz: 3 });
    game.step(3);
    expect(world.getField(actor, Senses3D, "visible")).toBeFalse();
    expect(world.getField(actor, Intent, "levels") & buttons.fire).toBe(0);
    const { makeNoise3D } = await import("@takten/ai/spatial");
    const { Bot } = await import("./layout");
    makeNoise3D(world, { x: 95, y: 0.836, z: 32 }, 14);
    game.step(2);
    expect(world.getField(actor, Bot, "mode")).toBe("investigate");
    expect(world.getField(actor, NavAgent3D, "goalX")).toBeCloseTo(95);
    const before = world.snapshot();
    game.step(12);
    const expected = world.stateHash();
    world.restore(before);
    game.step(12);
    expect(world.stateHash()).toBe(expected);
  } finally {
    await game.close();
  }
}, 30000);
test("a long optic finds distant opponents even after drawing a shotgun", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world, actor, gun, Inventory, Weapon, opponent, enlist, Senses3D } = await patrol(game);
    world.set(gun, Weapon, { gun: "breacher", loaded: 5 });
    const rifle = world.spawn();
    world.add(rifle, Weapon, { gun: "summit-bolt", optic: "optic-4x-8x", loaded: 5 });
    world.set(actor, Inventory, { guns: [gun, rifle] });
    game.step(2);
    enlist();
    game.step(1);
    const { stopAgent3D } = await import("@takten/navigation/spatial");
    stopAgent3D(world, actor);
    world.set(actor, Senses3D, { every: 1, lookX: 1, lookZ: 0 });
    expect(world.getField(actor, Senses3D, "sightRange")).toBe(90);
    const enemy = opponent(140, 0);
    game.step(2);
    expect(world.getField(actor, Senses3D, "target")).toBe(enemy);
    expect(world.getField(actor, Inventory, "active")).toBe("secondary");
    expect(world.getField(actor, Intent, "levels") & buttons.fire).toBeTruthy();
    world.destroyImmediate(enemy);
    opponent(110, 0);
    game.step(3);
    expect(world.getField(actor, Inventory, "active")).toBe("primary");
    expect(world.getField(actor, Senses3D, "sightRange")).toBe(90);
  } finally {
    await game.close();
  }
}, 30000);
test("aim at a higher opponent is a unit direction", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world, actor, opponent, start } = await patrol(game);
    opponent(111, 3.2);
    start();
    const { dirX, dirY, dirZ, levels } = world.get(actor, Intent);
    expect(levels & buttons.fire).toBeTruthy();
    expect(dirY).toBeGreaterThan(0.2);
    expect(dirX ** 2 + dirY ** 2 + dirZ ** 2).toBeCloseTo(1, 6);
  } finally {
    await game.close();
  }
}, 30000);
test("a full pack prioritizes new slots, while partial stacks still accept ammunition", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world, actor, Inventory, enlist } = await patrol(game);
    const { Pickup } = await import("./items");
    const { Source } = await import("./layout");
    const source = world.spawn();
    addTransform3D(world, source, { x: 100, y: 0, z: 32 });
    world.add(source, Source, { key: "refill", kind: "floor" });
    const ammo = world.spawn();
    world.add(ammo, Pickup, { item: "light", source, slot: 0, quantity: 20 });
    const pack = world.spawn();
    world.add(pack, Pickup, { item: "pack-4", source, slot: 1, quantity: 1 });
    world.mutate(actor, Inventory, (k) => {
      for (let i = 0; i < 8; i++) {
        k.items.set(i, "frag");
        k.quantities.set(i, 1);
      }
    });
    game.step(2);
    enlist();
    const before = world.snapshot();
    game.step(1);
    expect(world.getField(actor, Inventory, "backpack")).toBe("pack-4");
    game.step(1);
    expect(world.getField(ammo, Pickup, "quantity")).toBe(0);
    world.restore(before);
    world.mutate(actor, Inventory, (k) => k.items.set(7, "light"));
    game.step(1);
    expect(world.get(actor, Inventory).quantities[7]).toBe(21);
    expect(world.getField(pack, Pickup, "quantity")).toBe(1);
    world.restore(before);
    world.set(ammo, Pickup, { item: "cell", quantity: 1 });
    world.setField(pack, Pickup, "quantity", 0);
    game.step(1);
    expect(world.getField(ammo, Pickup, "quantity")).toBe(1);
    expect(world.getField(actor, NavAgent3D, "status")).not.toBe("idle");
  } finally {
    await game.close();
  }
}, 30000);
test("a bot waits for the first committed physics frame before taking floor loot", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world } = game.app;
    const actor = capsule(world, { x: 0, y: 2, z: -28.7 });
    const crew = await partners(game, actor);
    const { Inventory } = await import("./items");
    crew.enlist();
    game.step(1);
    expect(world.get(actor, Inventory).guns[0]).toBeFalsy();
    game.step(2);
    expect(world.get(actor, Inventory).guns[0]).toBeTruthy();
  } finally {
    await game.close();
  }
}, 30000);
test("a vacant or reassigned roster slot cannot become a rescue target", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 42,
    record: false,
  });
  try {
    const { world, actor, mate, match, start } = await patrol(game);
    world.remove(mate, Member);
    const stale = world.spawn();
    world.destroyImmediate(stale);
    world.mutate(match, Match, (m) => m.roster.set(2, stale));
    start();
    expect(world.getField(actor, Intent, "source")).toBe(0);
  } finally {
    await game.close();
  }
}, 30000);
test("midair takeovers preserve other plans and choose local landings for the remaining descent", async () => {
  const game = await createTestGame(import.meta.dir, {
    configure: configureField,
    scene,
    seed: 61,
    record: false,
  });
  try {
    const { world } = game.app;
    const { Bot, Deployment } = await import("./layout");
    const { selectRoute } = await import("./carrier");
    const match = world.query(Read(Match)).first();
    world.set(match, Deployment, selectRoute(game.app.get(Tables), 61, 0));
    const roster: EntityId[] = [];
    for (let i = 0; i < 6; i++) {
      const id = world.spawn();
      const squad = world.spawn();
      world.add(squad, Squad, { id: i, match });
      addTransform3D(world, id, { x: 100, y: 12, z: 32 });
      world.add(id, Member, { squad, actor: i + 1, slot: i, controller: i < 2 ? "human" : "bot" });
      world.add(id, Motion, {
        phase: i === 0 ? "descending" : i === 1 ? "braking" : "aboard",
        launchedAt: i < 2 ? 1 : 0,
      });
      world.add(id, Intent);
      world.add(id, Life);
      world.add(id, Action);
      roster.push(id);
    }
    world.set(match, Match, { roster });
    game.step(3);
    const landed = roster[2]!;
    world.setField(landed, Motion, "phase", "walking");
    world.setField(landed, Bot, "mode", "fight");
    const plans = () => roster.slice(2).map((id) => world.get(id, Bot));
    const saved = plans();
    const before = world.snapshot();
    for (const actor of roster.slice(0, 2)) {
      world.setField(actor, Member, "controller", "bot");
      game.step(1);
      expect(plans()).toEqual(saved);
      const plan = world.get(actor, Bot);
      expect(plan.launch).toBe(1);
      expect((plan.landingX - 100) ** 2 + (plan.landingZ - 32) ** 2).toBeLessThan(4);
      expect(plan.landingY).toBeCloseTo(0, 0);
    }
    world.restore(before);
    const diver = roster[0]!;
    world.setField(diver, Transform3D, "y", 90);
    world.setField(diver, Member, "controller", "bot");
    game.step(1);
    const goal = world.get(diver, Bot);
    expect(goal.landingSite).toBe("rail-yard");
    expect(goal.launch).toBe(1);
    expect(plans()).toEqual(saved);
  } finally {
    await game.close();
  }
}, 30000);
