import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createTestGame } from "@takten/build/testing";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { Physics3D } from "@takten/physics3d";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender, Render, type View3D } from "@takten/render";
import { Tables } from "@takten/tables";
import { textPlugin } from "@takten/text";
import { addTransform3D, Transform3D, transform3D } from "@takten/transform";
import { UiApi, uiPlugin, signal, type UiNode } from "@takten/ui";
import { Action, Aim, Motion, buttons } from "../control";
import type { LootContext, Operation } from "../inventory";
import { Life, Match, Member, RecoveryRight, Ring, Squad, rescue } from "../match";
import type { AimOverlaySample, Prompts, RoyaleSummaryView } from "./index";

const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
game.step(1);
afterAll(() => game.close());

const tables = game.app.get(Tables);
const catalog = await import("@project/tables");
const { stepAds } = await import("../ads");
const { boardCarrier } = await import("../carrier");
const { Damage, DamageRecap } = await import("../events");
const { HitFeedback } = await import("../firefight");
const { transfer } = await import("../inventory");
const { Inventory, Pickup, Shield, Weapon } = await import("../items");
const { Deployment, royaleLayout } = await import("../layout");
const { createStorm } = await import("../storm");
const { LEGENDS, actorCallsign, legendById, selectLegend, selectedLegend } =
  await import("../legends");
const { Outcome } = await import("../events");
const {
  CHAMPION_CREST_TEXTURE,
  bestAttachmentComparison,
  chooseQuickHeal,
  collectNearbyPickups,
  compareAttachment,
  compareEquipment,
  createPanelController,
  createReticleOverlay,
  createRoyaleHud,
  evoShieldColor,
  formatZoomBadge,
  healInventoryCounts,
  inspectContainer,
  readLocalRecap,
  resolveChampionIntro,
  royaleChampionIntro,
  royaleCombatHud,
  royaleHealWheel,
  royaleInventoryPanel,
  royaleLegendSelect,
  royaleRecoveryRing,
  royaleSpectateRecap,
  royaleSummaryOverlay,
  royaleTacticalMap,
  sampleCombatHud,
  sampleFromAimSolution,
  sampleSpectateState,
  sampleSummaryFromWorld,
  sampleTacticalMap,
} = await import("./index");

function createPrompts(overrides?: Partial<Prompts>): Prompts {
  return {
    label: (en) => en,
    touch: () => false,
    pad: () => false,
    ...overrides,
  };
}

function createTestUi(viewport?: {
  width?: number;
  height?: number;
  safeArea?: { top: number; right: number; bottom: number; left: number };
  occluded?: readonly { x: number; y: number; width: number; height: number }[];
}) {
  const width = viewport?.width ?? 1280;
  const height = viewport?.height ?? 720;
  const platform = headlessForTests({
    viewport: {
      width,
      height,
      safeArea: viewport?.safeArea ?? { top: 0, right: 0, bottom: 0, left: 0 },
      occluded: viewport?.occluded ?? [],
    },
  });
  const app = buildTestApp(
    createApp()
      .use(assetsPlugin)
      .use(headlessRender())
      .use(textPlugin())
      .use(uiPlugin({ platform, scale: 1 })),
  );
  app.get(Render).resize(width, height, 1);
  return { platform, ui: app.get(UiApi), uiApp: app };
}

function updateKit(
  world: World,
  entity: EntityId,
  fn: (kit: ReturnType<typeof world.get<typeof Inventory.schema>>) => void,
) {
  const kit = world.get(entity, Inventory);
  fn(kit);
  world.set(entity, Inventory, kit);
}

function collectNodes(root: UiNode, pred: (n: UiNode) => boolean, out: UiNode[] = []): UiNode[] {
  if (pred(root)) out.push(root);
  for (const child of root.children) collectNodes(child, pred, out);
  return out;
}

function collectText(root: UiNode): string[] {
  return collectNodes(root, (n) => n.text !== undefined).map((n) => n.text!.value);
}

function makeRoyaleWorld() {
  const app = buildTestApp(
    createApp({ maxEntities: 512 })
      .use(transform3D())
      .component(...royaleLayout.components)
      .event(...royaleLayout.events),
  );
  const { world } = app;
  const matchEntity = world.spawn();
  world.add(matchEntity, Match, { id: 7, seed: 42, mode: "duos", phase: "active", phaseStart: 0 });
  world.add(matchEntity, Deployment, { route: "pending", hotZone: "relay" });
  world.add(matchEntity, Ring);

  const squadA = world.spawn();
  world.add(squadA, Squad, { match: matchEntity, id: 1, status: "competing" });
  const squadB = world.spawn();
  world.add(squadB, Squad, { match: matchEntity, id: 2, status: "competing" });

  function spawnOperator(actorId: number, slot: number, squad: EntityId, x: number, z: number) {
    const entity = world.spawn();
    addTransform3D(world, entity, { x, y: 40, z });
    world.add(entity, Member, {
      actor: actorId,
      slot,
      squad,
      entry: "duos",
      seat: slot + 1,
      controller: "human",
      generation: 1,
    });
    world.add(entity, Life, { phase: "alive", life: 1, health: 100 });
    world.add(entity, Motion, { phase: "walking", yaw: 0 });
    world.add(entity, Action);
    world.add(entity, Aim);
    const evoEntity = world.spawn();
    world.add(evoEntity, Shield, { item: "evo-1", charge: 50, progress: 0 });
    const kdEntity = world.spawn();
    world.add(kdEntity, Shield, { item: "knockdown-1", charge: 100 });
    world.add(entity, Inventory, { evo: evoEntity, knockdown: kdEntity, active: "holstered" });
    return entity;
  }

  const p1 = spawnOperator(101, 0, squadA, 0, 0);
  const p2 = spawnOperator(102, 1, squadA, 2, 0);
  const enemy = spawnOperator(201, 2, squadB, 30, 0);

  const roster: EntityId[] = [p1, p2, enemy];
  let nextActorId = 202;
  let squadIndex = 2;
  // Fill remaining 29 slots for a valid 32-combatant Duos match
  roster.push(spawnOperator(nextActorId++, 3, squadB, 32, 0));
  for (let slot = 4; slot < 32; slot += 2) {
    const sq = world.spawn();
    world.add(sq, Squad, { match: matchEntity, id: ++squadIndex, status: "competing" });
    roster.push(spawnOperator(nextActorId++, slot, sq, 40 + slot, 0));
    roster.push(spawnOperator(nextActorId++, slot + 1, sq, 41 + slot, 0));
  }
  world.set(matchEntity, Match, { roster });

  const lootCtx: LootContext = {
    world,
    tables,
    physics: game.app.get(Physics3D),
    floorAt: () => 1,
    dropPoint: (actor) => world.get(actor, Transform3D),
    unlocked: () => true,
  };

  return { app, world, matchEntity, squadA, squadB, p1, p2, enemy, lootCtx };
}

function makeOrthoView(width = 1280, height = 720): View3D {
  return {
    kind: "3d",
    camera: NULL_ENTITY,
    seat: 0,
    viewport: { x: 0, y: 0, width, height },
    projection: { kind: "orthographic", height: 32, near: 0.1, far: 200 },
    pose: {
      m00: 1,
      m01: 0,
      m02: 0,
      m03: 0,
      m10: 0,
      m11: 0,
      m12: 1,
      m13: 30,
      m20: 0,
      m21: -1,
      m22: 0,
      m23: 0,
    },
  } as unknown as View3D;
}

