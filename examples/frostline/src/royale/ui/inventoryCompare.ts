import {
  attachments,
  backpacks,
  evo,
  helmets,
  knockdown,
  weapons,
  type AttachmentsRow,
} from "@project/tables";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { detHypot } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import type { Color } from "@takten/ui";
import type { Gun, Mount } from "../attachments";
import { fittedStats } from "../handling";
import { stackLimit, type Kit } from "../inventory";
import { gridSlots, Inventory, Pickup, Shield, Weapon } from "../items";
import { Source } from "../layout";
import { RecoveryRight } from "../match";
import { crimson, ice, lime, textMuted, type Prompts } from "./shared";

export type AttachmentVerdict = "upgrade" | "downgrade" | "equal" | "manual-optic" | "incompatible";

export interface AttachmentComparison {
  readonly compatible: boolean;
  readonly mount?: Mount;
  readonly verdict: AttachmentVerdict;
  readonly currentId: Gun[Mount];
  readonly currentLevel: number;
  readonly candidateId: AttachmentsRow["id"];
  readonly candidateLevel: number;
  readonly magazineDelta: number;
  readonly intervalDelta: number;
  readonly reloadDelta: number;
  readonly adsStepsDelta: number;
  readonly strafeDeltaPct: number;
  readonly hipSpreadDeltaPct: number;
  readonly recoilDeltaPct: number;
  readonly zoomSummary?: string;
}

export interface EquipmentComparison {
  readonly kind: "backpack" | "helmet" | "evo" | "knockdown";
  readonly verdict: "upgrade" | "downgrade" | "equal" | "blocked-downgrade";
  readonly summary: string;
}

export interface NearbyLootEntry {
  readonly entity: EntityId;
  readonly source: EntityId;
  readonly slot: number;
  readonly revision: number;
  readonly item: string;
  readonly quantity: number;
  readonly instance: EntityId;
  readonly distance: number;
}

export interface ContainerSlotEntry {
  readonly source: EntityId;
  readonly slot: number | "primary" | "secondary" | "backpack" | "helmet" | "evo" | "knockdown";
  readonly revision: number;
  readonly item: string;
  readonly quantity: number;
  readonly instance: EntityId;
}

export interface InspectedContainer {
  readonly entity: EntityId;
  readonly kind: "death_box" | "container";
  readonly revision: number;
  readonly recoveryAvailable: boolean;
  readonly equipment: readonly ContainerSlotEntry[];
  readonly grid: readonly (ContainerSlotEntry | undefined)[];
}

export const MOUNTS: readonly Mount[] = ["optic", "magazine", "barrel", "stock", "bolt"];

export function mountForPart(part: AttachmentsRow): Mount {
  switch (part.socket) {
    case "laser":
    case "stabilizer":
      return "barrel";
    case "stock":
    case "bolt":
      return part.socket;
    case "light-mag":
    case "heavy-mag":
    case "sniper-mag":
      return "magazine";
    default:
      return "optic";
  }
}

/**
 * Pure attachment comparison against an equipped gun using the exact `fittedStats` / `weaponStats`
 * rules so HUD indicators always agree with simulation fitting outcomes.
 */
