import { evo, healing } from "@project/tables";
import type { EntityId, World } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import {
  Box,
  Column,
  FocusScope,
  Row,
  Show,
  Text,
  Vector,
  computed,
  onCleanup,
  pollStore,
  signal,
  useUi,
  type Color,
  type Direction,
  type UiChild,
  type UiPointerEvent,
} from "@takten/ui";
import { sectorAtVector } from "@takten/ui-kit";
import { Action } from "../control";
import { capacity } from "../inventory";
import { Inventory, Shield } from "../items";
import { Life, Member, Squad } from "../match";
import {
  FULL_TURN,
  TOP_ANGLE,
  cardBg,
  gold,
  healLabel,
  healShortLabel,
  ice,
  lime,
  padButton,
  sunkenBg,
  textMuted,
  textPrimary,
  type HealId,
  type PanelController,
  type Prompts,
  type RoyaleUiCommands,
} from "./shared";

export const HEAL_ORDER: readonly HealId[] = [
  "syringe",
  "medkit",
  "cell",
  "battery",
  "phoenix",
] as const;

export interface HealItemState {
  readonly id: HealId;
  readonly count: number;
  readonly slot: number;
  readonly duration: number;
  readonly usable: boolean;
}

export interface QuickHealChoice {
  readonly item: HealId;
  readonly slot: number;
  readonly count: number;
  readonly duration: number;
}

export interface RoyaleHealWheelOptions {
  readonly world: World;
  readonly tables: TablesApi;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly prompts: Prompts;
  readonly panels: PanelController;
  readonly commands: RoyaleUiCommands;
  /** Optional safe-area horizontal offset for the bottom-left quick-heal slot (defaults to 14). */
  readonly anchorLeft?: number;
  /** Optional safe-area vertical offset for the bottom-left quick-heal slot (defaults to 14). */
  readonly anchorBottom?: number;
}

/**
 * Inspects all five Royale healing items in `HEAL_ORDER`, computing exact stack totals, first
 * backpack slot, duration, and whether current missing HP/Shield makes each item usable.
 */
export function healInventoryCounts(
  world: World,
  tables: TablesApi,
  actor: EntityId,
): readonly HealItemState[] {
  if (!actor || !world.isAlive(actor) || !world.has(actor, Inventory) || !world.has(actor, Life)) {
    return HEAL_ORDER.map((id) => ({
      id,
      count: 0,
      slot: -1,
      duration: tables.get(healing, id).duration,
      usable: false,
    }));
  }
  const kit = world.get(actor, Inventory);
  const life = world.get(actor, Life);
  const slots = capacity(tables, kit);
  const evoState = kit.evo && world.has(kit.evo, Shield) ? world.get(kit.evo, Shield) : undefined;
  const maxShield = evoState ? (tables.tryGet(evo, evoState.item)?.hp ?? 0) : 0;
  const curShield = evoState?.charge ?? 0;
  const needHp = life.phase === "alive" && life.health < 100;
  const needShield = life.phase === "alive" && curShield < maxShield;

  return HEAL_ORDER.map((id) => {
    const row = tables.get(healing, id);
    let count = 0;
    let firstSlot = -1;
    for (let i = 0; i < slots; i++) {
      if (kit.items[i] !== id) continue;
      const q = kit.quantities[i]!;
      if (q <= 0) continue;
      count += q;
      if (firstSlot < 0) firstSlot = i;
    }
    const restoresHp = row.health !== "none" && needHp;
    const restoresShield = row.shield !== "none" && needShield;
    return {
      id,
      count,
      slot: firstSlot,
      duration: row.duration,
      usable: count > 0 && (restoresHp || restoresShield),
    };
  });
}

/**
 * Deterministic quick-heal selection matching the design spec: uses `Inventory.lastHeal` when
 * stocked and applicable, otherwise picks a deterministic missing-pool recovery item.
 */