describe("Task 5.6: Royale inventory grid, attachment comparison, death box & heal wheel", () => {
  test("compares attachments and equipment accurately against simulation rules", () => {
    const { world, p1 } = makeRoyaleWorld();
    const gunEntity = world.spawn();
    world.add(gunEntity, Weapon, {
      gun: "carbine",
      loaded: 24,
      magazine: "light-mag-1",
      stock: "none",
      optic: "optic-1x",
    });
    const gun = world.get(gunEntity, Weapon);

    const magUpgrade = compareAttachment(tables, gun, "light-mag-3")!;
    expect(magUpgrade.compatible).toBe(true);
    expect(magUpgrade.mount).toBe("magazine");
    expect(magUpgrade.verdict).toBe("upgrade");
    expect(magUpgrade.magazineDelta).toBeGreaterThan(0);

    const stockUpgrade = compareAttachment(tables, gun, "stock-2")!;
    expect(stockUpgrade.compatible).toBe(true);
    expect(stockUpgrade.verdict).toBe("upgrade");
    expect(stockUpgrade.reloadDelta).toBeLessThan(0);
    expect(stockUpgrade.adsStepsDelta).toBeLessThan(0);
    expect(stockUpgrade.strafeDeltaPct).toBeGreaterThan(0);

    const wrongBolt = compareAttachment(tables, gun, "bolt-2")!;
    expect(wrongBolt.compatible).toBe(false);
    expect(wrongBolt.verdict).toBe("incompatible");

    const kit = world.get(p1, Inventory);
    const packUp = compareEquipment(tables, world, kit, "pack-3", NULL_ENTITY, createPrompts())!;
    expect(packUp.verdict).toBe("upgrade");
    expect(packUp.summary).toContain("+6");

    // Fill 10 full stacks with Lv2 pack (12 slots) -> Lv0 pack (8 slots) warns blocked-downgrade
    kit.backpack = "pack-2";
    for (let i = 0; i < 10; i++) {
      kit.items[i] = "light";
      kit.quantities[i] = 60;
    }
    const blocked = compareEquipment(tables, world, kit, "none", NULL_ENTITY, createPrompts())!;
    expect(blocked.verdict).toBe("blocked-downgrade");

    // 10 partial stacks of 10 light ammo compact into 2 cells (<= 8) -> allowed downgrade (P2-3)
    for (let i = 0; i < 10; i++) {
      kit.items[i] = "light";
      kit.quantities[i] = 10;
    }
    const compactAllowed = compareEquipment(
      tables,
      world,
      kit,
      "none",
      NULL_ENTITY,
      createPrompts(),
    )!;
    expect(compactAllowed.verdict).toBe("downgrade");

    // bestAttachmentComparison surfaces an upgrade compatible with the secondary weapon (P2-3)
    const shotgunEntity = world.spawn();
    world.add(shotgunEntity, Weapon, { gun: "breacher", loaded: 5, bolt: "none" });
    const secondaryBolt = bestAttachmentComparison(
      tables,
      [gun, world.get(shotgunEntity, Weapon)],
      0,
      "bolt-3",
    )!;
    expect(secondaryBolt.gunIndex).toBe(1);
    expect(secondaryBolt.comparison.verdict).toBe("upgrade");
  });

  test("renders all 5 backpack capacities, 16-slot death box, stale rejection, and safe-area capsule clearance", () => {
    const { world, p1, lootCtx } = makeRoyaleWorld();
    const gunEntity = world.spawn();
    world.add(gunEntity, Weapon, { gun: "carbine", loaded: 20, magazine: "light-mag-1" });
    updateKit(world, p1, (kit) => {
      kit.guns[0] = gunEntity;
      kit.active = "primary";
      kit.items[0] = "light";
      kit.quantities[0] = 60;
      kit.items[1] = "light-mag-3";
      kit.quantities[1] = 1;
    });

    // Nearby ground pickup
    const near = world.spawn();
    addTransform3D(world, near, { x: 1, y: 40, z: 0 });
    world.add(near, Pickup, { slot: 0, floor: 1, item: "battery", quantity: 2, revision: 3 });
    expect(collectNearbyPickups(world, p1, 2)).toHaveLength(1);

    // 16-slot Death Box with RecoveryRight
    const box = world.spawn();
    addTransform3D(world, box, { x: 0.8, y: 40, z: 0 });
    const boxGun = world.spawn();
    world.add(boxGun, Weapon, { gun: "sentry", loaded: 20 });
    const boxEvo = world.spawn();
    world.add(boxEvo, Shield, { item: "evo-3", charge: 80 });
    world.add(box, Inventory, {
      revision: 5,
      guns: [boxGun, NULL_ENTITY],
      evo: boxEvo,
      backpack: "pack-4",
      items: Array.from({ length: 16 }, () => "heavy"),
      quantities: Array.from({ length: 16 }, () => 30),
    });
    world.add(box, RecoveryRight, { state: "available" });
    const inspected = inspectContainer(world, box)!;
    expect(inspected.kind).toBe("death_box");
    expect(inspected.recoveryAvailable).toBe(true);
    expect(inspected.grid.filter(Boolean)).toHaveLength(16);
    expect(inspected.equipment.some((e) => e.item === "sentry")).toBe(true);

    const capsule = { x: 1120, y: 12, width: 124, height: 36 };
    const { ui } = createTestUi({
      width: 1280,
      height: 720,
      safeArea: { top: 8, right: 8, bottom: 8, left: 8 },
      occluded: [capsule],
    });
    const panels = createPanelController();
    let seq = 1;
    let forceStale = false;
    const ops: Operation[] = [];
    const unmount = ui.mount(
      () =>
        royaleInventoryPanel({
          world,
          tables,
          actor: () => p1,
          prompts: createPrompts(),
          panels,
          commands: {
            transfer: (operation, revision) => {
              ops.push(operation);
              const res = transfer(lootCtx, {
                actor: p1,
                life: 1,
                generation: 1,
                sequence: seq++,
                revision: forceStale ? revision + 99 : revision,
                operation,
              });
              return res.ok ? { ok: true } : { ok: false, reason: res.reason };
            },
          },
        }),
      { safeArea: false },
    );

    try {
      panels.open("container", box);
      ui.update(1 / 60);

      // Verify all 5 backpack capacities update locked/unlocked grid slots accurately
      const expectedCaps: readonly [(typeof catalog.backpacks.ids)[number], number][] = [
        ["none", 8],
        ["pack-1", 10],
        ["pack-2", 12],
        ["pack-3", 14],
        ["pack-4", 16],
      ];
      for (const [packId, cap] of expectedCaps) {
        world.setField(p1, Inventory, "backpack", packId);
        ui.update(1 / 60);
        const unlocked = collectNodes(
          ui.root,
          (n) => (n.focusId?.startsWith("bag-slot-") ?? false) && !n.disabled,
        );
        expect(unlocked).toHaveLength(cap);
      }

      // Safe-area & mini-game capsule clearance check
      const dialog = collectNodes(ui.root, (n) => n.role === "dialog")[0]!;
      const panelBox = dialog.children[0]!;
      const rect = ui.rectOf(panelBox);
      expect(rect.y).toBeGreaterThanOrEqual(capsule.y + capsule.height + 8 - 0.5);
      expect(rect.x).toBeGreaterThanOrEqual(8);

      // Split slot 0 (60 light ammo -> 30 + 30)
      const slot0 = ui.focus.byId("bag-slot-0")!;
      slot0.on.onPress?.();
      ui.update(1 / 60);
      const splitBtn = collectNodes(ui.root, (n) => n.label === "Split Half")[0]!;
      splitBtn.on.onPress?.();
      ui.update(1 / 60);
      expect(world.get(p1, Inventory).quantities[0]).toBe(30);
      expect(world.get(p1, Inventory).quantities[2]).toBe(30);

      // Quick-swap slot 0 (light x30) and slot 1 (light-mag-3 x1)
      const slot1 = ui.focus.byId("bag-slot-1")!;
      slot0.on.onPress?.();
      ui.update(1 / 60);
      slot1.on.onPress?.();
      ui.update(1 / 60);
      expect(world.get(p1, Inventory).items[0]).toBe("light-mag-3");
      expect(world.get(p1, Inventory).items[1]).toBe("light");

      // Fit loose light-mag-3 from slot 0 onto primary gun (carbine)
      slot0.on.onPress?.();
      ui.update(1 / 60);
      const primaryCard = ui.focus.byId("weapon-0")!;
      primaryCard.on.onPress?.();
      ui.update(1 / 60);
      expect(world.getField(gunEntity, Weapon, "magazine")).toBe("light-mag-3");

      // Loot stack from 16-slot Death Box into inventory
      const boxHeavyBtn = collectNodes(ui.root, (n) => n.label === "Heavy ×30")[0]!;
      boxHeavyBtn.on.onPress?.();
      ui.update(1 / 60);
      expect(world.get(p1, Inventory).items.includes("heavy")).toBe(true);

      // Stale revision rejection surfaces feedback toast without mutating inventory
      forceStale = true;
      const beforeRev = world.getField(p1, Inventory, "revision");
      slot1.on.onPress?.();
      ui.update(1 / 60);
      const dropBtn = collectNodes(ui.root, (n) => n.label === "Drop")[0]!;
      dropBtn.on.onPress?.();
      ui.update(1 / 60);
      expect(world.getField(p1, Inventory, "revision")).toBe(beforeRev);
      expect(collectText(ui.root).some((t) => t.includes("Updated — try again"))).toBe(true);

      // Nearby ground loot with 2 items -> taking 1 of 2 removes it from nearby list & adds to backpack (P0-2)
      forceStale = false;
      const near2 = world.spawn();
      addTransform3D(world, near2, { x: 1.2, y: 40, z: 0 });
      world.add(near2, Pickup, { slot: 0, floor: 1, item: "medkit", quantity: 1, revision: 1 });
      panels.open("inventory");
      ui.update(1 / 60);
      const isNearbyRow = (n: UiNode, text: string) =>
        n.label === text && !(n.focusId?.startsWith("bag-slot-") ?? false);
      expect(collectNodes(ui.root, (n) => isNearbyRow(n, "Shield Battery ×2"))).toHaveLength(1);
      expect(collectNodes(ui.root, (n) => isNearbyRow(n, "Medkit ×1"))).toHaveLength(1);
      collectNodes(ui.root, (n) => isNearbyRow(n, "Medkit ×1"))[0]!.on.onPress?.();
      ui.update(1 / 60);
      expect(world.get(near2, Pickup).quantity).toBe(0);
      expect(collectNodes(ui.root, (n) => isNearbyRow(n, "Medkit ×1"))).toHaveLength(0);
      expect(collectNodes(ui.root, (n) => isNearbyRow(n, "Shield Battery ×2"))).toHaveLength(1);
      expect(
        collectNodes(
          ui.root,
          (n) => n.label === "Medkit ×1" && (n.focusId?.startsWith("bag-slot-") ?? false),
        ),
      ).toHaveLength(1);

      // P1-2 regression: while inventory panel remains open, dropping stacks updates adjacent ground
      // backpack comparison live from blocked-downgrade ("Needs 1 fewer stacks") to allowed downgrade ("-2 slots").
      const pack1Ground = world.spawn();
      addTransform3D(world, pack1Ground, { x: 1.1, y: 40, z: 0 });
      world.add(pack1Ground, Pickup, {
        slot: 0,
        floor: 1,
        item: "pack-1",
        quantity: 1,
        revision: 1,
      });
      updateKit(world, p1, (kit) => {
        kit.backpack = "pack-2"; // 12 slots -> pack-1 has 10 slots
        kit.items.fill("none");
        kit.quantities.fill(0);
        for (let i = 0; i < 11; i++) {
          kit.items[i] = "light";
          kit.quantities[i] = 60;
        }
        kit.revision++;
      });
      ui.update(1 / 60);
      expect(collectText(ui.root).some((t) => t.includes("Needs 1 fewer stacks"))).toBe(true);
      // Drop one full stack while panel stays open -> now 10 stacks fit in pack-1 (10 slots)!
      ui.focus.byId("bag-slot-10")!.on.onPress?.();
      ui.update(1 / 60);
      collectNodes(ui.root, (n) => n.label === "Drop")[0]!.on.onPress?.();
      ui.update(1 / 60);
      expect(collectText(ui.root).some((t) => t.includes("Needs 1 fewer stacks"))).toBe(false);
      expect(collectText(ui.root).some((t) => t.includes("-2 slots"))).toBe(true);

      // SQUAD tab renders live squad roster (both Duos operators + weapon loadouts) distinct from LEGEND tab
      collectNodes(ui.root, (n) => n.label === "SQUAD")[0]!.on.onPress?.();
      ui.update(1 / 60);
      const squadTexts = collectText(ui.root).join(" | ");
      expect(squadTexts).toContain("SQUAD ROSTER");
      expect(squadTexts).toContain("SQUAD #1");
      expect(squadTexts).toContain(actorCallsign(101, 101));
      expect(squadTexts).toContain(actorCallsign(102, 101));
      expect(squadTexts).not.toContain("#101");
      expect(squadTexts).not.toContain("#102");
      expect(squadTexts).toContain("Relay");
      expect(squadTexts).not.toContain("APEX KIT");

      // LEGEND tab renders active Legend kit distinct from SQUAD tab
      collectNodes(ui.root, (n) => n.label === "LEGEND")[0]!.on.onPress?.();
      ui.update(1 / 60);
      const legendTexts = collectText(ui.root).join(" | ");
      expect(legendTexts).toContain("PASSIVE");
      expect(legendTexts).toContain("TACTICAL");
      expect(legendTexts).toContain("APEX KIT");
      expect(legendTexts).not.toContain("SQUAD ROSTER");
    } finally {
      unmount();
    }
  });

  test("panel open/close focus capture prevents leaked fire and ADS inputs via stepAds", () => {
    const panels = createPanelController();
    const { world, p1 } = makeRoyaleWorld();
    const gun = tables.get(catalog.weapons, "carbine");
    const stepWith = (levels: number) =>
      world.mutate(p1, Action, (action) =>
        world.mutate(p1, Aim, (aim) =>
          stepAds(
            tables,
            aim,
            action,
            { gun },
            {
              levels,
              mode: "hold",
              ownership: panels.advanceOwnership(levels & (buttons.fire | buttons.ads)),
              allowed: true,
              zoom: 1,
            },
          ),
        ),
      );

    panels.open("inventory");
    expect(panels.ownership()).toBe("captured");
    const heldClick = buttons.fire | buttons.ads;
    expect(stepWith(heldClick)).toMatchObject({ fire: false, blend: 0 });

    // Default no-arg `panels.close()` (Close button / shortcut) enters "closing" and suppresses leak (P1-1)
    panels.close();
    expect(panels.ownership()).toBe("closing");
    expect(stepWith(heldClick)).toMatchObject({ fire: false, blend: 0 });

    // Release buttons -> ownership returns to "play", next fresh press works
    expect(stepWith(0)).toMatchObject({ fire: false, blend: 0 });
    expect(panels.ownership()).toBe("play");
    const fresh = stepWith(heldClick);
    expect(fresh.fire).toBe(true);
    expect(fresh.blend).toBeGreaterThan(0);
  });

  test("quick-heal key and 5-item radial wheel pick deterministically and update with zero Vector rebuilds", () => {
    const { world, p1 } = makeRoyaleWorld();
    world.setField(p1, Life, "health", 50);
    const evoId = world.getField(p1, Inventory, "evo");
    world.setField(evoId, Shield, "charge", 10);
    updateKit(world, p1, (kit) => {
      kit.items[0] = "syringe";
      kit.quantities[0] = 4;
      kit.items[1] = "cell";
      kit.quantities[1] = 3;
      kit.items[2] = "phoenix";
      kit.quantities[2] = 1;
      kit.lastHeal = "cell";
    });

    const counts = healInventoryCounts(world, tables, p1);
    expect(counts).toHaveLength(5);
    expect(counts.find((c) => c.id === "cell")).toMatchObject({ count: 3, usable: true });
    expect(counts.find((c) => c.id === "battery")).toMatchObject({ count: 0, usable: false });

    // Honors lastHeal ("cell") when stocked & usable
    expect(chooseQuickHeal(world, tables, p1)?.item).toBe("cell");

    // Deplete cell -> falls back deterministically (both HP & Shield missing >= 40 -> phoenix)
    updateKit(world, p1, (kit) => {
      kit.items[1] = "none";
      kit.quantities[1] = 0;
    });
    expect(chooseQuickHeal(world, tables, p1)?.item).toBe("phoenix");

    // Mount wheel + progress ring and verify zero Vector rebuilds over 30 frames of healing
    const { ui } = createTestUi();
    const panels = createPanelController();
    let step = 100;
    const used: string[] = [];
    const unmount = ui.mount(
      () =>
        royaleHealWheel({
          world,
          tables,
          actor: () => p1,
          step: () => step,
          prompts: createPrompts(),
          panels,
          commands: {
            useHeal: (id) => {
              used.push(id);
            },
          },
        }),
      { safeArea: false },
    );
    try {
      ui.update(1 / 60);
      // Open radial wheel and verify 5 analytic Vector sectors exist
      panels.open("healWheel");
      ui.update(1 / 60);
      const sectors = collectNodes(ui.root, (n) => n.vector?.kind === "sector");
      expect(sectors).toHaveLength(5);
      // Keyboard/D-pad reaches all 5 sectors including index 2 ("cell") (P1-3)
      const dial = collectNodes(ui.root, (n) => n.role === "menuitem")[0]!;
      dial.on.onNavigate?.("down"); // jumps directly to index 2 ("cell")
      ui.update(1 / 60);
      // Step across all 5 sectors via right -> verify full 5-sector wrap returns to index 2
      for (let k = 0; k < 5; k++) {
        dial.on.onNavigate?.("right");
        ui.update(1 / 60);
      }
      // Put a cell back so confirming index 2 ("cell") dispatches "cell"
      updateKit(world, p1, (kit) => {
        kit.items[1] = "cell";
        kit.quantities[1] = 2;
      });
      ui.update(1 / 60);
      dial.on.onPress?.();
      ui.update(1 / 60);
      expect(used).toEqual(["cell"]);
      expect(panels.panel()).toBe("play");

      // Repeated heal channels (using: true -> false -> true) never crash on mounted Vector (P0-1)
      world.set(p1, Action, { kind: "using", start: 100, completeAt: 340 });
      ui.update(1 / 60);
      ui.resetDiagnostics();
      for (let i = 0; i < 30; i++) {
        step += 6;
        ui.update(1 / 60);
      }
      expect(ui.diagnostics.vectorRebuilds).toBe(0);
      expect(ui.diagnostics.vectorGeometryBytes).toBe(0);
      world.set(p1, Action, { kind: "idle", start: 0, completeAt: 0 });
      ui.update(1 / 60);
      world.set(p1, Action, { kind: "using", start: 400, completeAt: 550 });
      step = 420;
      ui.update(1 / 60);
      expect(collectNodes(ui.root, (n) => n.vector?.kind === "arc")).toHaveLength(1);

      // Downed/eliminated actor hides quickHealBar & auto-closes healWheel (P1-5)
      panels.open("healWheel");
      ui.update(1 / 60);
      world.setField(p1, Life, "phase", "downed");
      ui.update(1 / 60);
      expect(panels.panel()).toBe("play");
      expect(collectNodes(ui.root, (n) => n.label === "Open Heal Wheel")).toHaveLength(0);
    } finally {
      unmount();
    }
  });
});