export function compareAttachment(
  tables: TablesApi,
  gun: Gun | undefined,
  candidateId: string,
): AttachmentComparison | undefined {
  const candidate = tables.tryGet(attachments, candidateId);
  if (!candidate) return undefined;
  const targetMount = mountForPart(candidate);
  if (!gun || gun.gun === "none") {
    return {
      compatible: false,
      mount: targetMount,
      verdict: "incompatible",
      currentId: "none",
      currentLevel: 0,
      candidateId: candidate.id,
      candidateLevel: candidate.level,
      magazineDelta: 0,
      intervalDelta: 0,
      reloadDelta: 0,
      adsStepsDelta: 0,
      strafeDeltaPct: 0,
      hipSpreadDeltaPct: 0,
      recoilDeltaPct: 0,
    };
  }
  const base = tables.get(weapons, gun.gun);
  const currentId = gun[targetMount];
  const current = currentId !== "none" ? tables.tryGet(attachments, currentId) : undefined;
  const currentLevel = current?.level ?? 0;

  if (!base.sockets.includes(candidate.socket)) {
    return {
      compatible: false,
      mount: targetMount,
      verdict: "incompatible",
      currentId,
      currentLevel,
      candidateId: candidate.id,
      candidateLevel: candidate.level,
      magazineDelta: 0,
      intervalDelta: 0,
      reloadDelta: 0,
      adsStepsDelta: 0,
      strafeDeltaPct: 0,
      hipSpreadDeltaPct: 0,
      recoilDeltaPct: 0,
    };
  }

  const before = current ? fittedStats(base, current) : base;
  const after = fittedStats(base, candidate);
  let verdict: AttachmentVerdict;
  if (candidate.level > currentLevel) {
    verdict = "upgrade";
  } else if (candidate.level < currentLevel) {
    verdict = targetMount === "optic" ? "manual-optic" : "downgrade";
  } else if (targetMount === "optic" && current && candidate.id !== current.id) {
    verdict = candidate.maxZoom > current.maxZoom ? "upgrade" : "manual-optic";
  } else {
    verdict = "equal";
  }

  const zoomSummary =
    targetMount === "optic"
      ? candidate.minZoom === candidate.maxZoom
        ? `${candidate.minZoom}×`
        : `${candidate.minZoom}×–${candidate.maxZoom}×`
      : undefined;

  return {
    compatible: true,
    mount: targetMount,
    verdict,
    currentId,
    currentLevel,
    candidateId: candidate.id,
    candidateLevel: candidate.level,
    magazineDelta: after.magazine - before.magazine,
    intervalDelta: after.interval - before.interval,
    reloadDelta: after.reload - before.reload,
    adsStepsDelta: after.adsSteps - before.adsSteps,
    strafeDeltaPct: Math.round(((after.strafe - before.strafe) / base.strafe) * 100),
    hipSpreadDeltaPct: Math.round(((after.hipSpread - before.hipSpread) / base.hipSpread) * 100),
    recoilDeltaPct: Math.round(
      ((after.verticalKick - before.verticalKick) / base.verticalKick) * 100,
    ),
    zoomSummary,
  };
}

/**
 * Evaluates a candidate loose attachment across both equipped guns (preferring the active gun
 * first, then the second gun if it yields an auto-fit upgrade or compatibility).
 */
export function bestAttachmentComparison(
  tables: TablesApi,
  guns: readonly [Gun | undefined, Gun | undefined],
  activeIndex: 0 | 1,
  candidateId: string,
): { readonly gunIndex: 0 | 1; readonly comparison: AttachmentComparison } | undefined {
  const order: readonly (0 | 1)[] = activeIndex === 1 ? [1, 0] : [0, 1];
  let fallback: { readonly gunIndex: 0 | 1; readonly comparison: AttachmentComparison } | undefined;
  for (const idx of order) {
    const cmp = compareAttachment(tables, guns[idx], candidateId);
    if (!cmp || !cmp.compatible) continue;
    if (cmp.verdict === "upgrade") return { gunIndex: idx, comparison: cmp };
    fallback ??= { gunIndex: idx, comparison: cmp };
  }
  return fallback;
}

/** Computes minimum grid cells required after compacting partial compatible stacks (matching `inventory.ts`). */
export function compactedSlotsNeeded(tables: TablesApi, kit: Kit): number {
  const totals = new Map<Exclude<Kit["items"][number], "none">, number>();
  for (let i = 0; i < kit.items.length; i++) {
    const item = kit.items[i]!;
    const qty = kit.quantities[i]!;
    if (item === "none" || qty <= 0) continue;
    totals.set(item, (totals.get(item) ?? 0) + qty);
  }
  let needed = 0;
  for (const [item, qty] of totals) {
    needed += Math.ceil(qty / stackLimit(tables, item));
  }
  return needed;
}