export function chooseQuickHeal(
  world: World,
  tables: TablesApi,
  actor: EntityId,
): QuickHealChoice | undefined {
  if (!actor || !world.isAlive(actor) || !world.has(actor, Inventory) || !world.has(actor, Life)) {
    return undefined;
  }
  const life = world.get(actor, Life);
  if (life.phase !== "alive") return undefined;
  const kit = world.get(actor, Inventory);
  const items = healInventoryCounts(world, tables, actor);
  const byId = new Map(items.map((entry) => [entry.id, entry]));

  if (kit.lastHeal !== "none") {
    const last = byId.get(kit.lastHeal);
    if (last && last.usable) {
      return { item: last.id, slot: last.slot, count: last.count, duration: last.duration };
    }
  }

  const evoState = kit.evo && world.has(kit.evo, Shield) ? world.get(kit.evo, Shield) : undefined;
  const maxShield = evoState ? (tables.tryGet(evo, evoState.item)?.hp ?? 0) : 0;
  const missingShield = Math.max(0, maxShield - (evoState?.charge ?? 0));
  const missingHp = Math.max(0, 100 - life.health);

  const priority: HealId[] = [];
  if (missingHp >= 40 && missingShield >= 40) {
    priority.push("phoenix", "battery", "medkit", "cell", "syringe");
  } else if (missingShield > 0 && (missingShield >= missingHp || missingHp === 0)) {
    if (missingShield > 25) priority.push("battery", "cell", "phoenix", "medkit", "syringe");
    else priority.push("cell", "battery", "phoenix", "syringe", "medkit");
  } else if (missingHp > 0) {
    if (missingHp > 25) priority.push("medkit", "syringe", "phoenix", "battery", "cell");
    else priority.push("syringe", "medkit", "phoenix", "cell", "battery");
  } else {
    return undefined;
  }

  for (const id of priority) {
    const candidate = byId.get(id);
    if (candidate && candidate.usable) {
      return {
        item: candidate.id,
        slot: candidate.slot,
        count: candidate.count,
        duration: candidate.duration,
      };
    }
  }
  return undefined;
}

function healTintNumber(id: HealId, highlighted: boolean, usable: boolean): number {
  if (!usable) return 0x6b142030;
  if (highlighted) {
    if (id === "phoenix") return 0xe8d977ff;
    if (id === "cell" || id === "battery") return 0xe84eb8ff;
    return 0xe886f074;
  }
  return 0xc80d2238;
}

function healAccentHex(id: HealId): Color {
  switch (id) {
    case "cell":
    case "battery":
      return ice;
    case "syringe":
    case "medkit":
      return lime;
    case "phoenix":
      return gold;
    default:
      return textPrimary;
  }
}

function navigateHealSector(current: number | undefined, dir: Direction): number {
  const count = HEAL_ORDER.length;
  if (current === undefined) {
    switch (dir) {
      case "up":
        return 0;
      case "right":
        return 1;
      case "down":
        return 2;
      case "left":
        return 4;
    }
  }
  const delta = dir === "right" || dir === "down" ? 1 : -1;
  return (current + delta + count) % count;
}

/**
 * 5-sector retained `Vector` radial heal wheel + quick-heal trigger & active-use progress ring.
 * Uses static analytic `Vector` sectors (zero per-frame tessellation rebuilds) and `FocusScope`
 * input capture so wheel interactions never leak fire/ADS commands.
 */