describe("Task 7.3 HUD Layer: dual reticles, obstruction, reload arc, incoming damage, ADS & hit confirmation", () => {
  test("renders eye vs obstructed muzzle reticle, reload arc, ADS zoom badge, hit cues, zero sticky ring & zero churn", () => {
    const { world, p1 } = makeRoyaleWorld();
    const gun = world.spawn();
    world.add(gun, Weapon, { gun: "summit-bolt", loaded: 5, optic: "optic-4x-8x" });
    updateKit(world, p1, (kit) => {
      kit.guns[0] = gun;
      kit.active = "primary";
    });

    expect(formatZoomBadge("none", 1, createPrompts())).toBe("IRON");
    expect(formatZoomBadge("optic-4x-8x", 8, createPrompts())).toBe("8×");

    const syntheticSample = sampleFromAimSolution({
      raw: { x: 640, y: 360 },
      muzzle: { x: 0, y: 1.2, z: 0 },
      direction: { x: 0, y: 0, z: -1 },
      range: 58,
      point: { x: 0, y: 1.5, z: -20 },
      end: { x: 0, y: 1.2, z: -4 },
      spread: 2.2,
    } as Parameters<typeof sampleFromAimSolution>[0])!;
    expect(syntheticSample.obstructed).toBe(true);

    // P1-2: Range clamping, lateral recoil offset, and directional aim NEVER falsely report obstruction
    expect(
      sampleFromAimSolution({
        raw: { x: 640, y: 360 },
        muzzle: { x: 0, y: 1.2, z: 0 },
        direction: { x: 0, y: 0, z: -1 },
        range: 32,
        point: { x: 0, y: 1.2, z: -90 },
        end: { x: 0, y: 1.2, z: -32 },
        spread: 1.5,
      } as Parameters<typeof sampleFromAimSolution>[0])!.obstructed,
    ).toBe(false);
    expect(
      sampleFromAimSolution({
        raw: { x: 640, y: 360 },
        muzzle: { x: 0, y: 1.2, z: 0 },
        direction: { x: 0.05, y: 0, z: -0.99875 },
        range: 58,
        point: { x: 0, y: 1.2, z: -20 },
        end: { x: 1.0, y: 1.2, z: -19.975 },
        spread: 2.0,
      } as Parameters<typeof sampleFromAimSolution>[0])!.obstructed,
    ).toBe(false);
    expect(
      sampleFromAimSolution({
        raw: undefined,
        muzzle: { x: 0, y: 1.2, z: 0 },
        direction: { x: 0, y: 0, z: -1 },
        range: 58,
        point: { x: 0, y: 1.2, z: -58 },
        end: { x: 0, y: 1.2, z: -10 },
        spread: 1.5,
      } as Parameters<typeof sampleFromAimSolution>[0])!.obstructed,
    ).toBe(false);

    const { ui } = createTestUi();
    const panels = createPanelController();
    const view = makeOrthoView();
    let step = 100;
    const zoomChanges: number[] = [];
    const hitCues: string[] = [];
    const curSample = signal<AimOverlaySample | undefined>(syntheticSample);
    let handle!: ReturnType<typeof createReticleOverlay>;

    const warningLines: string[] = [];
    // oxlint-disable-next-line no-console
    const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warningLines.push(args.map(String).join(" "));
    });

    const unmount = ui.mount(
      () => {
        handle = createReticleOverlay({
          world,
          tables,
          actor: () => p1,
          step: () => step,
          view: () => view,
          sample: () => curSample(),
          prompts: createPrompts(),
          panels,
          commands: { setAdsZoom: (z) => zoomChanges.push(z) },
          cues: { onHitCue: (kind) => hitCues.push(kind) },
        });
        return handle.node;
      },
      { safeArea: false },
    );

    try {
      // Frame 1: obstructed muzzle -> obstruction marker visible, muzzle pip concealed, eye crosshair on raw pointer
      world.set(p1, Aim, {
        ads: true,
        blend: 1,
        zoom: 4,
        target: 201,
        life: 1,
        zone: "head",
        contactStep: 100,
      });
      ui.update(1 / 60);

      const vectors = collectNodes(ui.root, (n) => n.vector !== undefined);
      const findVec = (rgb: number, kind?: string) =>
        vectors.find((v) => v.vector?.rgb === rgb && (!kind || v.vector?.kind === kind));
      const obsNode = findVec(0xff6b4a)!;
      const muzzleNode = findVec(0xffffff, "path");
      expect(obsNode.concealed).toBe(false);
      expect(muzzleNode).toBeDefined();
      expect(vectors.filter((v) => v.vector?.kind === "arc" && v.vector.inner === 11)).toHaveLength(
        0,
      );

      // Reload progress arc sweeps cleanly during active reload
      const reloadArc = vectors.find(
        (v) => v.vector?.kind === "arc" && v.vector.inner === 14 && v.vector.outer === 17,
      )!;
      expect(reloadArc.concealed).toBe(true);
      world.set(p1, Action, { kind: "reloading", start: 90, completeAt: 130 });
      ui.update(1 / 60);
      expect(reloadArc.concealed).toBe(false);
      world.set(p1, Action, { kind: "idle", start: 0, completeAt: 0 });
      ui.update(1 / 60);
      expect(reloadArc.concealed).toBe(true);

      // Contextual E pickup prompt stays hidden until a pickup is within 2m
      expect(collectText(ui.root).join(" | ")).not.toContain("TAKE");
      const nearPickup = world.spawn();
      addTransform3D(world, nearPickup, { x: 0.5, y: 40, z: 0.5 });
      world.add(nearPickup, Pickup, {
        slot: 0,
        floor: 1,
        item: "medkit",
        quantity: 1,
        revision: 1,
      });
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("Medkit");
      expect(collectText(ui.root).join(" | ")).toContain("TAKE");
      world.setField(nearPickup, Pickup, "quantity", 0);
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).not.toContain("Medkit");

      // Toggle variable optic 4x -> 8x via button
      const toggleZoomBtn = collectNodes(ui.root, (n) => n.label === "Toggle Optic Zoom")[0]!;
      toggleZoomBtn.on.onPress?.();
      expect(zoomChanges).toEqual([8]);

      // Headshot + shield-break confirmation (deduped by occurrence)
      handle.pushFeedback({ kind: "headshot", damage: 84, occurrence: "shot-1" });
      handle.pushFeedback({ kind: "headshot", damage: 84, occurrence: "shot-1" });
      handle.pushFeedback({ kind: "shield_break", damage: 50, occurrence: "break-1" });
      expect(hitCues).toEqual(["headshot", "shield_break"]);

      // 60 steady frames of moving aim, ADS blend, and decaying sticky retention -> 0 vector rebuilds & 0 signal warnings
      ui.update(1 / 60);
      ui.resetDiagnostics();
      warningLines.length = 0;
      for (let f = 0; f < 60; f++) {
        step++;
        world.setField(p1, Aim, "blend", (f % 12) / 12);
        curSample.set({
          raw: { x: 640 + f * 2, y: 360 - f },
          eyePoint: { x: f * 0.2, y: 1.5, z: -12 },
          muzzleEnd: { x: f * 0.2, y: 1.5, z: -12 },
          spread: 1.4 + (f % 5) * 0.2,
          obstructed: false,
        });
        ui.update(1 / 60);
      }
      expect(ui.diagnostics.vectorRebuilds).toBe(0);
      expect(ui.diagnostics.vectorGeometryBytes).toBe(0);
      expect(ui.diagnostics.layouts).toBe(0);
      expect(warningLines.filter((l) => l.includes("consecutive frames"))).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      unmount();
    }
  });

  test("switches distinct ADS optic reticles (iron, 1x, 2x, 3x, 4x-8x scope + rangefinder) with zero Vector rebuilds", () => {
    const { world, p1 } = makeRoyaleWorld();
    const gun = world.spawn();
    world.add(gun, Weapon, { gun: "carbine", loaded: 24, optic: "none" });
    updateKit(world, p1, (kit) => {
      kit.guns[0] = gun;
      kit.active = "primary";
    });
    const { ui } = createTestUi();
    const panels = createPanelController();
    const view = makeOrthoView();
    const unmount = ui.mount(
      () =>
        createReticleOverlay({
          world,
          tables,
          actor: () => p1,
          step: () => 50,
          view: () => view,
          sample: () => ({
            raw: { x: 640, y: 360 },
            muzzleEnd: { x: 0, y: 40, z: -48 },
            spread: 1.2,
          }),
          prompts: createPrompts(),
          panels,
        }).node,
      { safeArea: false },
    );
    try {
      const vectors = collectNodes(ui.root, (n) => n.vector !== undefined);
      const vecByRgb = (rgb: number, kind?: string) =>
        vectors.find((v) => v.vector?.rgb === rgb && (!kind || v.vector?.kind === kind))!;

      // Hipfire (blend 0): all ADS optics concealed, hipfire visible
      world.set(p1, Aim, { ads: false, blend: 0, zoom: 1 });
      ui.update(1 / 60);
      expect(
        vectors.some(
          (v) => v.vector?.rgb === 0xffffff && v.vector?.kind === "path" && !v.concealed,
        ),
      ).toBe(true);
      expect(vecByRgb(0xdce8f4).concealed).toBe(true);
      expect(vecByRgb(0xff2e3a).concealed).toBe(true);
      expect(vecByRgb(0xff4438).concealed).toBe(true);
      expect(vecByRgb(0xff503c).concealed).toBe(true);
      expect(vecByRgb(0x04070c).concealed).toBe(true);

      // ADS Iron sights ("none")
      world.set(p1, Aim, { ads: true, blend: 1, zoom: 1 });
      ui.update(1 / 60);
      expect(vecByRgb(0xdce8f4).concealed).toBe(false);
      expect(vecByRgb(0xff9d3b).concealed).toBe(false);
      expect(vecByRgb(0xff2e3a).concealed).toBe(true);

      // ADS 1x HCOG ("optic-1x")
      world.setField(gun, Weapon, "optic", "optic-1x");
      ui.update(1 / 60);
      expect(vecByRgb(0xdce8f4).concealed).toBe(true);
      expect(vecByRgb(0xe8f4ff, "arc").concealed).toBe(false);
      expect(vecByRgb(0xff2e3a).concealed).toBe(false);

      // ADS 2x Bruiser ("optic-2x")
      world.setField(gun, Weapon, "optic", "optic-2x");
      ui.update(1 / 60);
      expect(vecByRgb(0xff2e3a).concealed).toBe(true);
      expect(vecByRgb(0xd8e8f8).concealed).toBe(false);
      expect(vecByRgb(0xff4438).concealed).toBe(false);

      // ADS 3x Ranger ("optic-3x")
      world.setField(gun, Weapon, "optic", "optic-3x");
      ui.update(1 / 60);
      expect(vecByRgb(0xff4438).concealed).toBe(true);
      expect(vecByRgb(0xff3830).concealed).toBe(false);
      expect(vecByRgb(0xff503c).concealed).toBe(false);

      // ADS 4x-8x Variable Sniper Scope ("optic-4x-8x") -> 4x and 8x + rangefinder!
      world.setField(gun, Weapon, "optic", "optic-4x-8x");
      world.setField(p1, Aim, "zoom", 4);
      ui.update(1 / 60); // mount variable-zoom badge once on optic equip
      ui.resetDiagnostics();
      for (let i = 0; i < 6; i++) ui.update(1 / 60);
      expect(vecByRgb(0xff503c).concealed).toBe(true);
      expect(vecByRgb(0x04070c).concealed).toBe(false);
      expect(vecByRgb(0x9ab0c4).concealed).toBe(false);
      expect(vecByRgb(0xeef6ff).concealed).toBe(false);
      expect(collectText(ui.root).join(" | ")).toContain("48 m");
      expect(collectText(ui.root).join(" | ")).toContain("SHIFT · ZOOM");

      world.setField(p1, Aim, "zoom", 8);
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("8×");
      expect(ui.diagnostics.vectorRebuilds).toBe(0);
    } finally {
      unmount();
    }
  });
  test("binds HitFeedback dynamically from lobby across rematches and never leaks concealed shield breaks", () => {
    const appWithFb = buildTestApp(
      createApp({ maxEntities: 512 })
        .use(transform3D())
        .component(...royaleLayout.components)
        .event(...royaleLayout.events, HitFeedback),
    );
    const fbWorld = appWithFb.world;
    const { ui } = createTestUi();
    const panels = createPanelController();
    const view = makeOrthoView();
    let activeActor: EntityId = NULL_ENTITY;
    const cues: string[] = [];

    let nextEmit: (() => void) | undefined;
    appWithFb.registerStepHook("test.emit", () => {
      nextEmit?.();
      nextEmit = undefined;
    });

    const unmount = ui.mount(
      () =>
        createReticleOverlay({
          app: appWithFb,
          world: fbWorld,
          tables,
          actor: () => activeActor,
          step: () => 10,
          view: () => view,
          sample: () => ({ raw: { x: 640, y: 360 }, spread: 1 }),
          prompts: createPrompts(),
          panels,
          cues: { onHitCue: (kind, occ) => cues.push(`${kind}:${occ}`) },
        }).node,
      { safeArea: false },
    );

    try {
      // Mounted while in lobby (activeActor === NULL_ENTITY) -> spawn Match 1 actor (actorId 101)
      const m1Actor = fbWorld.spawn();
      fbWorld.add(m1Actor, Member, { actor: 101 });
      fbWorld.add(m1Actor, Aim);
      activeActor = m1Actor;

      // Blind/concealed Damage with shieldBroken: true and NO HitFeedback must NOT leak shield_break
      nextEmit = () => {
        Object.assign(fbWorld.events.alloc(Damage), {
          match: 1,
          actor: 101,
          life: 1,
          generation: 1,
          sequence: 10,
          victim: 201,
          victimLife: 1,
          pellet: 0,
          shield: 50,
          shieldBroken: true,
          levels: [],
        });
      };
      appWithFb.step();
      appWithFb.frame(0);
      expect(cues).toHaveLength(0);

      // Disclosed shot: Damage (shieldBroken) + HitFeedback -> emits both headshot & shield_break
      nextEmit = () => {
        Object.assign(fbWorld.events.alloc(Damage), {
          match: 1,
          actor: 101,
          life: 1,
          generation: 1,
          sequence: 11,
          victim: 201,
          victimLife: 1,
          pellet: 0,
          shield: 50,
          shieldBroken: true,
          levels: [],
        });
        Object.assign(fbWorld.events.alloc(HitFeedback), {
          match: 1,
          actor: 101,
          generation: 1,
          sequence: 11,
          target: 201,
          targetLife: 1,
          damage: 84,
          color: "gold",
          cue: "headshot",
        });
      };
      appWithFb.step();
      appWithFb.frame(0);
      expect(cues.some((c) => c.startsWith("headshot:"))).toBe(true);
      expect(cues.some((c) => c.startsWith("shield_break:"))).toBe(true);

      // Match 2 swaps to a new actor entity (actorId 305) -> dynamic binding receives HitFeedback!
      cues.length = 0;
      const m2Actor = fbWorld.spawn();
      fbWorld.add(m2Actor, Member, { actor: 305 });
      fbWorld.add(m2Actor, Aim);
      activeActor = m2Actor;
      nextEmit = () => {
        Object.assign(fbWorld.events.alloc(HitFeedback), {
          match: 2,
          actor: 305,
          generation: 1,
          sequence: 1,
          target: 401,
          targetLife: 1,
          damage: 22,
          color: "normal",
          cue: "hit",
        });
      };
      appWithFb.step();
      appWithFb.frame(0);
      expect(cues).toHaveLength(1);
      expect(cues[0]).toContain("hit:");
    } finally {
      unmount();
    }
  });
});