export function compareEquipment(
  tables: TablesApi,
  world: World,
  kit: Kit,
  item: string,
  instance: EntityId,
  prompts: Prompts,
): EquipmentComparison | undefined {
  const pack = tables.tryGet(backpacks, item);
  if (pack) {
    const current = tables.get(backpacks, kit.backpack);
    const compacted = compactedSlotsNeeded(tables, kit);
    if (pack.slots > current.slots) {
      return {
        kind: "backpack",
        verdict: "upgrade",
        summary: prompts.label(
          `+${pack.slots - current.slots} slots`,
          `+${pack.slots - current.slots} 格`,
        ),
      };
    }
    if (pack.slots < current.slots) {
      return {
        kind: "backpack",
        verdict: compacted > pack.slots ? "blocked-downgrade" : "downgrade",
        summary:
          compacted > pack.slots
            ? prompts.label(
                `Needs ${compacted - pack.slots} fewer stacks`,
                `需腾出 ${compacted - pack.slots} 格`,
              )
            : prompts.label(
                `${pack.slots - current.slots} slots`,
                `${pack.slots - current.slots} 格`,
              ),
      };
    }
    return { kind: "backpack", verdict: "equal", summary: prompts.label("Same tier", "同级背包") };
  }

  const helm = tables.tryGet(helmets, item);
  if (helm) {
    const curLevel = kit.helmet === "none" ? 0 : tables.get(helmets, kit.helmet).level;
    const curRed =
      kit.helmet === "none" ? 0 : Math.round(tables.get(helmets, kit.helmet).bonusReduction * 100);
    const nextRed = Math.round(helm.bonusReduction * 100);
    return {
      kind: "helmet",
      verdict: helm.level > curLevel ? "upgrade" : helm.level < curLevel ? "downgrade" : "equal",
      summary: prompts.label(`Head -${nextRed}% (was -${curRed}%)`, `爆头减伤 ${nextRed}%`),
    };
  }

  const armor = tables.tryGet(evo, item);
  if (armor) {
    const curEntity = kit.evo;
    const curState =
      curEntity && world.has(curEntity, Shield) ? world.get(curEntity, Shield) : undefined;
    const curRow = curState ? tables.tryGet(evo, curState.item) : undefined;
    const candState =
      instance && world.has(instance, Shield) ? world.get(instance, Shield) : undefined;
    const candCharge = candState?.charge ?? armor.hp;
    const curCharge = curState?.charge ?? 0;
    const curLevel = curRow?.level ?? 0;
    const verdict =
      armor.level > curLevel || (armor.level === curLevel && candCharge > curCharge)
        ? "upgrade"
        : armor.level < curLevel || candCharge < curCharge
          ? "downgrade"
          : "equal";
    return {
      kind: "evo",
      verdict,
      summary: `${candCharge}/${armor.hp} (${prompts.label("cur", "当前")} ${curCharge}/${curRow?.hp ?? 0})`,
    };
  }

  const kd = tables.tryGet(knockdown, item);
  if (kd) {
    const curEntity = kit.knockdown;
    const curState =
      curEntity && world.has(curEntity, Shield) ? world.get(curEntity, Shield) : undefined;
    const curRow = curState ? tables.tryGet(knockdown, curState.item) : undefined;
    const curLevel = curRow?.level ?? 0;
    return {
      kind: "knockdown",
      verdict: kd.level > curLevel ? "upgrade" : kd.level < curLevel ? "downgrade" : "equal",
      summary: `${kd.hp} HP`,
    };
  }

  return undefined;
}

/** Deterministic query of nearby ground `Pickup` entities within `range` metres of `actor`. */
export function collectNearbyPickups(world: World, actor: EntityId, range = 2): NearbyLootEntry[] {
  if (!actor || !world.isAlive(actor) || !world.has(actor, Transform3D)) return [];
  const origin = world.get(actor, Transform3D);
  const found: NearbyLootEntry[] = [];
  const query = world.query(Pickup);
  query.each((entity, pickup) => {
    if (pickup.item === "none" || pickup.quantity <= 0) return;
    const anchor = pickup.source || entity;
    if (!world.has(anchor, Transform3D)) return;
    if (world.has(anchor, Source) && world.getField(anchor, Source, "state") !== "open") return;
    const pos = world.get(anchor, Transform3D);
    const dx = pos.x - origin.x;
    const dy = pos.y - origin.y;
    const dz = pos.z - origin.z;
    const dist = detHypot(detHypot(dx, dz), dy);
    if (dist > range) return;
    found.push({
      entity,
      source: entity,
      slot: pickup.slot,
      revision: pickup.revision,
      item: pickup.item,
      quantity: pickup.quantity,
      instance: pickup.instance,
      distance: dist,
    });
  });
  found.sort((a, b) => a.distance - b.distance || a.entity - b.entity);
  return found;
}