export function royaleHealWheel(options: RoyaleHealWheelOptions): UiChild {
  const {
    world,
    tables,
    actor,
    step,
    prompts,
    panels,
    commands,
    anchorLeft = 14,
    anchorBottom = 14,
  } = options;
  const { label, touch, pad } = prompts;
  const ui = useUi();

  const highlighted = signal<number | undefined>(undefined);
  const summary = pollStore(() => {
    const entity = actor();
    const alive =
      Boolean(entity && world.isAlive(entity) && world.has(entity, Life)) &&
      world.getField(entity, Life, "phase") === "alive";
    const squad =
      entity && world.isAlive(entity) && world.has(entity, Member)
        ? world.getField(entity, Member, "squad")
        : 0;
    const competing =
      !squad ||
      !world.isAlive(squad) ||
      !world.has(squad, Squad) ||
      world.getField(squad, Squad, "status") === "competing";
    const canShowBar = alive && competing;
    const counts = healInventoryCounts(world, tables, entity);
    const quick = chooseQuickHeal(world, tables, entity);
    const action =
      entity && world.isAlive(entity) && world.has(entity, Action)
        ? world.get(entity, Action)
        : undefined;
    const using = canShowBar && action?.kind === "using";
    const remainingSec =
      using && action ? Math.max(0, Math.ceil((action.completeAt - step()) / 60)) : 0;
    return {
      canShowBar,
      counts,
      quick,
      using,
      remainingSec,
    };
  });

  // Automatically close the heal wheel if the operator stops being alive/competing.
  onCleanup(
    ui.onFrame(() => {
      if (!summary.canShowBar && panels.panel.peek() === "healWheel") {
        highlighted.set(undefined);
        panels.close();
      }
    }),
  );

  const open = () => summary.canShowBar && panels.panel() === "healWheel";

  function triggerQuickHeal(): boolean {
    const choice = chooseQuickHeal(world, tables, actor());
    if (!choice) return false;
    commands.useHeal?.(choice.item, choice.slot);
    return true;
  }

  function confirmIndex(index: number | undefined): void {
    panels.close();
    if (index === undefined) return;
    const entry = healInventoryCounts(world, tables, actor())[index];
    if (!entry || !entry.usable) return;
    commands.useHeal?.(entry.id, entry.slot);
  }

  const progressSweep = signal(0);
  let lastSweep = 0;
  onCleanup(
    ui.onPlace(() => {
      const entity = actor();
      if (!entity || !world.isAlive(entity) || !world.has(entity, Action)) {
        if (lastSweep !== 0) {
          lastSweep = 0;
          progressSweep.set(0);
        }
        return;
      }
      const action = world.get(entity, Action);
      if (action.kind !== "using" || action.completeAt <= action.start) {
        if (lastSweep !== 0) {
          lastSweep = 0;
          progressSweep.set(0);
        }
        return;
      }
      const frac = Math.max(
        0,
        Math.min(1, (step() - action.start) / Math.max(1, action.completeAt - action.start)),
      );
      const nextSweep = frac * FULL_TURN;
      if (Math.abs(nextSweep - lastSweep) > 1e-3) {
        lastSweep = nextSweep;
        progressSweep.set(nextSweep);
      }
    }),
  );

  const sectorAngle = FULL_TURN / HEAL_ORDER.length;

  function wheelOverlay(): UiChild {
    const diameter = () => Math.min(340, ui.viewport().height - 32, ui.viewport().width - 32);
    const radius = () => diameter() / 2;
    const deadzone = 36;
    const currentItem = computed(() => {
      const idx = highlighted();
      return idx !== undefined ? summary.counts[idx] : undefined;
    });

    function selectFromOffset(dx: number, dy: number): void {
      const idx = sectorAtVector(dx, dy, deadzone, HEAL_ORDER.length, TOP_ANGLE);
      highlighted.set(idx);
    }

    let stickOwned = false;
    onCleanup(
      ui.onFrame(() => {
        const pads = ui.input.allGamepads();
        if (pads.length === 0) {
          if (stickOwned) {
            stickOwned = false;
            highlighted.set(undefined);
          }
          return;
        }
        const pad = pads[0]!;
        const ax = pad.axes[0] ?? 0;
        const ay = pad.axes[1] ?? 0;
        const idx = sectorAtVector(ax, ay, 0.35, HEAL_ORDER.length, TOP_ANGLE);
        if (idx !== undefined) {
          stickOwned = true;
          highlighted.set(idx);
        } else if (stickOwned) {
          stickOwned = false;
          highlighted.set(undefined);
        }
      }),
    );

    return FocusScope(
      {
        role: "menu",
        label: () => label("Healing Wheel", "治疗轮盘"),
        position: "absolute",
        inset: 0,
        align: "center",
        justify: "center",
        hit: "block",
        wrapFocus: true,
        background: "#020b1894",
        enter: { opacity: 0, scale: 0.94, transition: "fast" },
        exit: { opacity: 0, transition: "fast" },
        onBack: () => {
          highlighted.set(undefined);
          panels.close();
          return true;
        },
      },
      () =>
        Box(
          {
            role: "menuitem",
            autoFocus: true,
            focusable: true,
            width: diameter,
            height: diameter,
            align: "center",
            justify: "center",
            onPointerDown: (e: UiPointerEvent) => {
              e.capture();
              const p = e.local();
              selectFromOffset(p.x - radius(), p.y - radius());
            },
            onPointerMove: (e: UiPointerEvent) => {
              const p = e.local();
              selectFromOffset(p.x - radius(), p.y - radius());
            },
            onPointerUp: (e: UiPointerEvent) => {
              const p = e.local();
              selectFromOffset(p.x - radius(), p.y - radius());
              confirmIndex(highlighted.peek());
            },
            onNavigate: (dir: Direction) => {
              highlighted.set(navigateHealSector(highlighted.peek(), dir));
              return true;
            },
            onPress: () => confirmIndex(highlighted.peek()),
          },
          [
            // 5 retained analytic Vector sectors — zero geometry rebuilds on highlight/count changes
            ...HEAL_ORDER.map((id, i) => {
              const start = TOP_ANGLE + sectorAngle * (i - 0.5) + 0.03;
              const sweep = sectorAngle - 0.06;
              return Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: () => {
                  const entry = summary.counts[i]!;
                  return healTintNumber(id, highlighted() === i, entry.usable);
                },
                shape: () => {
                  const r = radius();
                  return {
                    kind: "sector",
                    cx: r,
                    cy: r,
                    inner: r * 0.38,
                    outer: r - 4,
                    start,
                    sweep,
                  };
                },
                source: `heal-sector-${id}`,
              });
            }),
            // Sector labels and exact stack counts
            ...HEAL_ORDER.map((id, i) => {
              const angle = TOP_ANGLE + sectorAngle * i;
              const active = () => highlighted() === i;
              return Column(
                {
                  position: "absolute",
                  left: () => radius() + detCos(angle) * radius() * 0.67 - 44,
                  top: () => radius() + detSin(angle) * radius() * 0.67 - 24,
                  width: 88,
                  height: 48,
                  align: "center",
                  justify: "center",
                  gap: 2,
                  hit: "ignoreAll",
                  opacity: () => (summary.counts[i]!.usable ? 1 : 0.42),
                  opacityMode: "cascade",
                },
                [
                  Text(() => healShortLabel(id, prompts), {
                    fontSize: 12,
                    fontWeight: "bold",
                    color: () => (active() ? "#ffffff" : healAccentHex(id)),
                    textWrap: "none",
                  }),
                  Text(() => `×${summary.counts[i]!.count}`, {
                    fontSize: 13,
                    fontWeight: "bold",
                    tabularNumbers: true,
                    color: textPrimary,
                  }),
                ],
              );
            }),
            // Center readout
            Column(
              {
                width: () => diameter() * 0.34,
                height: () => diameter() * 0.34,
                radius: "full",
                background: sunkenBg,
                borderWidth: 1.5,
                borderColor: () => (currentItem()?.usable ? lime : "#6d88a8"),
                align: "center",
                justify: "center",
                gap: 2,
                hit: "ignoreAll",
              },
              [
                Text(
                  () => {
                    const item = currentItem();
                    return item ? healLabel(item.id, prompts) : label("Cancel", "取消");
                  },
                  { fontSize: 12, fontWeight: "bold", textAlign: "center", color: textPrimary },
                ),
                Text(
                  () => {
                    const item = currentItem();
                    if (!item) return "";
                    if (item.count === 0) return label("Empty", "无库存");
                    if (!item.usable) return label("Full", "已满");
                    return `${(item.duration / 60).toFixed(1)}s`;
                  },
                  {
                    fontSize: 11,
                    color: () => (currentItem()?.usable ? lime : textMuted),
                    tabularNumbers: true,
                  },
                ),
              ],
            ),
          ],
        ),
    );
  }

  // Persistent quick-heal HUD pill + active channel progress ring (shown only while alive & competing)
  const quickHealBar = Show(
    () => summary.canShowBar && panels.panel() === "play",
    () =>
      Row(
        {
          position: "absolute",
          left: () => ui.viewport().safeArea.left + anchorLeft,
          bottom: () =>
            ui.viewport().safeArea.bottom + (touch() ? Math.max(78, anchorBottom) : anchorBottom),
          gap: 6,
          align: "center",
        },
        [
          Row(
            {
              role: "button",
              focusable: false,
              label: () =>
                summary.quick
                  ? `${label("Quick Heal", "快速治疗")}: ${healLabel(summary.quick.item, prompts)}`
                  : label("Quick Heal (Unavailable)", "快速治疗（不可用）"),
              paddingX: 10,
              paddingY: 6,
              height: () => (touch() ? 48 : 40),
              gap: 8,
              align: "center",
              radius: 6,
              background: cardBg,
              borderWidth: 1,
              borderColor: () => (summary.quick ? healAccentHex(summary.quick.item) : "#455c77"),
              opacity: () => (summary.quick ? 1 : 0.52),
              opacityMode: "cascade",
              onPress: () => {
                if (summary.using) commands.cancelHeal?.();
                else triggerQuickHeal();
              },
            },
            [
              Text(() => (touch() ? "HEAL" : pad() ? padButton(prompts, 3) : "[H]"), {
                fontSize: 11,
                fontWeight: "bold",
                color: lime,
                textWrap: "none",
              }),
              Text(
                () =>
                  summary.quick
                    ? `${healShortLabel(summary.quick.item, prompts)} ×${summary.quick.count}`
                    : label("No Heal", "无治疗品"),
                { fontSize: 12, fontWeight: "bold", color: textPrimary, textWrap: "none" },
              ),
            ],
          ),
          Row(
            {
              role: "button",
              focusable: false,
              label: () => label("Open Heal Wheel", "打开治疗轮盘"),
              paddingX: 8,
              height: () => (touch() ? 48 : 40),
              align: "center",
              justify: "center",
              radius: 6,
              background: sunkenBg,
              borderWidth: 1,
              borderColor: "#7ea4c966",
              onPress: () => panels.toggle("healWheel"),
            },
            Text(() => label("Wheel", "轮盘"), { fontSize: 11, fontWeight: "bold", color: ice }),
          ),
          Show(
            () => summary.using,
            () =>
              Box(
                {
                  width: 56,
                  height: 56,
                  align: "center",
                  justify: "center",
                  radius: "full",
                  background: sunkenBg,
                  hit: "ignoreAll",
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xffd4fa38,
                    shape: {
                      kind: "arc",
                      cx: 28,
                      cy: 28,
                      inner: 21,
                      outer: 26,
                      start: TOP_ANGLE,
                      sweep: progressSweep,
                    },
                    source: "heal-progress-arc",
                  }),
                  Text(() => `${summary.remainingSec}s`, {
                    fontSize: 13,
                    fontWeight: "bold",
                    tabularNumbers: true,
                    color: lime,
                  }),
                ],
              ),
          ),
        ],
      ),
  );

  return [quickHealBar, Show(open, wheelOverlay)];
}