describe("Task 8.3 & 8.5: recovery ring, live teammate spectating, Death Recap & post-match summaries", () => {
  test("360-step recovery ring, live Duos spectating across recap toggle & restore, and paged Death Recap", () => {
    const { world, matchEntity, p1, p2 } = makeRoyaleWorld();
    const gun1 = world.spawn();
    world.add(gun1, Weapon, { gun: "sentry", loaded: 18 });
    const gun2 = world.spawn();
    world.add(gun2, Weapon, { gun: "breacher", loaded: 4 });
    updateKit(world, p2, (kit) => {
      kit.guns[0] = gun1;
      kit.guns[1] = gun2;
      kit.active = "primary";
      kit.items[0] = "heavy";
      kit.quantities[0] = 60;
      kit.items[1] = "shells";
      kit.quantities[1] = 16;
    });
    const p2Evo = world.getField(p2, Inventory, "evo");
    world.set(p2Evo, Shield, { item: "evo-3", charge: 90 });
    world.set(matchEntity, Ring, { phase: "waiting", round: 2, until: 1200 });

    // Local player p1 is eliminated -> becomes observer watching p2
    world.set(p1, Life, { phase: "eliminated", life: 1, health: 0 });
    world.setField(p1, Member, "controller", "observer");

    // Seed per-life damage recap rows (incoming disclosed + undisclosed + storm + outgoing)
    const addRow = (
      other: number,
      direction: "incoming" | "outgoing",
      cause: (typeof catalog.weapons.ids)[number] | "storm",
      zone: "head" | "torso" | "none",
      hits: number,
      damage: number,
    ) => {
      const e = world.spawn();
      world.add(e, DamageRecap, {
        actor: 101,
        life: 1,
        other,
        direction,
        cause,
        zone,
        hits,
        damage,
        lastStep: 50,
      });
    };
    addRow(201, "incoming", "carbine", "head", 2, 68);
    addRow(202, "incoming", "summit-bolt", "torso", 1, 84);
    addRow(0, "incoming", "storm", "none", 3, 15);
    addRow(201, "outgoing", "sentry", "head", 1, 44);

    // Undisclosed actor 202 maps to null ("Unknown")
    const recapPage = readLocalRecap(world, 101, 1, (id) => id !== 202, 0);
    expect(recapPage.incoming).toBe(167);
    expect(recapPage.outgoing).toBe(44);
    expect(recapPage.entries.find((e) => e.cause === "summit-bolt")?.other).toBeNull();
    expect(recapPage.entries.find((e) => e.cause === "carbine")?.head).toBe(2);

    const { ui } = createTestUi();
    const panels = createPanelController();
    let step = 600;
    const progressCalls: number[] = [];
    const cancels: string[] = [];

    const unmount = ui.mount(
      () =>
        royaleSpectateRecap({
          world,
          tables,
          match: () => matchEntity,
          actor: () => p1,
          step: () => step,
          prompts: createPrompts(),
          panels,
          disclose: (id) => id !== 202,
          cues: {
            onRecoveryProgress: (_kind, active, p) => {
              if (active) progressCalls.push(p);
            },
            onRecoveryCancel: (kind) => cancels.push(kind),
          },
        }),
      { safeArea: false },
    );

    try {
      ui.update(1 / 60);
      // Verify live partner stats shown while spectating
      let texts = collectText(ui.root).join(" | ");
      expect(texts).toContain("SPECTATING");
      expect(texts).toContain("100/100");
      expect(texts).toContain("90/100");
      expect(texts).toContain("Sentry");
      expect(texts).toContain("18/20 +60");
      expect(texts).toContain("Breacher");
      expect(texts).toContain("4/5 +16");

      // Open Death Recap while partner takes damage and reloads -> live HUD stays current!
      panels.open("recap");
      world.setField(p2, Life, "health", 64);
      world.setField(gun1, Weapon, "loaded", 20);
      world.setField(p2Evo, Shield, "charge", 45);
      step = 660;
      ui.update(1 / 60);

      texts = collectText(ui.root).join(" | ");
      expect(texts).toContain("DEATH RECAP");
      expect(texts).toContain("Unknown");
      expect(texts).toContain("167");
      expect(texts).toContain("44");
      expect(texts).toContain("64/100");
      expect(texts).toContain("45/100");
      expect(texts).toContain("20/20 +60");

      // Simulate Arena snapshot/restore (reconnect) while recap is open -> live partner state stays synchronized
      const snap = world.snapshot();
      world.setField(p2, Life, "health", 12);
      world.setField(p2Evo, Shield, "charge", 0);
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("12/100");
      world.restore(snap);
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("64/100");
      expect(collectText(ui.root).join(" | ")).toContain("45/100");

      // Close Death Recap and start 360-step recovery channel on partner p2
      panels.close();
      world.set(p2, Action, {
        kind: "recovering",
        start: 660,
        completeAt: 660 + rescue.recover - 1,
      });
      ui.update(1 / 60);
      ui.resetDiagnostics();
      for (let i = 0; i < 15; i++) {
        step += 10;
        ui.update(1 / 60);
      }
      expect(progressCalls.length).toBeGreaterThan(0);
      expect(ui.diagnostics.vectorRebuilds).toBe(0);

      // Interrupt channel -> fires cancel cue
      world.setField(p2, Action, "kind", "idle");
      ui.update(1 / 60);
      expect(cancels).toEqual(["recovering"]);

      // Partner finishes respawn -> local player returns to life 2 ("alive", "human") -> spectator HUD closes automatically
      panels.open("recap");
      world.set(p1, Life, { phase: "alive", life: 2, health: 50 });
      world.setField(p1, Member, "controller", "human");
      ui.update(1 / 60);
      expect(sampleSpectateState(world, tables, matchEntity, p1, step).spectating).toBe(false);
      expect(panels.panel()).toBe("play");
    } finally {
      unmount();
    }
  });

  test("renders Squad Eliminated and Champion summaries with both Duos members' stats, pending settlement & one-click actions", () => {
    const { world, matchEntity, squadA, p1, p2 } = makeRoyaleWorld();
    world.set(p1, Member, { kills: 4, knocks: 5, assists: 2, damage: 780, survivalSteps: 9000 });
    world.set(p2, Member, { kills: 3, knocks: 4, assists: 3, damage: 640, survivalSteps: 8400 });
    world.set(squadA, Squad, { status: "champion", placement: 1, settledAt: 9000 });

    const fromWorld = sampleSummaryFromWorld(world, matchEntity, p1, (id) => (id === 102 ? 2 : 0))!;
    expect(fromWorld.status).toBe("champion");
    expect(fromWorld.placement).toBe(1);
    expect(fromWorld.members).toHaveLength(2);
    expect(fromWorld.members[1]?.revives).toBe(2);

    const extSummary = signal<RoyaleSummaryView | undefined>({
      ...fromWorld,
      settlement: "pending",
    });
    const { ui } = createTestUi();
    let playAgainCount = 0;
    let lobbyCount = 0;
    const unmount = ui.mount(
      () =>
        royaleSummaryOverlay({
          world,
          match: () => matchEntity,
          actor: () => p1,
          prompts: createPrompts(),
          summary: () => extSummary(),
          commands: {
            playAgain: () => {
              playAgainCount++;
            },
            returnToLobby: () => {
              lobbyCount++;
            },
          },
        }),
      { safeArea: false },
    );

    try {
      ui.update(1 / 60);
      let texts = collectText(ui.root).join(" | ");
      expect(texts).toContain("CHAMPION");
      expect(texts).toContain("#1");
      expect(texts).toContain("780");
      expect(texts).toContain("640");
      expect(texts).toContain("Syncing match result...");

      // Confirm settlement -> pending indicator disappears
      extSummary.set({ ...fromWorld, settlement: "confirmed" });
      ui.update(1 / 60);
      texts = collectText(ui.root).join(" | ");
      expect(texts).not.toContain("Syncing match result...");

      // One-click Play Again fires exactly once in Match 1, then resets and works again in Match 2 (P0-5)
      const playAgainBtn = collectNodes(ui.root, (n) => n.label === "Play Again")[0]!;
      playAgainBtn.on.onPress?.();
      playAgainBtn.on.onPress?.();
      expect(playAgainCount).toBe(1);
      expect(lobbyCount).toBe(0);

      extSummary.set({ ...fromWorld, match: 8, settlement: "confirmed" });
      ui.update(1 / 60);
      const match2PlayAgain = collectNodes(ui.root, (n) => n.label === "Play Again")[0]!;
      expect(match2PlayAgain.disabled).toBe(false);
      match2PlayAgain.on.onPress?.();
      expect(playAgainCount).toBe(2);
    } finally {
      unmount();
    }

    // Separate mount for Squad Eliminated -> Return to Lobby & Death Recap button
    const { ui: ui2 } = createTestUi();
    let recapOpened = false;
    let lobby2 = 0;
    const unmount2 = ui2.mount(
      () =>
        royaleSummaryOverlay({
          world,
          match: () => matchEntity,
          actor: () => p1,
          prompts: createPrompts(),
          summary: () => ({ ...fromWorld, status: "eliminated", placement: 5 }),
          onOpenRecap: () => {
            recapOpened = true;
          },
          commands: {
            returnToLobby: () => {
              lobby2++;
            },
          },
        }),
      { safeArea: false },
    );
    try {
      ui2.update(1 / 60);
      expect(collectText(ui2.root).join(" | ")).toContain("SQUAD ELIMINATED");
      expect(collectText(ui2.root).join(" | ")).toContain("#5");
      collectNodes(ui2.root, (n) => n.label === "Death Recap")[0]?.on.onPress?.();
      expect(recapOpened).toBe(true);
      collectNodes(ui2.root, (n) => n.label === "Return to Lobby")[0]?.on.onPress?.();
      expect(lobby2).toBe(1);
    } finally {
      unmount2();
    }
  });
});