/** Reads either a 16-slot Death Box (`Inventory` component) or a multi-slot container (`Pickup`s). */
export function inspectContainer(
  world: World,
  containerEntity: EntityId | undefined,
): InspectedContainer | undefined {
  if (!containerEntity || !world.isAlive(containerEntity)) return undefined;
  if (world.has(containerEntity, Inventory)) {
    const box = world.get(containerEntity, Inventory);
    const equipment: ContainerSlotEntry[] = [];
    const addEquip = (
      slot: "primary" | "secondary" | "backpack" | "helmet" | "evo" | "knockdown",
      item: string,
      instance: EntityId,
    ) => {
      if (item === "none") return;
      equipment.push({
        source: containerEntity,
        slot,
        revision: box.revision,
        item,
        quantity: 1,
        instance,
      });
    };
    const g0 = box.guns[0]!;
    if (g0 && world.has(g0, Weapon)) {
      addEquip("primary", world.getField(g0, Weapon, "gun"), g0);
    }
    const g1 = box.guns[1]!;
    if (g1 && world.has(g1, Weapon)) {
      addEquip("secondary", world.getField(g1, Weapon, "gun"), g1);
    }
    if (box.evo && world.has(box.evo, Shield)) {
      addEquip("evo", world.getField(box.evo, Shield, "item"), box.evo);
    }
    if (box.helmet !== "none") addEquip("helmet", box.helmet, NULL_ENTITY);
    if (box.backpack !== "none") addEquip("backpack", box.backpack, NULL_ENTITY);
    if (box.knockdown && world.has(box.knockdown, Shield)) {
      addEquip("knockdown", world.getField(box.knockdown, Shield, "item"), box.knockdown);
    }

    const grid: (ContainerSlotEntry | undefined)[] = Array.from({ length: gridSlots }, (_, i) => {
      const item = box.items[i]!;
      const quantity = box.quantities[i]!;
      if (item === "none" || quantity <= 0) return undefined;
      return {
        source: containerEntity,
        slot: i,
        revision: box.revision,
        item,
        quantity,
        instance: NULL_ENTITY,
      };
    });

    const recoveryAvailable =
      world.has(containerEntity, RecoveryRight) &&
      world.getField(containerEntity, RecoveryRight, "state") === "available";

    return {
      entity: containerEntity,
      kind: "death_box",
      revision: box.revision,
      recoveryAvailable,
      equipment,
      grid,
    };
  }

  const slots: (ContainerSlotEntry | undefined)[] = Array.from(
    { length: gridSlots },
    () => undefined,
  );
  let revision = 0;
  let any = false;
  const query = world.query(Pickup);
  query.each((entity, pickup) => {
    if (pickup.source !== containerEntity && entity !== containerEntity) return;
    if (pickup.item === "none" || pickup.quantity <= 0) return;
    any = true;
    revision = Math.max(revision, pickup.revision);
    if (pickup.slot >= 0 && pickup.slot < gridSlots) {
      slots[pickup.slot] = {
        source: entity,
        slot: pickup.slot,
        revision: pickup.revision,
        item: pickup.item,
        quantity: pickup.quantity,
        instance: pickup.instance,
      };
    }
  });
  if (!any) return undefined;
  return {
    entity: containerEntity,
    kind: "container",
    revision,
    recoveryAvailable: false,
    equipment: [],
    grid: slots,
  };
}

export function formatComparisonDelta(cmp: AttachmentComparison, prompts: Prompts): string {
  if (!cmp.compatible) return prompts.label("Incompatible", "不兼容");
  const parts: string[] = [];
  if (cmp.magazineDelta !== 0) {
    parts.push(
      `${cmp.magazineDelta > 0 ? "+" : ""}${cmp.magazineDelta} ${prompts.label("mag", "弹容")}`,
    );
  }
  if (cmp.intervalDelta !== 0) {
    parts.push(
      `${cmp.intervalDelta < 0 ? "+" : ""}${-cmp.intervalDelta} ${prompts.label("ROF", "射速")}`,
    );
  }
  if (cmp.reloadDelta !== 0) {
    parts.push(`${cmp.reloadDelta} ${prompts.label("reload", "换弹步")}`);
  }
  if (cmp.adsStepsDelta !== 0) {
    parts.push(`${cmp.adsStepsDelta} ${prompts.label("ADS", "开镜步")}`);
  }
  if (cmp.strafeDeltaPct !== 0) {
    parts.push(
      `${cmp.strafeDeltaPct > 0 ? "+" : ""}${cmp.strafeDeltaPct}% ${prompts.label("strafe", "移速")}`,
    );
  }
  if (cmp.hipSpreadDeltaPct !== 0) {
    parts.push(`${cmp.hipSpreadDeltaPct}% ${prompts.label("spread", "散布")}`);
  }
  if (cmp.recoilDeltaPct !== 0) {
    parts.push(`${cmp.recoilDeltaPct}% ${prompts.label("recoil", "后坐")}`);
  }
  if (cmp.zoomSummary) parts.push(cmp.zoomSummary);
  return parts.length > 0 ? parts.join(" · ") : prompts.label("Same stats", "属性相同");
}

export function verdictBadge(verdict: AttachmentVerdict): {
  readonly glyph: string;
  readonly color: Color;
} {
  switch (verdict) {
    case "upgrade":
      return { glyph: "▲", color: lime };
    case "downgrade":
      return { glyph: "▼", color: crimson };
    case "manual-optic":
      return { glyph: "◎", color: ice };
    case "equal":
      return { glyph: "=", color: textMuted };
    case "incompatible":
      return { glyph: "×", color: "#687b92" };
  }
}