describe("Task 8.7: Royale tactical map, minimap, storm rings, carrier path & cue hooks", () => {
  test("shares one simulation sample across carrier, skydive, combat & spectator modes with zero churn", () => {
    const { app, world, matchEntity, p1, p2 } = makeRoyaleWorld();
    boardCarrier(world, matchEntity, tables, 0);
    const storm = createStorm(game.app, world, matchEntity, () => true);

    // Carrier mode sample
    const carrierSample = sampleTacticalMap(world, tables, matchEntity, p1, 240);
    expect(carrierSample.mode).toBe("carrier");
    expect(carrierSample.carrier.active).toBe(true);
    expect(carrierSample.carrier.progress).toBeGreaterThan(0);

    // Transition to active combat & advance storm
    world.set(matchEntity, Match, { phase: "active", phaseStart: 0 });
    world.setField(p1, Motion, "phase", "walking");
    world.setField(p2, Motion, "phase", "walking");
    world.set(p1, Transform3D, { x: 220, y: 0, z: 220 });
    world.set(p2, Transform3D, { x: 40, y: 0, z: -20 });
    storm.advance(0);

    const combatSample = sampleTacticalMap(world, tables, matchEntity, p1, 0);
    expect(combatSample.mode).toBe("combat");
    expect(combatSample.safeBearing.outsideNext).toBe(true);
    expect(combatSample.safeBearing.distanceToSafe).toBeGreaterThan(0);
    expect(combatSample.squadMarkers).toHaveLength(2);

    // Mount minimap + full 512 m tactical map and verify storm wall/hum/warning cues + 0 rebuilds
    const { ui } = createTestUi();
    const panels = createPanelController();
    let step = 780; // 180 steps = 3s before round 1 wait ends (960)
    const warnings: string[] = [];
    let wallUpdates = 0;
    let humUpdates = 0;

    const warningLines: string[] = [];
    // oxlint-disable-next-line no-console
    const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warningLines.push(args.map(String).join(" "));
    });

    const unmount = ui.mount(
      () =>
        royaleTacticalMap({
          app,
          world,
          tables,
          match: () => matchEntity,
          actor: () => p1,
          step: () => step,
          prompts: createPrompts(),
          panels,
          cues: {
            onStormWarning: (r, sec) => warnings.push(`${r}:${sec}`),
            onStormWall: () => {
              wallUpdates++;
            },
            onStormHum: () => {
              humUpdates++;
            },
          },
        }),
      { safeArea: false },
    );

    try {
      // Trigger 3, 2, 1 second warnings before Round 1 close
      for (const s of [780, 840, 900]) {
        step = s;
        storm.advance(step);
        ui.update(1 / 60);
      }
      expect(warnings).toEqual(["1:3", "1:2", "1:1"]);
      expect(wallUpdates).toBeGreaterThan(0);
      expect(humUpdates).toBeGreaterThan(0);

      // Open full 512 m tactical map -> verify all 10 named POIs from sites table render
      panels.open("map");
      ui.update(1 / 60);
      const mapTexts = collectText(ui.root);
      for (const site of tables.all(catalog.sites)) {
        expect(mapTexts).toContain(site.en);
      }

      // Close full map & run 60 frames of active closing storm + player movement -> 0 vector rebuilds & 0 signal warnings
      panels.close();
      ui.update(1 / 60);
      ui.resetDiagnostics();
      warningLines.length = 0;
      for (let f = 0; f < 60; f++) {
        step = 960 + f * 5;
        storm.advance(step);
        world.set(p1, Transform3D, { x: 220 - f * 1.5, y: 0, z: 220 - f });
        ui.update(1 / 60);
      }
      expect(ui.diagnostics.vectorRebuilds).toBe(0);
      expect(ui.diagnostics.vectorGeometryBytes).toBe(0);
      expect(ui.diagnostics.layouts).toBe(0);
      expect(warningLines.filter((l) => l.includes("consecutive frames"))).toHaveLength(0);

      // Spectator mode follows surviving partner p2
      world.set(p1, Life, { phase: "eliminated", health: 0 });
      world.setField(p1, Member, "controller", "observer");
      const specSample = sampleTacticalMap(world, tables, matchEntity, p1, step);
      expect(specSample.mode).toBe("spectator");
      expect(specSample.observedEntity).toBe(p2);
      expect(specSample.observedX).toBe(40);
      expect(specSample.observedZ).toBe(-20);

      // Match 2 (new Match.id) re-emits 3-2-1 storm warnings cleanly (P1-6)
      warnings.length = 0;
      world.setField(matchEntity, Match, "id", 8);
      world.set(matchEntity, Ring, { phase: "waiting", round: 1, until: 960 });
      for (const s of [780, 840, 900]) {
        step = s;
        ui.update(1 / 60);
      }
      expect(warnings).toEqual(["1:3", "1:2", "1:1"]);

      // P1-1 regression: same `step` + Arena `world.restore(snap)` refreshes royaleTacticalMap even if `ui.frameSeq` stays constant (production builds)
      world.set(p1, Life, { phase: "alive", health: 100 });
      world.setField(p1, Member, "controller", "human");
      world.set(p1, Transform3D, { x: 0, y: 40, z: 0 });
      world.set(matchEntity, Ring, {
        phase: "waiting",
        round: 1,
        centerX: 0,
        centerZ: 0,
        radius: 205,
        until: 960,
      });
      ui.update(1 / 60);
      const snapSafe = world.snapshot();
      // Move outside storm at identical step -> exposed ("IN STORM")
      world.set(p1, Transform3D, { x: 250, y: 40, z: 250 });
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("IN STORM");
      // Restore snapshot at the exact same `step` -> immediately refreshes back out of "IN STORM"
      world.restore(snapSafe);
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).not.toContain("IN STORM");
    } finally {
      warnSpy.mockRestore();
      unmount();
    }
  });

  test("suppresses preview ring before forecast (round === 0)", () => {
    const { world, matchEntity, p1 } = makeRoyaleWorld();
    const preForecast = sampleTacticalMap(world, tables, matchEntity, p1, 0);
    expect(preForecast.currentRing.round).toBe(0);
    expect(preForecast.previewRing.radius).toBe(0);
    expect(preForecast.safeBearing.outsideNext).toBe(false);
  });

  test("createRoyaleHud supports standing rescuer ring, Squad Eliminated -> Death Recap flow, and >32-row recap paging", () => {
    const { world, matchEntity, squadA, p1, p2 } = makeRoyaleWorld();
    const { ui } = createTestUi();
    const view = makeOrthoView();
    const step = 100;
    let hud!: ReturnType<typeof createRoyaleHud>;

    // Seed 35 rows for Life 1 and 1 row for Life 2 on p1 (actor 101)
    for (let i = 0; i < 35; i++) {
      const e = world.spawn();
      world.add(e, DamageRecap, {
        actor: 101,
        life: 1,
        other: 300 + i,
        direction: "incoming",
        cause: "carbine",
        zone: "torso",
        hits: 1,
        damage: 10 + i,
        lastStep: 50,
      });
    }
    const life2Row = world.spawn();
    world.add(life2Row, DamageRecap, {
      actor: 101,
      life: 2,
      other: 401,
      direction: "outgoing",
      cause: "summit-bolt",
      zone: "head",
      hits: 1,
      damage: 84,
      lastStep: 90,
    });

    const requestedPages: string[] = [];
    const unmount = ui.mount(
      () => {
        hud = createRoyaleHud({
          world,
          tables,
          match: () => matchEntity,
          actor: () => p1,
          step: () => step,
          view: () => view,
          aimSample: () => ({ raw: { x: 640, y: 360 }, spread: 2 }),
          prompts: createPrompts(),
          commands: {
            requestRecapPage: (life, offset) => requestedPages.push(`${life}:${offset}`),
          },
        });
        return hud.children;
      },
      { safeArea: false },
    );
    try {
      // P0-3: Standing rescuer p1 reviving downed partner p2 sees their own 300-step progress ring!
      world.setField(p2, Life, "phase", "downed");
      world.set(p1, Action, { kind: "reviving", start: 100, completeAt: 399 });
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("REVIVING PARTNER (5s)");

      // P0-4 & P1-5: Squad wiped -> Summary auto-captures panels, clicking DEATH RECAP opens Recap cleanly
      // without auto-closing, supports life switching + >32 paging (P0-2), and Close returns to Summary!
      world.set(p1, Action, { kind: "idle", start: 0, completeAt: 0 });
      world.set(p1, Life, { phase: "eliminated", life: 2, health: 0 });
      world.set(p2, Life, { phase: "eliminated", life: 1, health: 0 });
      world.set(squadA, Squad, { status: "eliminated", placement: 4, settledAt: 120 });
      ui.update(1 / 60);
      expect(hud.panels.panel()).toBe("summary");
      expect(collectText(ui.root).join(" | ")).toContain("SQUAD ELIMINATED");

      const recapBtn = collectNodes(ui.root, (n) => n.label === "Death Recap")[0]!;
      recapBtn.on.onPress?.();
      ui.update(1 / 60);
      ui.update(1 / 60); // Second frame verifies Recap does NOT auto-close when squad is eliminated!
      expect(requestedPages).toContain("2:0");
      expect(hud.panels.panel()).toBe("recap");
      expect(collectText(ui.root).join(" | ")).toContain("DEATH RECAP");
      expect(collectText(ui.root).join(" | ")).toContain("Operator #401");
      expect(collectText(ui.root).join(" | ")).not.toContain("SQUAD ELIMINATED");

      // Switch to Life #1 (35 rows) and paginate to Page 2 (33-35 / 35)
      collectNodes(ui.root, (n) => n.label === "Previous Life")[0]!.on.onPress?.();
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("1–32 / 35");
      expect(collectText(ui.root).join(" | ")).toContain("Operator #300");
      collectNodes(ui.root, (n) => n.label === "Next Page")[0]!.on.onPress?.();
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("33–35 / 35");
      expect(collectText(ui.root).join(" | ")).toContain("Operator #334");

      // Close Death Recap -> returns cleanly to Squad Eliminated summary!
      collectNodes(ui.root, (n) => n.label === "Close Death Recap")[0]!.on.onPress?.();
      ui.update(1 / 60);
      expect(hud.panels.panel()).toBe("summary");
      expect(collectText(ui.root).join(" | ")).toContain("SQUAD ELIMINATED");
    } finally {
      unmount();
    }
  });
});

// Standalone recoveryRing regression: repeated channels don't crash (P0-1) & 30 Hz hitch past completeAt doesn't false-cancel (P1-6)
test("royaleRecoveryRing supports repeated channels without crash and does not false-cancel past completeAt", () => {
  const { world, p1 } = makeRoyaleWorld();
  const { ui } = createTestUi();
  let step = 200;
  const cancels: string[] = [];
  world.set(p1, Action, { kind: "reviving", start: 200, completeAt: 200 + rescue.revive - 1 });
  const unmount = ui.mount(
    () =>
      royaleRecoveryRing({
        world,
        actor: () => p1,
        step: () => step,
        prompts: createPrompts(),
        cues: { onRecoveryCancel: (k) => cancels.push(k) },
      }),
    { safeArea: false },
  );
  try {
    ui.update(1 / 60);
    expect(collectText(ui.root).join(" | ")).toContain("REVIVING PARTNER (5s)");
    // 30 Hz hitch skips straight past completeAt as action completes -> must NOT emit onRecoveryCancel
    step = 200 + rescue.revive + 1;
    world.set(p1, Action, { kind: "idle", start: 0, completeAt: 0 });
    ui.update(1 / 60);
    expect(cancels).toEqual([]);

    // Second recovery channel (recovering) mounts cleanly without Vector-already-in-Box crash (P0-1)
    step = 600;
    world.set(p1, Action, { kind: "recovering", start: 600, completeAt: 600 + rescue.recover - 1 });
    ui.update(1 / 60);
    expect(collectText(ui.root).join(" | ")).toContain("RECOVERING PARTNER (6s)");
  } finally {
    unmount();
  }
});

test("Apex combat HUD renders segmented Evo colors, gear tiers, Duos partner, weapons, ordnance & telemetry with zero steady-frame churn", () => {
  const { world, matchEntity, p1, p2 } = makeRoyaleWorld();
  expect(evoShieldColor(1)).toBe("#d9e4ec");
  expect(evoShieldColor(2)).toBe("#4da6ff");
  expect(evoShieldColor(3)).toBe("#b66bff");
  expect(evoShieldColor(4)).toBe("#ff4d4d");

  const gun1 = world.spawn();
  world.add(gun1, Weapon, { gun: "carbine", loaded: 20, optic: "optic-2x" });
  const gun2 = world.spawn();
  world.add(gun2, Weapon, { gun: "breacher", loaded: 5, optic: "optic-1x" });
  updateKit(world, p1, (kit) => {
    kit.guns[0] = gun1;
    kit.guns[1] = gun2;
    kit.active = "primary";
    kit.helmet = "helmet-3";
    kit.backpack = "pack-2";
    kit.items[0] = "light";
    kit.quantities[0] = 90;
    kit.items[1] = "shells";
    kit.quantities[1] = 16;
    kit.items[2] = "frag";
    kit.quantities[2] = 2;
  });
  world.set(world.getField(p1, Inventory, "evo"), Shield, { item: "evo-3", charge: 85 });
  world.setField(p1, Member, "kills", 4);
  world.setField(p2, Life, "phase", "downed");
  world.setField(p2, Life, "bleedOutAt", 2500);
  world.set(matchEntity, Ring, { phase: "waiting", round: 2, until: 1600, radius: 140 });

  const snap = sampleCombatHud(world, tables, matchEntity, p1, 100);
  expect(snap.visible).toBe(true);
  expect(snap.evoLevel).toBe(3);
  expect(snap.evoCharge).toBe(85);
  expect(snap.helmetLevel).toBe(3);
  expect(snap.backpackLevel).toBe(2);
  expect(snap.kills).toBe(4);
  expect(snap.weapons[0]).toMatchObject({
    name: "Relay",
    loaded: 20,
    reserve: 90,
    opticBadge: "2×",
  });
  expect(snap.weapons[1]).toMatchObject({
    name: "Breacher",
    loaded: 5,
    reserve: 16,
    opticBadge: "1×",
  });
  expect(snap.ordnanceId).toBe("frag");
  expect(snap.ordnanceCount).toBe(2);
  expect(snap.teammate?.phase).toBe("downed");

  const { ui, uiApp } = createTestUi();
  const panels = createPanelController();
  const drawn: string[] = [];
  const activeSlotOverride = signal<"primary" | "secondary" | "holstered" | undefined>(undefined);
  const unmount = ui.mount(
    () =>
      royaleCombatHud({
        app: game.app,
        world,
        tables,
        match: () => matchEntity,
        actor: () => p1,
        step: () => 100,
        prompts: createPrompts(),
        panels,
        activeSlotOverride,
        commands: { drawWeapon: (slot) => drawn.push(slot) },
      }),
    { safeArea: false },
  );
  try {
    ui.update(1 / 60);
    const texts = collectText(ui.root).join(" | ");
    expect(texts).toContain("ALIVE");
    expect(texts).toContain("SQUADS");
    expect(texts).toContain("KILLS");
    expect(texts).toContain("DMG");
    expect(texts).not.toContain("--");
    expect(texts).not.toContain("H3");
    expect(texts).not.toContain("B2");
    expect(texts).toContain("Relay");
    expect(texts).toContain("Breacher");
    expect(texts).toContain("FRAG");
    expect(texts).toContain("DOWNED");
    expect(texts).not.toContain("E Interact · Q Shoulder");
    expect(texts).not.toContain("[G]");
    expect(texts).not.toContain("[1]");
    expect(texts).toContain("N");
    expect(texts).toContain("000");

    // Authored portraits, gear icons, and weapon icons are bound via UI texture service
    const imageTextures = new Set(
      collectNodes(ui.root, (n) => n.image !== undefined).map((n) => n.image!.texture),
    );
    const tex = (path: Parameters<typeof ui.services.texture>[0]) =>
      uiApp.get(UiApi).services.texture(path);
    expect(imageTextures.has(tex("legend-ranger.png"))).toBe(true);
    expect(imageTextures.has(tex("ui-icon-armor.png"))).toBe(true);
    expect(imageTextures.has(tex("ui-icon-helmet.png"))).toBe(true);
    expect(imageTextures.has(tex("ui-icon-backpack.png"))).toBe(true);
    expect(imageTextures.has(tex("ui-icon-rifle.png"))).toBe(true);
    expect(imageTextures.has(tex("ui-icon-shotgun.png"))).toBe(true);
    expect(imageTextures.has(tex("ui-icon-ordnance.png"))).toBe(true);

    // Click secondary weapon card -> invokes drawWeapon("secondary")
    collectNodes(ui.root, (n) => n.label === "secondary: Breacher")[0]!.on.onPress?.();
    expect(drawn).toEqual(["secondary"]);

    // Optimistic holster / weapon-slot override responds immediately
    activeSlotOverride.set("holstered");
    ui.update(1 / 60);
    expect(collectText(ui.root).join(" | ")).toContain("HOLSTERED");
    activeSlotOverride.set(undefined);

    // Holster indicator appears when holstered in world state
    world.setField(p1, Inventory, "active", "holstered");
    ui.update(1 / 60);
    expect(collectText(ui.root).join(" | ")).toContain("HOLSTERED");

    // Steady-state frames incur 0 layouts & 0 vector rebuilds
    ui.resetDiagnostics();
    for (let i = 0; i < 30; i++) ui.update(1 / 60);
    expect(ui.diagnostics.layouts).toBe(0);
    expect(ui.diagnostics.vectorRebuilds).toBe(0);

    // Skydive mode displays ALT (m), SPD (m/s), and Apex AIM + W · GLIDE / DIVE prompt with zero steady rebuilds/layouts
    world.set(p1, Transform3D, { x: 0, y: 165, z: 0 });
    world.set(p1, Motion, { phase: "descending", pitch: 16384, travelX: 18, travelZ: -18 });
    ui.update(1 / 60);
    const skyTexts = collectText(ui.root).join(" | ");
    expect(skyTexts).toContain("ALT");
    expect(skyTexts).toContain("165m");
    expect(skyTexts).toContain("SPD");
    expect(skyTexts).toContain("m/s");
    expect(skyTexts).toContain("AIM + W");
    expect(skyTexts).toContain("GLIDE / DIVE");
    expect(skyTexts).toContain("A/D");
    expect(skyTexts).toContain("BANK");
    expect(skyTexts).not.toContain("WASD · STEER");

    ui.resetDiagnostics();
    for (let f = 0; f < 20; f++) {
      world.setField(p1, Transform3D, "y", 165 - f * 2);
      ui.update(1 / 60);
    }
    expect(ui.diagnostics.layouts).toBe(0);
    expect(ui.diagnostics.vectorRebuilds).toBe(0);
    expect(collectText(ui.root).join(" | ")).toContain("127m");

    // Landing on ground conceals skydive gauges and prompt cleanly
    world.setField(p1, Motion, "phase", "walking");
    ui.update(1 / 60);
    const groundTexts = collectText(ui.root).join(" | ");
    expect(groundTexts).not.toContain("GLIDE / DIVE");
    expect(groundTexts).not.toContain("ALT");
  } finally {
    unmount();
  }
});

describe("M6 Apex Lobby, Legend Select, Champion Intro, Killfeed, Ping & Responsive Bounds", () => {
  test("defines 4 distinct Legends with authored portraits and voxel skins", () => {
    expect(LEGENDS).toHaveLength(4);
    expect(LEGENDS.map((l) => l.id)).toEqual(["ranger", "warden", "kestrel", "bastion"]);
    for (const legend of LEGENDS) {
      expect(legend.portrait).toBe(`legend-${legend.id}.png`);
      expect(legend.model).toBe(`${legend.id}.voxel`);
    }
    selectLegend("kestrel");
    expect(selectedLegend()).toBe("kestrel");
    expect(legendById(selectedLegend()).name).toBe("KESTREL");
    selectLegend("ranger");
  });

  test("interactive Legend Select switches selection and confirms lock-in", () => {
    const { ui } = createTestUi();
    let lockedId = "";
    const unmount = ui.mount(
      () =>
        royaleLegendSelect({
          prompts: createPrompts(),
          mode: "deploy",
          selectedModeLabel: () => "Duos",
          countdownSec: () => 8,
          onLockIn: (legend) => {
            lockedId = legend.id;
          },
        }),
      { safeArea: false },
    );
    try {
      ui.update(1 / 60);
      ui.focus.byId("legend-card-kestrel")!.on.onPress?.();
      ui.update(1 / 60);
      expect(collectText(ui.root).join(" | ")).toContain("KESTREL");
      collectNodes(ui.root, (n) => n.label === "Lock In")[0]!.on.onPress?.();
      expect(lockedId).toBe("kestrel");
      expect(selectedLegend()).toBe("kestrel");
    } finally {
      selectLegend("ranger");
      unmount();
    }
  });

  test("Champion Intro banner renders crest, portrait & stats non-blocking", () => {
    const { ui } = createTestUi();
    const intro = resolveChampionIntro(42, "bastion", "Hydro Basin", true);
    const unmount = ui.mount(
      () =>
        royaleChampionIntro({
          prompts: createPrompts(),
          data: () => intro,
        }),
      { safeArea: false },
    );
    try {
      ui.update(1 / 60);
      const texts = collectText(ui.root).join(" | ");
      expect(texts).toContain("INTRODUCING YOUR CHAMPION");
      expect(texts).toContain("Hydro Basin");
      const imageTextures = new Set(
        collectNodes(ui.root, (n) => n.image !== undefined).map((n) => n.image!.texture),
      );
      expect(imageTextures.has(ui.services.texture(CHAMPION_CREST_TEXTURE))).toBe(true);
      expect(imageTextures.has(ui.services.texture(intro.legend.portrait))).toBe(true);

      // Gate 2A 1280x720 bounds check: header, 3 split banners, and 500 XP footer fit cleanly without overlap
      for (let i = 0; i < 20; i++) ui.update(1 / 60);
      const tree = ui.inspect();
      const findInspect = (
        node: ReturnType<typeof ui.inspect>,
        pred: (n: ReturnType<typeof ui.inspect>) => boolean,
        out: ReturnType<typeof ui.inspect>[] = [],
      ) => {
        if (pred(node)) out.push(node);
        for (const c of node.children) findInspect(c, pred, out);
        return out;
      };
      const headerNode = findInspect(tree, (n) => n.text === "CHAMPION SQUAD")[0]!;
      const xpNode = findInspect(tree, (n) => n.text === "500 XP")[0]!;
      const bonusNode = findInspect(tree, (n) => n.text === "CHAMPION SLAYER BONUS")[0]!;
      const banners = findInspect(
        tree,
        (n) => Math.abs(n.rect.width - 284) < 2 && Math.abs(n.rect.height - 356) < 2,
      );
      expect(banners).toHaveLength(3);
      for (const b of banners) {
        expect(b.rect.y).toBeGreaterThanOrEqual(headerNode.rect.y + headerNode.rect.height - 0.5);
        expect(b.rect.y + b.rect.height).toBeLessThanOrEqual(xpNode.rect.y + 0.5);
        expect(b.rect.y).toBeGreaterThanOrEqual(0);
        expect(b.rect.y + b.rect.height).toBeLessThanOrEqual(720);
      }
      expect(xpNode.rect.y).toBeGreaterThanOrEqual(0);
      expect(bonusNode.rect.y + bonusNode.rect.height).toBeLessThanOrEqual(720);
    } finally {
      unmount();
    }
  });

  test("combat HUD killfeed logs Outcome knocks, reticles mark 3D ping & directional incoming damage", () => {
    const appWithEvents = buildTestApp(
      createApp({ maxEntities: 512 })
        .use(transform3D())
        .component(...royaleLayout.components)
        .event(...royaleLayout.events, HitFeedback, Outcome),
    );
    const w = appWithEvents.world;
    const m = w.spawn();
    w.add(m, Match, { id: 11, seed: 7, mode: "duos", phase: "active", phaseStart: 0 });
    w.add(m, Deployment, { route: "pending", hotZone: "basin" });
    w.add(m, Ring);
    const sq = w.spawn();
    w.add(sq, Squad, { match: m, id: 1, status: "competing" });
    const self = w.spawn();
    addTransform3D(w, self, { x: 0, y: 1, z: 0 });
    w.add(self, Member, { actor: 101, slot: 0, squad: sq, controller: "human", generation: 1 });
    w.add(self, Life, { phase: "alive", life: 1, health: 100 });
    w.add(self, Motion, { phase: "walking", yaw: 0 });
    w.add(self, Action);
    w.add(self, Aim);
    w.add(self, Inventory, { active: "primary" });

    let queuedEvent: (() => void) | undefined;
    appWithEvents.registerStepHook("test.events", () => {
      queuedEvent?.();
      queuedEvent = undefined;
    });

    const { ui } = createTestUi();
    const panels = createPanelController();
    const view = makeOrthoView();
    const pingSig = signal({
      id: 1,
      x: 4,
      y: 1,
      z: -6,
      label: "PING",
      createdAt: 1,
    });
    const unmount = ui.mount(
      () =>
        createRoyaleHud({
          app: appWithEvents,
          world: w,
          tables,
          match: () => m,
          actor: () => self,
          step: () => 50,
          view: () => view,
          aimSample: () => ({
            raw: { x: 640, y: 360 },
            muzzleEnd: { x: 0, y: 41, z: -15 },
            spread: 1.8,
          }),
          prompts: createPrompts(),
          panels,
          commands: {},
          localPing: pingSig,
        }).children,
      { safeArea: false },
    );
    try {
      ui.update(1 / 60);
      queuedEvent = () => {
        Object.assign(w.events.alloc(Outcome), {
          match: 11,
          step: 50,
          actor: 101,
          life: 1,
          generation: 1,
          sequence: 1,
          kind: "knock",
          target: 205,
          weapon: "carbine",
        });
        Object.assign(w.events.alloc(Damage), {
          match: 11,
          step: 50,
          actor: 205,
          life: 1,
          generation: 1,
          sequence: 1,
          victim: 101,
          victimLife: 1,
          pellet: 0,
          health: 24,
          shield: 0,
          knockdown: 0,
          dirX: 0,
          dirY: 0,
          dirZ: 1,
          levels: [],
        });
      };
      appWithEvents.step();
      appWithEvents.frame(0);
      ui.update(1 / 60);

      const texts = collectText(ui.root).join(" | ");
      expect(texts).toContain(actorCallsign(101, 101));
      expect(texts).toContain("KNOCK");
      expect(texts).toContain("KNOCKED");
      expect(texts).toContain(actorCallsign(205, 101));
      expect(texts).not.toContain("#101");
      expect(texts).not.toContain("#205");
      expect(texts).toContain("PING");
      const killfeedIcons = new Set(
        collectNodes(ui.root, (n) => n.image !== undefined).map((n) => n.image!.texture),
      );
      expect(killfeedIcons.has(ui.services.texture("ui-icon-rifle.png"))).toBe(true);
      const dmgArc = collectNodes(
        ui.root,
        (n) => n.vector !== undefined && n.vector.rgb === 0xff444e,
      )[0];
      expect(dmgArc?.concealed).toBe(false);
    } finally {
      unmount();
    }
  });

  test("HUD overlays fit within 1280x720, 1920x1080 and mini-game safeArea + capsule bounds without overlap", () => {
    const viewports = [
      {
        width: 1280,
        height: 720,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
      },
      {
        width: 1920,
        height: 1080,
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        occluded: [],
      },
      {
        width: 1280,
        height: 720,
        safeArea: { top: 20, right: 12, bottom: 16, left: 12 },
        occluded: [{ x: 1120, y: 8, width: 140, height: 38 }],
      },
    ];
    for (const vp of viewports) {
      const { world, matchEntity, p1 } = makeRoyaleWorld();
      const gun = world.spawn();
      world.add(gun, Weapon, { gun: "carbine", loaded: 20, optic: "optic-2x" });
      updateKit(world, p1, (kit) => {
        kit.guns[0] = gun;
        kit.active = "primary";
        kit.items[0] = "battery";
        kit.quantities[0] = 2;
      });
      const { ui } = createTestUi(vp);
      const view = makeOrthoView();
      const unmount = ui.mount(
        () =>
          createRoyaleHud({
            world,
            tables,
            match: () => matchEntity,
            actor: () => p1,
            step: () => 40,
            view: () => view,
            aimSample: () => ({ raw: { x: vp.width / 2, y: vp.height / 2 }, spread: 1.5 }),
            prompts: createPrompts(),
            commands: {},
          }).children,
        { safeArea: false },
      );
      try {
        ui.update(1 / 60);
        const tree = ui.inspect();
        const findInspect = (
          node: ReturnType<typeof ui.inspect>,
          pred: (n: ReturnType<typeof ui.inspect>) => boolean,
          out: ReturnType<typeof ui.inspect>[] = [],
        ) => {
          if (pred(node)) out.push(node);
          for (const c of node.children) findInspect(c, pred, out);
          return out;
        };

        // Top-right telemetry stays clear of mini-game capsule
        const aliveLbl = findInspect(tree, (n) => n.text === "ALIVE")[0]!;
        expect(aliveLbl.rect.x).toBeGreaterThanOrEqual(0);
        expect(aliveLbl.rect.x + aliveLbl.rect.width).toBeLessThanOrEqual(vp.width);
        if (vp.occluded.length > 0) {
          const cap = vp.occluded[0]!;
          expect(aliveLbl.rect.y).toBeGreaterThanOrEqual(cap.y + cap.height);
        }

        // Bottom-left squad vitals & heal tile (anchorLeft 296) never collide
        const hpLbl = findInspect(tree, (n) => n.text === "RANGER")[0]!;
        const healTile = findInspect(tree, (n) => n.label?.startsWith("Quick Heal") ?? false)[0]!;
        expect(hpLbl.rect.x + hpLbl.rect.width).toBeLessThanOrEqual(healTile.rect.x);

        // Secondary/Primary weapon cards remain inside viewport bounds
        const primaryCard = findInspect(tree, (n) => n.label === "primary: Relay")[0]!;
        expect(primaryCard.rect.x + primaryCard.rect.width).toBeLessThanOrEqual(vp.width);
        expect(primaryCard.rect.y + primaryCard.rect.height).toBeLessThanOrEqual(vp.height);
      } finally {
        unmount();
      }
    }
  });
});
