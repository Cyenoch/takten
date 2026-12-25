import {
  ammo,
  attachments,
  backpacks,
  evo,
  healing,
  helmets,
  knockdown,
  ordnance,
  weapons,
} from "@project/tables";
import type { AssetPath } from "@takten/assets";
import type { EntityId, World } from "@takten/ecs";
import type { TablesApi } from "@takten/tables";
import {
  Box,
  Column,
  FocusScope,
  For,
  Grid,
  Image,
  Row,
  Scroll,
  Show,
  Switch,
  Text,
  Vector,
  computed,
  pollStore,
  repeat,
  signal,
  useUi,
  watch,
  type Color,
  type FocusShortcuts,
  type ReadSignal,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import { reserves } from "../arsenal";
import { weaponStats, type Mount } from "../attachments";
import { capacity, stackLimit, type Kit, type Operation } from "../inventory";
import { gridSlots, Inventory, Shield, Weapon } from "../items";
import {
  actorCallsign,
  legendById,
  legendForSlot,
  selectedLegend,
  type LegendSpec,
} from "../legends";
import { Life, Member, Squad } from "../match";
import {
  GEAR_ICONS,
  chamferFramePath,
  healIconForId,
  ordnanceIconForId,
  slantedPlatePath,
  weaponIconForRole,
} from "./icons";
import {
  bestAttachmentComparison,
  collectNearbyPickups,
  compareAttachment,
  compareEquipment,
  formatComparisonDelta,
  inspectContainer,
  verdictBadge,
  type ContainerSlotEntry,
} from "./inventoryCompare";
import {
  ammoColor,
  ammoLabel,
  crimson,
  ember,
  gold,
  ice,
  itemLabel,
  itemTier,
  lime,
  padButton,
  safeBounds,
  textMuted,
  textPrimary,
  tierColor,
  tierColorNumber,
  topRightClearance,
  transferErrorLabel,
  type AmmoId,
  type HealId,
  type OrdnanceId,
  type PanelController,
  type Prompts,
  type RoyaleUiCommands,
} from "./shared";

export * from "./inventoryCompare";

function shortGridItemLabel(tables: TablesApi, id: string, prompts: Prompts): string {
  const part = tables.tryGet(attachments, id);
  if (part) {
    const lv = `Lv${part.level}`;
    switch (part.socket) {
      case "light-mag":
        return prompts.label(`LGT MAG\n${lv}`, `轻弹匣\n${lv}`);
      case "heavy-mag":
        return prompts.label(`HVY MAG\n${lv}`, `重弹匣\n${lv}`);
      case "sniper-mag":
        return prompts.label(`SNP MAG\n${lv}`, `狙弹匣\n${lv}`);
      case "stabilizer":
        return prompts.label(`BARREL\n${lv}`, `枪口\n${lv}`);
      case "laser":
        return prompts.label(`LASER\n${lv}`, `激光\n${lv}`);
      case "stock":
        return prompts.label(`STOCK\n${lv}`, `枪托\n${lv}`);
      case "bolt":
        return prompts.label(`BOLT\n${lv}`, `枪栓\n${lv}`);
      case "optic-1x":
        return prompts.label("1× OPT", "1× 镜");
      case "optic-2x":
        return prompts.label("2× OPT", "2× 镜");
      case "optic-3x":
        return prompts.label("3× OPT", "3× 镜");
      case "optic-4x-8x":
        return prompts.label("4–8×", "4–8×");
    }
  }
  if (tables.has(ammo, id)) {
    switch (id) {
      case "light":
        return prompts.label("LIGHT", "轻型");
      case "heavy":
        return prompts.label("HEAVY", "重型");
      case "shells":
        return prompts.label("SHELL", "霰弹");
      case "sniper":
        return prompts.label("SNIPR", "狙击");
    }
  }
  return itemLabel(tables, id, prompts);
}

function itemIconTexture(tables: TablesApi, item: string): AssetPath<"texture"> | undefined {
  const gun = tables.tryGet(weapons, item);
  if (gun) return weaponIconForRole(gun.role);
  if (tables.has(evo, item)) return GEAR_ICONS.armor;
  if (tables.has(helmets, item)) return GEAR_ICONS.helmet;
  if (tables.has(knockdown, item)) return GEAR_ICONS.knockdown;
  if (tables.has(backpacks, item)) return GEAR_ICONS.backpack;
  if (tables.has(healing, item)) return healIconForId(item as HealId);
  if (tables.has(ordnance, item)) return ordnanceIconForId(item as OrdnanceId);
  return undefined;
}

export interface RoyaleInventoryPanelOptions {
  readonly world: World;
  readonly tables: TablesApi;
  readonly actor: () => EntityId;
  readonly prompts: Prompts;
  readonly panels: PanelController;
  readonly commands: RoyaleUiCommands;
  readonly nearbyRange?: number;
}

type Selection =
  | { readonly kind: "grid"; readonly slot: number }
  | {
      readonly kind: "nearby";
      readonly entity: EntityId;
      readonly item: string;
      readonly instance: EntityId;
      readonly slot: number;
      readonly revision: number;
      readonly quantity: number;
    }
  | { readonly kind: "container"; readonly entry: ContainerSlotEntry }
  | { readonly kind: "gun"; readonly index: 0 | 1 };

interface LootRowModel {
  readonly key: string;
  readonly source: EntityId;
  readonly slot: ContainerSlotEntry["slot"];
  readonly revision: number;
  readonly item: string;
  readonly quantity: number;
  readonly instance: EntityId;
  readonly selectPayload: Selection;
}

type InventoryTab = "inventory" | "squad" | "legend";

interface SquadWeaponSummary {
  readonly name: string;
  readonly role: "assault" | "smg" | "shotgun" | "marksman" | "sniper";
  readonly loaded: number;
  readonly magazine: number;
}

interface SquadMemberSummary {
  readonly actorId: number;
  readonly slot: number;
  readonly isSelf: boolean;
  readonly legend: LegendSpec;
  readonly phase: "alive" | "downed" | "eliminated" | "respawning";
  readonly health: number;
  readonly evoLevel: number;
  readonly evoCharge: number;
  readonly evoMax: number;
  readonly helmetLevel: number;
  readonly backpackLevel: number;
  readonly kills: number;
  readonly damage: number;
  readonly weapons: readonly [SquadWeaponSummary | undefined, SquadWeaponSummary | undefined];
}

const CORNER_PIP_PATH = "M 0 0 L 11 0 L 0 11 Z";
const PADLOCK_PATH =
  "M -5 -1 L -3 -1 L -3 -4 C -3 -6 3 -6 3 -4 L 3 -1 L 5 -1 L 5 6 L -5 6 Z M -1.5 -1 L 1.5 -1 L 1.5 -3.6 C 1.5 -4.4 -1.5 -4.4 -1.5 -3.6 Z";

function invKeycap(keyText: string | (() => string), accent: Color = textPrimary): UiChild {
  return Box(
    {
      minWidth: 18,
      height: 16,
      paddingX: 4,
      align: "center",
      justify: "center",
      background: "#121a24e8",
      borderWidth: 1,
      borderColor: "#ffffff3a",
    },
    Text(keyText, {
      fontSize: 9,
      fontWeight: "bold",
      color: accent,
      textWrap: "none",
    }),
  );
}

function evoTierColor(level: number): Color {
  switch (level) {
    case 1:
      return "#d9e4ec";
    case 2:
      return "#4da6ff";
    case 3:
      return "#b66bff";
    case 4:
      return "#ff4d4d";
    default:
      return "#6f879c";
  }
}

/**
 * Apex-style open battlefield Inventory & Death-Box screen (`backdropBlur: 12`, slanted nav strip,
 * side-by-side Weapon Plates with 4 Attachment Sockets, wide horizontal Backpack Grid, 4-Slot Gear
 * Row, left-docked Death Box / Loot tiles, and live bottom-left Player Health plate).
 */
export function royaleInventoryPanel(options: RoyaleInventoryPanelOptions): UiChild {
  const { world, tables, actor, prompts, panels, commands, nearbyRange = 2 } = options;
  const { label, touch, pad } = prompts;
  const ui = useUi();

  const open = () => panels.panel() === "inventory" || panels.panel() === "container";
  const selected = signal<Selection | undefined>(undefined);
  const swapTargetGun = signal<0 | 1>(0);
  const activeTab = signal<InventoryTab>("inventory");
  const toast = signal<{ readonly text: string; readonly error: boolean } | undefined>(undefined);

  // Reset transient selection, tab, and status toast on open/close transitions.
  watch(() => {
    open();
    selected.set(undefined);
    activeTab.set("inventory");
    toast.set(undefined);
  });

  function showStatus(text: string, error = false): void {
    toast.set({ text, error });
  }

  function currentKit(): Kit | undefined {
    const entity = actor();
    if (!entity || !world.isAlive(entity) || !world.has(entity, Inventory)) return undefined;
    return world.get(entity, Inventory);
  }

  function dispatchTransfer(op: Operation): boolean {
    const kit = currentKit();
    if (!kit) return false;
    const res = commands.transfer?.(op, kit.revision);
    if (res && !res.ok) {
      showStatus(transferErrorLabel(res.reason ?? "rejected", prompts), true);
      return false;
    }
    toast.set(undefined);
    return true;
  }

  return Show(open, () => {
    const state = pollStore(() => {
      const entity = actor();
      const kit = currentKit();
      const slotsCap = kit ? capacity(tables, kit) : 8;
      const life =
        entity && world.isAlive(entity) && world.has(entity, Life)
          ? world.get(entity, Life)
          : undefined;
      const g0 =
        kit && kit.guns[0] && world.has(kit.guns[0], Weapon)
          ? world.get(kit.guns[0], Weapon)
          : undefined;
      const g1 =
        kit && kit.guns[1] && world.has(kit.guns[1], Weapon)
          ? world.get(kit.guns[1], Weapon)
          : undefined;
      const evoState =
        kit && kit.evo && world.has(kit.evo, Shield) ? world.get(kit.evo, Shield) : undefined;
      const kdState =
        kit && kit.knockdown && world.has(kit.knockdown, Shield)
          ? world.get(kit.knockdown, Shield)
          : undefined;
      const nearby = entity ? collectNearbyPickups(world, entity, nearbyRange) : [];
      const container = inspectContainer(world, panels.container());
      const localMember =
        entity && world.isAlive(entity) && world.has(entity, Member)
          ? world.get(entity, Member)
          : undefined;
      const squadId =
        localMember?.squad &&
        world.isAlive(localMember.squad) &&
        world.has(localMember.squad, Squad)
          ? world.getField(localMember.squad, Squad, "id")
          : 0;
      const squadMembers: SquadMemberSummary[] = [];
      if (entity && world.isAlive(entity)) {
        const readMember = (e: EntityId, isSelf: boolean): SquadMemberSummary => {
          const m = world.has(e, Member) ? world.get(e, Member) : undefined;
          const l = world.has(e, Life) ? world.get(e, Life) : undefined;
          const k = world.has(e, Inventory) ? world.get(e, Inventory) : undefined;
          const sh =
            k && k.evo && world.isAlive(k.evo) && world.has(k.evo, Shield)
              ? world.get(k.evo, Shield)
              : undefined;
          const evoRow = sh ? tables.tryGet(evo, sh.item) : undefined;
          const readGun = (idx: 0 | 1): SquadWeaponSummary | undefined => {
            const gId = k?.guns[idx];
            if (!gId || !world.isAlive(gId) || !world.has(gId, Weapon)) return undefined;
            const g = world.get(gId, Weapon);
            const row = tables.tryGet(weapons, g.gun);
            if (!row) return undefined;
            const stats = weaponStats(tables, g);
            return {
              name: row.name,
              role: row.role,
              loaded: g.loaded,
              magazine: stats.magazine,
            };
          };
          const phase = l?.phase ?? "alive";
          return {
            actorId: m?.actor ?? 0,
            slot: m?.slot ?? 0,
            isSelf,
            legend: legendForSlot(m?.slot ?? 0, isSelf),
            phase,
            health:
              phase === "downed"
                ? (l?.downedHealth ?? 0)
                : phase === "alive"
                  ? (l?.health ?? 0)
                  : 0,
            evoLevel: evoRow?.level ?? 0,
            evoCharge: sh?.charge ?? 0,
            evoMax: evoRow?.hp ?? 0,
            helmetLevel:
              k && k.helmet !== "none" ? (tables.tryGet(helmets, k.helmet)?.level ?? 0) : 0,
            backpackLevel: k ? (tables.tryGet(backpacks, k.backpack)?.level ?? 0) : 0,
            kills: m?.kills ?? 0,
            damage: m?.damage ?? 0,
            weapons: [readGun(0), readGun(1)],
          };
        };

        if (localMember?.squad) {
          const candidates: {
            readonly entity: EntityId;
            readonly isSelf: boolean;
            readonly slot: number;
          }[] = [];
          world.query(Member, Life).each((e, m) => {
            if (m.squad === localMember.squad) {
              candidates.push({ entity: e, isSelf: e === entity, slot: m.slot });
            }
          });
          candidates.sort((a, b) => Number(b.isSelf) - Number(a.isSelf) || a.slot - b.slot);
          for (const c of candidates) {
            squadMembers.push(readMember(c.entity, c.isSelf));
          }
        } else {
          squadMembers.push(readMember(entity, true));
        }
      }
      return {
        revision: kit?.revision ?? 0,
        kit,
        health: life?.health ?? 100,
        slotsCap,
        guns: [g0, g1] as const,
        evoState,
        kdState,
        nearby,
        container,
        localActorId: localMember?.actor ?? 0,
        squadId,
        squadMembers,
      };
    });

    const selectedItemId = computed(() => {
      const sel = selected();
      if (!sel) return undefined;
      if (sel.kind === "grid") {
        const item = state.kit?.items[sel.slot];
        return item && item !== "none" ? item : undefined;
      }
      if (sel.kind === "nearby") return sel.item;
      if (sel.kind === "container") return sel.entry.item;
      return undefined;
    });

    const activeGunIndex = (): 0 | 1 => {
      const active = state.kit?.active;
      if (active === "primary") return 0;
      if (active === "secondary") return 1;
      return swapTargetGun();
    };

    function firstEmptySlot(kit: Kit): number {
      const cap = capacity(tables, kit);
      for (let i = 0; i < cap; i++) {
        if (kit.items[i] === "none") return i;
      }
      return -1;
    }

    function splitSelected(): void {
      const sel = selected.peek();
      const kit = currentKit();
      if (!sel || sel.kind !== "grid" || !kit) return;
      const qty = kit.quantities[sel.slot]!;
      if (qty < 2) {
        showStatus(label("Need at least 2 to split", "数量不足 2 个，无法拆分"), true);
        return;
      }
      const empty = firstEmptySlot(kit);
      if (empty < 0) {
        showStatus(label("No free slot for split", "没有空位可拆分"), true);
        return;
      }
      if (
        dispatchTransfer({ kind: "move", from: sel.slot, to: empty, quantity: Math.floor(qty / 2) })
      ) {
        selected.set(undefined);
      }
    }

    function dropSelected(oneOnly = false): void {
      const sel = selected.peek();
      const kit = currentKit();
      if (!sel || !kit) return;
      if (sel.kind === "grid") {
        const qty = kit.quantities[sel.slot]!;
        if (qty <= 0) return;
        dispatchTransfer({ kind: "drop", from: sel.slot, quantity: oneOnly ? 1 : qty });
        if (!oneOnly || qty === 1) selected.set(undefined);
      } else if (sel.kind === "gun") {
        const slotName = sel.index === 0 ? "primary" : "secondary";
        if (!kit.guns[sel.index]) return;
        dispatchTransfer({ kind: "drop", from: slotName, quantity: 1 });
        selected.set(undefined);
      }
    }

    function takeOrExchange(
      source: EntityId,
      slot: ContainerSlotEntry["slot"],
      revision: number,
      item: string,
      quantity: number,
    ): void {
      const kit = currentKit();
      if (!kit) return;
      const isWeapon = tables.has(weapons, item);
      const bothGunsFull = Boolean(kit.guns[0] && kit.guns[1]);
      if (isWeapon && bothGunsFull) {
        const to = activeGunIndex() === 1 ? "secondary" : "primary";
        dispatchTransfer({ kind: "exchange", source, slot, revision, to });
        return;
      }
      const pack = tables.tryGet(backpacks, item);
      const helmet = tables.tryGet(helmets, item);
      if (pack) {
        const cur = tables.get(backpacks, kit.backpack);
        if (pack.level <= cur.level) {
          dispatchTransfer({ kind: "exchange", source, slot, revision, to: "backpack" });
          return;
        }
      }
      if (helmet && kit.helmet !== "none") {
        const cur = tables.get(helmets, kit.helmet);
        if (helmet.level <= cur.level) {
          dispatchTransfer({ kind: "exchange", source, slot, revision, to: "helmet" });
          return;
        }
      }
      dispatchTransfer({ kind: "take", source, slot, revision, quantity });
    }

    function activateGridSlot(index: number): void {
      const kit = currentKit();
      if (!kit) return;
      const sel = selected.peek();
      const targetItem = kit.items[index]!;
      if (sel && sel.kind === "grid") {
        if (sel.slot === index) {
          if (targetItem !== "none" && tables.has(attachments, targetItem)) {
            dispatchTransfer({ kind: "fit", gun: activeGunIndex(), from: index });
          } else if (targetItem !== "none" && tables.has(healing, targetItem)) {
            commands.useHeal?.(targetItem as HealId, index);
            panels.close();
          } else {
            selected.set(undefined);
          }
          return;
        }
        const fromItem = kit.items[sel.slot]!;
        const fromQty = kit.quantities[sel.slot]!;
        if (fromItem !== "none" && fromQty > 0) {
          if (targetItem === "none") {
            dispatchTransfer({ kind: "move", from: sel.slot, to: index, quantity: fromQty });
          } else if (targetItem === fromItem) {
            const limit = stackLimit(tables, fromItem);
            const room = limit - kit.quantities[index]!;
            if (room > 0) {
              dispatchTransfer({
                kind: "move",
                from: sel.slot,
                to: index,
                quantity: Math.min(fromQty, room),
              });
            } else {
              dispatchTransfer({ kind: "swap", from: sel.slot, to: index });
            }
          } else {
            dispatchTransfer({ kind: "swap", from: sel.slot, to: index });
          }
          selected.set(undefined);
          return;
        }
      }
      if (targetItem !== "none") {
        selected.set({ kind: "grid", slot: index });
      } else {
        selected.set(undefined);
      }
    }

    const shortcuts: FocusShortcuts = {
      closeBag: {
        keys: ["Tab", "KeyB"],
        gamepadButtons: [13],
        navigation: true,
        onPress: () => panels.close(),
      },
      drop: {
        keys: ["KeyX"],
        gamepadButtons: [15],
        navigation: true,
        onPress: () => dropSelected(false),
      },
      split: {
        keys: ["KeyH"],
        gamepadButtons: [3],
        navigation: true,
        onPress: () => splitSelected(),
      },
      take: {
        keys: ["KeyE"],
        gamepadButtons: [14],
        navigation: true,
        onPress: () => {
          const sel = selected.peek();
          if (sel?.kind === "nearby") {
            takeOrExchange(sel.entity, sel.slot, sel.revision, sel.item, sel.quantity);
          } else if (sel?.kind === "container") {
            const e = sel.entry;
            takeOrExchange(e.source, e.slot, e.revision, e.item, e.quantity);
          } else if (state.nearby.length > 0) {
            const first = state.nearby[0]!;
            takeOrExchange(
              first.source as EntityId,
              first.slot,
              first.revision,
              first.item,
              first.quantity,
            );
          }
        },
      },
      primary: {
        keys: ["Digit1"],
        onPress: () => {
          swapTargetGun.set(0);
          commands.drawWeapon?.("primary");
        },
      },
      secondary: {
        keys: ["Digit2"],
        onPress: () => {
          swapTargetGun.set(1);
          commands.drawWeapon?.("secondary");
        },
      },
      holster: {
        keys: ["Digit3"],
        onPress: () => commands.drawWeapon?.("holstered"),
      },
    };

    const bounds = () => safeBounds(ui.viewport(), 12);
    const compact = () => ui.viewport().height < 560 || ui.viewport().width < 920;
    const cellSize = () => (touch() ? 58 : compact() ? 46 : 56);
    const fade = { opacity: 0, transition: { duration: 0.14, ease: "cubicOut" as const } };

    function weaponSocketsFor(gunIndex: 0 | 1): readonly Mount[] {
      const g = state.guns[gunIndex];
      const role = g && g.gun !== "none" ? tables.tryGet(weapons, g.gun)?.role : undefined;
      return ["barrel", "magazine", "optic", role === "shotgun" ? "bolt" : "stock"];
    }

    function socketShortName(mountKey: Mount): string {
      switch (mountKey) {
        case "barrel":
          return "BRL";
        case "magazine":
          return "MAG";
        case "optic":
          return "OPT";
        case "stock":
          return "STK";
        case "bolt":
          return "BLT";
      }
    }

    function renderWeaponPlate(gunIndex: 0 | 1): UiNode {
      const slotName = gunIndex === 0 ? "primary" : "secondary";
      const gun = () => state.guns[gunIndex];
      const active = () => state.kit?.active === slotName;
      const stats = () => {
        const g = gun();
        return g && g.gun !== "none" ? weaponStats(tables, g) : undefined;
      };
      const ammoCount = () => {
        const s = stats();
        const kit = currentKit();
        return s && kit ? reserves(kit, s.ammo) : 0;
      };
      const attachmentComparison = () => {
        const cand = selectedItemId();
        return cand ? compareAttachment(tables, gun(), cand) : undefined;
      };

      const PLATE_W = compact() ? 270 : 326;
      const PLATE_H = compact() ? 142 : 162;

      return Box(
        {
          role: "button",
          focusable: true,
          focusId: `weapon-${gunIndex}`,
          label: () => {
            const g = gun();
            const prefix =
              gunIndex === 0 ? label("Primary", "主武器") : label("Secondary", "副武器");
            return g && g.gun !== "none"
              ? `${prefix}: ${itemLabel(tables, g.gun, prompts)}`
              : `${prefix}: ${label("Empty", "空槽位")}`;
          },
          width: PLATE_W,
          height: PLATE_H,
          padding: 10,
          hoverStyle: { scale: 1.01 },
          focusStyle: {
            outlineWidth: 2,
            outlineColor: "#ffffff",
            outlineOffset: 2,
          },
          onPress: () => {
            swapTargetGun.set(gunIndex);
            const sel = selected.peek();
            if (sel?.kind === "grid") {
              const item = currentKit()?.items[sel.slot];
              if (item && tables.has(attachments, item)) {
                dispatchTransfer({ kind: "fit", gun: gunIndex, from: sel.slot });
                selected.set(undefined);
                return;
              }
            }
            if (gun() && gun()!.gun !== "none") {
              selected.set({ kind: "gun", index: gunIndex });
              commands.drawWeapon?.(slotName);
            }
          },
        },
        [
          Vector({
            position: "absolute",
            left: 0,
            top: 0,
            width: 0,
            height: 0,
            color: () => (active() ? 0xe8131d2b : 0xdc0b1018),
            shape: { kind: "path", d: chamferFramePath(PLATE_W, PLATE_H, 12) },
            source: `inv-weapon-bg-${gunIndex}`,
          }),
          Vector({
            position: "absolute",
            left: 0,
            top: 0,
            width: 0,
            height: 0,
            color: () => {
              const hasGun = gun() !== undefined && gun()!.gun !== "none";
              if (hasGun && active()) return 0x70d4fa38;
              if (hasGun && swapTargetGun() === gunIndex) return 0x48ffffff;
              return 0x28ffffff;
            },
            strokeWidth: 1,
            shape: { kind: "path", d: chamferFramePath(PLATE_W, PLATE_H, 12) },
            source: `inv-weapon-bevel-${gunIndex}`,
          }),
          Column({ width: "100%", height: "100%", justify: "between" }, [
            // Top bar: Slot number + weapon name + ammo count badge
            Row({ justify: "between", align: "center", width: "100%", gap: 6 }, [
              Row({ gap: 6, align: "center" }, [
                Box(
                  {
                    width: 18,
                    height: 18,
                    align: "center",
                    justify: "center",
                    background: () => (active() ? "#f4f7fb" : "#151f2b"),
                  },
                  Text(String(gunIndex + 1), {
                    fontSize: 10,
                    fontWeight: "bold",
                    color: () => (active() ? "#080d14" : textPrimary),
                  }),
                ),
                Text(
                  () => {
                    const g = gun();
                    return g && g.gun !== "none"
                      ? itemLabel(tables, g.gun, prompts).toUpperCase()
                      : label("EMPTY SLOT", "空武器槽");
                  },
                  {
                    fontSize: 13,
                    fontWeight: "bold",
                    italic: true,
                    color: () => (active() ? lime : textPrimary),
                    textWrap: "none",
                  },
                ),
              ]),
              Show(
                () => stats() !== undefined,
                () =>
                  Row({ gap: 6, align: "center" }, [
                    Text(() => `${gun()!.loaded}/${stats()!.magazine}`, {
                      fontSize: 14,
                      fontWeight: "bold",
                      tabularNumbers: true,
                      color: textPrimary,
                      textWrap: "none",
                    }),
                    Box(
                      {
                        paddingX: 5,
                        paddingY: 2,
                        background: "#0d131c",
                        borderWidth: 1,
                        borderColor: () => ammoColor(stats()!.ammo),
                      },
                      Text(() => `${ammoLabel(stats()!.ammo, prompts)} ${ammoCount()}`, {
                        fontSize: 9,
                        fontWeight: "bold",
                        tabularNumbers: true,
                        color: () => ammoColor(stats()!.ammo),
                        textWrap: "none",
                      }),
                    ),
                  ]),
              ),
            ]),

            // Center weapon silhouette
            Row({ width: "100%", justify: "center", align: "center", grow: 1 }, [
              Show(
                () => gun() !== undefined && gun()!.gun !== "none",
                () =>
                  Image({
                    src: () => {
                      const row = tables.tryGet(weapons, gun()!.gun);
                      return row ? weaponIconForRole(row.role) : "ui-icon-rifle.png";
                    },
                    width: compact() ? 148 : 184,
                    height: compact() ? 52 : 66,
                    fit: "contain",
                    color: () => (active() ? "#f0f5fa" : "#dce6f0"),
                  }),
                () =>
                  Image({
                    src: gunIndex === 0 ? "ui-icon-rifle.png" : "ui-icon-smg.png",
                    width: compact() ? 112 : 136,
                    height: compact() ? 40 : 48,
                    fit: "contain",
                    color: "#2b3746",
                  }),
              ),
            ]),

            // Bottom-left 4 sharp square Attachment Sockets
            Row({ width: "100%", justify: "between", align: "end" }, [
              Row(
                { gap: 5, align: "center" },
                weaponSocketsFor(gunIndex).map((mountKey) => {
                  const fitted = () => gun()?.[mountKey] ?? "none";
                  const tier = () => itemTier(tables, fitted());
                  const cmp = () => {
                    const c = attachmentComparison();
                    return c && c.mount === mountKey ? c : undefined;
                  };
                  return Box(
                    {
                      role: "button",
                      focusable: true,
                      label: () =>
                        `${mountKey}: ${fitted() === "none" ? label("None", "无") : itemLabel(tables, fitted(), prompts)}`,
                      width: 36,
                      height: 34,
                      align: "center",
                      justify: "center",
                      background: "#0b1017cc",
                      borderWidth: 1,
                      borderColor: () => {
                        const c = cmp();
                        if (c?.compatible) return verdictBadge(c.verdict).color;
                        return fitted() !== "none" ? tierColor(tier().level) : "#ffffff24";
                      },
                      hoverStyle: { borderColor: lime },
                      onPress: () => {
                        const sel = selected.peek();
                        if (sel?.kind === "grid") {
                          const item = currentKit()?.items[sel.slot];
                          if (item && tables.has(attachments, item)) {
                            dispatchTransfer({ kind: "fit", gun: gunIndex, from: sel.slot });
                            selected.set(undefined);
                            return;
                          }
                        }
                        if (fitted() !== "none") {
                          dispatchTransfer({ kind: "remove", gun: gunIndex, mount: mountKey });
                        }
                      },
                    },
                    Column({ align: "center", justify: "center", gap: 1 }, [
                      Text(
                        () =>
                          fitted() === "none"
                            ? socketShortName(mountKey)
                            : `Lv${tier().level || 1}`,
                        {
                          fontSize: 9,
                          fontWeight: "bold",
                          color: () => (fitted() === "none" ? "#5d7188" : tierColor(tier().level)),
                          textWrap: "none",
                        },
                      ),
                      Show(
                        () => cmp() !== undefined && cmp()!.compatible,
                        () =>
                          Text(() => verdictBadge(cmp()!.verdict).glyph, {
                            fontSize: 9,
                            fontWeight: "bold",
                            color: () => verdictBadge(cmp()!.verdict).color,
                          }),
                      ),
                    ]),
                  );
                }),
              ),
              Show(
                () => {
                  const c = attachmentComparison();
                  return Boolean(c && c.compatible);
                },
                () =>
                  Text(() => formatComparisonDelta(attachmentComparison()!, prompts), {
                    fontSize: 10,
                    fontWeight: "bold",
                    color: () => verdictBadge(attachmentComparison()!.verdict).color,
                    textWrap: "none",
                  }),
              ),
            ]),
          ]),
        ],
      );
    }

    function renderGridCell(index: number): UiNode {
      const locked = () => index >= state.slotsCap;
      const item = () => state.kit?.items[index] ?? "none";
      const qty = () => state.kit?.quantities[index] ?? 0;
      const isSelected = () => {
        const s = selected();
        return s?.kind === "grid" && s.slot === index;
      };
      const tier = () => itemTier(tables, item());
      const pipColorNumber = (): number => {
        const id = item();
        if (id === "none") return 0x00000000;
        if (tables.has(ammo, id)) {
          switch (id) {
            case "light":
              return 0xfff09a36;
            case "heavy":
              return 0xff35c490;
            case "shells":
              return 0xffe64538;
            case "sniper":
              return 0xff6e85ff;
          }
        }
        const t = tier();
        return t.level > 0 ? tierColorNumber(t.level, t.isEvo) : 0x80ffffff;
      };

      return Box(
        {
          role: "button",
          focusable: () => !locked(),
          disabled: locked,
          focusId: `bag-slot-${index}`,
          label: () =>
            locked()
              ? label(`Locked slot ${index + 1}`, `未解锁格 ${index + 1}`)
              : item() === "none"
                ? label(`Empty slot ${index + 1}`, `空格 ${index + 1}`)
                : `${itemLabel(tables, item(), prompts)} ×${qty()}`,
          width: cellSize,
          height: cellSize,
          background: () => (locked() ? "#06090e99" : isSelected() ? "#19293be6" : "#0b1017cc"),
          borderWidth: () => (isSelected() ? 1.5 : 1),
          borderColor: () =>
            locked()
              ? "#ffffff12"
              : isSelected()
                ? lime
                : item() === "none"
                  ? "#ffffff24"
                  : tierColor(tier().level, tier().isEvo),
          opacity: () => (locked() ? 0.36 : 1),
          opacityMode: "cascade",
          hoverStyle: { borderColor: lime },
          focusStyle: {
            borderColor: lime,
            outlineWidth: 2,
            outlineColor: "#ffffff",
            outlineOffset: 1,
          },
          onPress: () => {
            if (!locked()) activateGridSlot(index);
          },
        },
        [
          // Diagonal rarity / ammo-family corner pip
          Show(
            () => !locked() && item() !== "none",
            () =>
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: pipColorNumber,
                shape: { kind: "path", d: CORNER_PIP_PATH },
                source: `bag-pip-${index}`,
              }),
          ),
          // Locked padlock styling
          Show(locked, () =>
            Box(
              { position: "absolute", inset: 0, align: "center", justify: "center" },
              Vector({
                width: 14,
                height: 14,
                color: 0x70ffffff,
                shape: { kind: "path", d: PADLOCK_PATH },
                source: `bag-lock-${index}`,
              }),
            ),
          ),
          // Crisp centered item icon (or short label for ammo/attachments without dedicated PNG)
          Show(
            () => !locked() && item() !== "none",
            () =>
              Box(
                {
                  position: "absolute",
                  inset: 0,
                  paddingX: 4,
                  overflow: "hidden",
                  align: "center",
                  justify: "center",
                },
                Show(
                  () => itemIconTexture(tables, item()) !== undefined,
                  () =>
                    Image({
                      src: () => itemIconTexture(tables, item())!,
                      width: 26,
                      height: 26,
                      fit: "contain",
                      color: () =>
                        tables.has(weapons, item()) || tables.has(ordnance, item())
                          ? "#ffffff"
                          : tierColor(tier().level, tier().isEvo),
                    }),
                  () =>
                    Text(() => shortGridItemLabel(tables, item(), prompts), {
                      width: "100%",
                      fontSize: 8.5,
                      fontWeight: "bold",
                      lineHeight: 1.15,
                      color: () =>
                        tables.has(ammo, item())
                          ? ammoColor(item() as AmmoId)
                          : tierColor(tier().level, tier().isEvo),
                      textAlign: "center",
                      maxLines: 2,
                      textOverflow: "ellipsis",
                    }),
                ),
              ),
          ),
          // Bottom-right tabular stack count
          Show(
            () => !locked() && item() !== "none",
            () =>
              Text(() => String(qty()), {
                position: "absolute",
                right: 4,
                bottom: 2,
                fontSize: 11,
                fontWeight: "bold",
                tabularNumbers: true,
                color: textPrimary,
                textShadow: { color: "#000000dd", x: 0, y: 1 },
                textWrap: "none",
              }),
          ),
        ],
      );
    }

    function renderGearTile(
      icon: (typeof GEAR_ICONS)[keyof typeof GEAR_ICONS],
      getTitle: () => string,
      getValue: () => string,
      getLevel: () => number,
      isEvo = false,
    ): UiNode {
      return Column(
        {
          width: compact() ? 66 : 76,
          height: 54,
          padding: 5,
          justify: "between",
          align: "center",
          background: "#0b1017cc",
          borderWidth: 1,
          borderColor: () => (getLevel() > 0 ? tierColor(getLevel(), isEvo) : "#ffffff24"),
        },
        [
          Image({
            src: icon,
            width: 22,
            height: 22,
            fit: "contain",
            color: () => (getLevel() > 0 ? tierColor(getLevel(), isEvo) : "#5d7188"),
          }),
          Row({ gap: 3, align: "center" }, [
            Text(getTitle, {
              fontSize: 8,
              fontWeight: "bold",
              color: textMuted,
              textWrap: "none",
            }),
            Text(getValue, {
              fontSize: 9,
              fontWeight: "bold",
              tabularNumbers: true,
              color: () => (getLevel() > 0 ? tierColor(getLevel(), isEvo) : "#5d7188"),
              textWrap: "none",
            }),
          ]),
        ],
      );
    }

    function renderLootRow(entrySignal: ReadSignal<LootRowModel>): UiNode {
      const tier = () => itemTier(tables, entrySignal().item);
      const equipCmp = () => {
        void state.revision;
        void state.kit?.backpack;
        void state.kit?.helmet;
        void state.evoState?.item;
        void state.evoState?.charge;
        void state.kdState?.item;
        const kit = currentKit();
        const entry = entrySignal();
        return kit
          ? compareEquipment(tables, world, kit, entry.item, entry.instance, prompts)
          : undefined;
      };
      const partCmp = () => {
        const entry = entrySignal();
        if (!tables.has(attachments, entry.item)) return undefined;
        return bestAttachmentComparison(
          tables,
          [state.guns[0], state.guns[1]],
          activeGunIndex(),
          entry.item,
        );
      };

      return Row(
        {
          role: "button",
          focusable: true,
          label: () =>
            `${itemLabel(tables, entrySignal().item, prompts)} ×${entrySignal().quantity}`,
          width: "100%",
          paddingX: 8,
          paddingY: 6,
          justify: "between",
          align: "center",
          gap: 7,
          background: "#0b1017d8",
          borderWidth: 1,
          borderColor: () =>
            tier().level > 0 ? tierColor(tier().level, tier().isEvo) : "#ffffff24",
          hoverStyle: { borderColor: lime, background: "#172638ee" },
          focusStyle: {
            borderColor: lime,
            outlineWidth: 2,
            outlineColor: "#ffffff",
            outlineOffset: 1,
          },
          onPress: () => {
            const entry = entrySignal();
            selected.set(entry.selectPayload);
            takeOrExchange(entry.source, entry.slot, entry.revision, entry.item, entry.quantity);
          },
        },
        [
          Box(
            {
              width: 28,
              height: 28,
              align: "center",
              justify: "center",
              background: "#070b10",
              borderWidth: 1,
              borderColor: "#ffffff1e",
              shrink: 0,
            },
            Show(
              () => itemIconTexture(tables, entrySignal().item) !== undefined,
              () =>
                Image({
                  src: () => itemIconTexture(tables, entrySignal().item)!,
                  width: 22,
                  height: 22,
                  fit: "contain",
                  color: () =>
                    tables.has(weapons, entrySignal().item) ||
                    tables.has(ordnance, entrySignal().item)
                      ? "#ffffff"
                      : tierColor(tier().level, tier().isEvo),
                }),
              () =>
                Text(
                  () => itemLabel(tables, entrySignal().item, prompts).slice(0, 4).toUpperCase(),
                  {
                    fontSize: 8,
                    fontWeight: "bold",
                    color: () =>
                      tables.has(ammo, entrySignal().item)
                        ? ammoColor(entrySignal().item as AmmoId)
                        : tierColor(tier().level, tier().isEvo),
                    textWrap: "none",
                  },
                ),
            ),
          ),
          Column({ align: "start", gap: 1, grow: 1 }, [
            Text(() => itemLabel(tables, entrySignal().item, prompts), {
              fontSize: 11,
              fontWeight: "bold",
              color: () => tierColor(tier().level, tier().isEvo),
              textWrap: "none",
            }),
            Show(
              () => equipCmp() !== undefined,
              () =>
                Text(() => equipCmp()!.summary, {
                  fontSize: 10,
                  color: () =>
                    equipCmp()!.verdict === "upgrade"
                      ? lime
                      : equipCmp()!.verdict === "blocked-downgrade"
                        ? crimson
                        : textMuted,
                }),
            ),
            Show(
              () => partCmp() !== undefined,
              () =>
                Text(
                  () => {
                    const best = partCmp()!;
                    const slotTag =
                      best.gunIndex !== activeGunIndex() ? `[${best.gunIndex + 1}] ` : "";
                    return `${slotTag}${verdictBadge(best.comparison.verdict).glyph} ${formatComparisonDelta(best.comparison, prompts)}`;
                  },
                  {
                    fontSize: 10,
                    color: () => verdictBadge(partCmp()!.comparison.verdict).color,
                  },
                ),
            ),
          ]),
          Text(() => `×${entrySignal().quantity}`, {
            fontSize: 12,
            fontWeight: "bold",
            tabularNumbers: true,
            color: textPrimary,
            textWrap: "none",
          }),
        ],
      );
    }

    const containerRows = computed((): readonly LootRowModel[] => {
      const container = state.container;
      if (!container) return [];
      const rows: LootRowModel[] = [];
      for (const entry of container.equipment) {
        const concrete: ContainerSlotEntry = {
          source: entry.source as EntityId,
          slot: entry.slot,
          revision: entry.revision,
          item: entry.item,
          quantity: entry.quantity,
          instance: entry.instance as EntityId,
        };
        rows.push({
          key: `eq-${concrete.slot}`,
          source: concrete.source,
          slot: concrete.slot,
          revision: concrete.revision,
          item: concrete.item,
          quantity: concrete.quantity,
          instance: concrete.instance,
          selectPayload: { kind: "container", entry: concrete },
        });
      }
      for (const entry of container.grid) {
        if (!entry) continue;
        const concrete: ContainerSlotEntry = {
          source: entry.source as EntityId,
          slot: entry.slot,
          revision: entry.revision,
          item: entry.item,
          quantity: entry.quantity,
          instance: entry.instance as EntityId,
        };
        rows.push({
          key: `grid-${concrete.slot}`,
          source: concrete.source,
          slot: concrete.slot,
          revision: concrete.revision,
          item: concrete.item,
          quantity: concrete.quantity,
          instance: concrete.instance,
          selectPayload: { kind: "container", entry: concrete },
        });
      }
      return rows;
    });

    const nearbyRows = computed((): readonly LootRowModel[] =>
      state.nearby.map((entry) => {
        const entity = entry.entity as EntityId;
        const source = entry.source as EntityId;
        const instance = entry.instance as EntityId;
        return {
          key: `near-${entity}`,
          source,
          slot: entry.slot,
          revision: entry.revision,
          item: entry.item,
          quantity: entry.quantity,
          instance,
          selectPayload: {
            kind: "nearby",
            entity,
            item: entry.item,
            instance,
            slot: entry.slot,
            revision: entry.revision,
            quantity: entry.quantity,
          },
        };
      }),
    );

    const usedSlots = () => (state.kit ? state.kit.items.filter((x) => x !== "none").length : 0);
    const currentLegend = () => legendById(selectedLegend());

    const evoLevel = () =>
      state.evoState ? (tables.tryGet(evo, state.evoState.item)?.level ?? 0) : 0;
    const evoMax = () => (state.evoState ? (tables.tryGet(evo, state.evoState.item)?.hp ?? 0) : 0);
    const evoCharge = () => state.evoState?.charge ?? 0;
    const helmetLevel = () => itemTier(tables, state.kit?.helmet ?? "none").level;
    const kdLevel = () =>
      state.kdState ? (tables.tryGet(knockdown, state.kdState.item)?.level ?? 0) : 0;
    const packLevel = () => itemTier(tables, state.kit?.backpack ?? "none").level;

    return FocusScope(
      {
        role: "dialog",
        label: () =>
          state.container
            ? state.container.kind === "death_box"
              ? label("Death Box & Inventory", "战利品箱与背包")
              : label("Supply Container & Inventory", "补给箱与背包")
            : label("Inventory", "背包与装备"),
        position: "absolute",
        inset: 0,
        hit: "block",
        wrapFocus: true,
        shortcuts,
        backdropBlur: 12,
        backdropFallback: "#050910d0",
        background: {
          kind: "linear",
          angle: 180,
          stops: [
            { at: 0, color: "#05080cd0" },
            { at: 0.45, color: "#080d148c" },
            { at: 1, color: "#05080cd8" },
          ],
        },
        enter: fade,
        exit: fade,
        onBack: () => {
          panels.close();
          return true;
        },
      },
      () => [
        // Main transparent layout frame aligned to safeBounds (preserves capsule clearance!)
        Column(
          {
            position: "absolute",
            left: () => bounds().left,
            top: () => bounds().top,
            width: () => bounds().width,
            height: () => bounds().height,
            justify: "between",
            gap: 10,
          },
          [
            // Top Slanted Nav Strip (`INVENTORY / SQUAD / LEGEND`) + Toast status
            Column({ width: "100%", align: "center", gap: 6 }, [
              Row(
                { gap: 4, align: "center" },
                (
                  [
                    { id: "inventory", en: "INVENTORY", zh: "背包" },
                    { id: "squad", en: "SQUAD", zh: "小队" },
                    { id: "legend", en: "LEGEND", zh: "传奇" },
                  ] as const
                ).map((tab) => {
                  const isTab = () => activeTab() === tab.id;
                  return Box(
                    {
                      role: "button",
                      focusable: true,
                      label: () => label(tab.en, tab.zh),
                      width: 128,
                      height: 32,
                      align: "center",
                      justify: "center",
                      hoverStyle: { scale: 1.03 },
                      onPress: () => activeTab.set(tab.id),
                    },
                    [
                      Vector({
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: 0,
                        height: 0,
                        color: () => (isTab() ? 0xffe03c28 : 0xd80d131d),
                        shape: { kind: "path", d: slantedPlatePath(128, 32, 12) },
                        source: `inv-nav-${tab.id}`,
                      }),
                      Text(() => label(tab.en, tab.zh), {
                        fontSize: 12,
                        fontWeight: "bold",
                        italic: true,
                        letterSpacing: 1.3,
                        color: () => (isTab() ? "#ffffff" : textMuted),
                        textWrap: "none",
                      }),
                    ],
                  );
                }),
              ),
              Show(
                () => toast() !== undefined,
                () =>
                  Box(
                    {
                      paddingX: 12,
                      paddingY: 4,
                      background: () => (toast()?.error ? "#4a171ce6" : "#153827e6"),
                      borderWidth: 1,
                      borderColor: () => (toast()?.error ? crimson : lime),
                    },
                    Text(() => toast()?.text ?? "", {
                      fontSize: 12,
                      fontWeight: "bold",
                      color: textPrimary,
                    }),
                  ),
              ),
            ]),

            // Main Content Area
            Switch(activeTab, {
              inventory: () =>
                Row(
                  {
                    grow: 1,
                    width: "100%",
                    gap: 16,
                    align: "center",
                    justify: "center",
                    enter: false,
                    exit: false,
                  },
                  [
                    // Left-Docked Death Box / Nearby Ground Loot Strip
                    Column(
                      {
                        width: () => Math.max(210, Math.min(286, bounds().width * 0.27)),
                        height: "100%",
                        maxHeight: 452,
                        gap: 6,
                        padding: 10,
                        background: "#080d14c0",
                        borderWidth: 1,
                        borderColor: "#ffffff28",
                      },
                      [
                        Show(
                          () => state.container !== undefined,
                          () =>
                            Column({ width: "100%", gap: 6, grow: 1 }, [
                              Row({ justify: "between", align: "center", width: "100%" }, [
                                Text(
                                  () =>
                                    state.container?.kind === "death_box"
                                      ? label("DEATH BOX", "战利品箱")
                                      : label("SUPPLY BIN", "补给箱"),
                                  {
                                    fontSize: 12,
                                    fontWeight: "bold",
                                    italic: true,
                                    letterSpacing: 1.0,
                                    color: () =>
                                      state.container?.kind === "death_box" ? ember : gold,
                                  },
                                ),
                                Show(
                                  () => state.container?.recoveryAvailable === true,
                                  () =>
                                    Text(label("RESPAWN READY", "可召回队友"), {
                                      fontSize: 10,
                                      fontWeight: "bold",
                                      color: ice,
                                    }),
                                ),
                              ]),
                              Scroll(
                                { scroll: "vertical", scrollbar: true, grow: 1, width: "100%" },
                                Column(
                                  { gap: 4, width: "100%" },
                                  For(containerRows, renderLootRow, {
                                    by: (r) => r.key,
                                    animate: false,
                                    fallback: () =>
                                      Text(label("Container empty", "容器已空"), {
                                        fontSize: 11,
                                        color: textMuted,
                                        padding: 8,
                                      }),
                                  }),
                                ),
                              ),
                            ]),
                          () =>
                            Column({ width: "100%", gap: 6, grow: 1 }, [
                              Row({ justify: "between", align: "center", width: "100%" }, [
                                Text(label("GROUND LOOT", "地面物资"), {
                                  fontSize: 12,
                                  fontWeight: "bold",
                                  italic: true,
                                  letterSpacing: 1.0,
                                  color: ice,
                                }),
                                Text(() => String(state.nearby.length), {
                                  fontSize: 11,
                                  fontWeight: "bold",
                                  color: textMuted,
                                  tabularNumbers: true,
                                }),
                              ]),
                              Scroll(
                                { scroll: "vertical", scrollbar: true, grow: 1, width: "100%" },
                                Column(
                                  { gap: 4, width: "100%" },
                                  For(nearbyRows, renderLootRow, {
                                    by: (r) => r.key,
                                    animate: false,
                                    fallback: () =>
                                      Text(label("No loot within 2 m", "2 米内无地面物资"), {
                                        fontSize: 11,
                                        color: textMuted,
                                        padding: 8,
                                      }),
                                  }),
                                ),
                              ),
                            ]),
                        ),
                      ],
                    ),

                    // Center: Side-by-Side Weapon Plates + Wide Horizontal Backpack Grid + 4-Slot Gear Row
                    Column({ align: "center", justify: "center", gap: 14, grow: 1 }, [
                      // Side-by-side Weapon Loadout Plates
                      Row({ gap: 14, align: "center", justify: "center" }, [
                        renderWeaponPlate(0),
                        renderWeaponPlate(1),
                      ]),

                      // Wide Horizontal Backpack Grid (`8x2`) + Action Triggers
                      Column({ gap: 8, align: "center" }, [
                        Grid(
                          {
                            columns: () => repeat(8, cellSize()),
                            gap: 5,
                          },
                          Array.from({ length: gridSlots }, (_, i) => renderGridCell(i)),
                        ),
                        // 4-Slot Gear Row (Helmet / Evo Shield / Knockdown / Backpack)
                        Row({ gap: 10, align: "center", justify: "center" }, [
                          renderGearTile(
                            GEAR_ICONS.helmet,
                            () => label("HELM", "头盔"),
                            () => (helmetLevel() > 0 ? `Lv${helmetLevel()}` : "—"),
                            helmetLevel,
                          ),
                          renderGearTile(
                            GEAR_ICONS.armor,
                            () => label("EVO", "护甲"),
                            () => (evoLevel() > 0 ? `${evoCharge()}/${evoMax()}` : "—"),
                            evoLevel,
                            true,
                          ),
                          renderGearTile(
                            GEAR_ICONS.knockdown,
                            () => label("KD", "击倒盾"),
                            () => (kdLevel() > 0 ? `Lv${kdLevel()}` : "—"),
                            kdLevel,
                          ),
                          renderGearTile(
                            GEAR_ICONS.backpack,
                            () => label("PACK", "背包"),
                            () => `${usedSlots()}/${state.slotsCap}`,
                            packLevel,
                          ),
                        ]),
                      ]),
                    ]),
                  ],
                ),
              squad: () => {
                const ROW_W = compact() ? 540 : 660;
                const ROW_H = 104;
                return Column(
                  {
                    grow: 1,
                    width: "100%",
                    align: "center",
                    justify: "center",
                    gap: 12,
                    enter: false,
                    exit: false,
                  },
                  [
                    Row({ width: ROW_W, justify: "between", align: "center" }, [
                      Text(label("SQUAD ROSTER", "小队编制与战备"), {
                        fontSize: 15,
                        fontWeight: "bold",
                        italic: true,
                        letterSpacing: 1.4,
                        color: textPrimary,
                      }),
                      Text(
                        () =>
                          state.squadId > 0
                            ? `${label(`SQUAD #${state.squadId}`, `第 ${state.squadId} 小队`)} · ${state.squadMembers.length} ${label("OPERATORS", "名成员")}`
                            : `${state.squadMembers.length} ${label("OPERATOR", "名成员")}`,
                        {
                          fontSize: 11,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          color: ice,
                          letterSpacing: 0.8,
                        },
                      ),
                    ]),
                    Column(
                      { gap: 10, align: "center" },
                      For(
                        () => state.squadMembers,
                        (memberSig) => {
                          const m = () => memberSig();
                          const statusColor = (): Color => {
                            switch (m().phase) {
                              case "alive":
                                return lime;
                              case "downed":
                                return ember;
                              case "respawning":
                                return ice;
                              default:
                                return crimson;
                            }
                          };
                          const statusText = () => {
                            switch (m().phase) {
                              case "alive":
                                return label("ALIVE", "存活");
                              case "downed":
                                return label("DOWNED", "倒地");
                              case "respawning":
                                return label("RESPAWN", "复活中");
                              default:
                                return label("ELIM", "阵亡");
                            }
                          };

                          return Box(
                            {
                              width: ROW_W,
                              height: ROW_H,
                              paddingX: 14,
                              paddingY: 10,
                            },
                            [
                              Vector({
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: 0,
                                height: 0,
                                color: () => (m().isSelf ? 0xe8121a26 : 0xe00b1018),
                                shape: { kind: "path", d: chamferFramePath(ROW_W, ROW_H, 12) },
                                source: "inv-squad-row-bg",
                              }),
                              Vector({
                                position: "absolute",
                                left: 0,
                                top: 0,
                                width: 0,
                                height: 0,
                                color: () => (m().isSelf ? 0x58ffffff : 0x28ffffff),
                                strokeWidth: 1,
                                shape: { kind: "path", d: chamferFramePath(ROW_W, ROW_H, 12) },
                                source: "inv-squad-row-bevel",
                              }),
                              Row(
                                {
                                  width: "100%",
                                  height: "100%",
                                  justify: "between",
                                  align: "center",
                                  gap: 14,
                                },
                                [
                                  // Portrait + Identity + Status
                                  Row({ gap: 12, align: "center", width: 224 }, [
                                    Box(
                                      {
                                        width: 64,
                                        height: 64,
                                        overflow: "hidden",
                                        background: "#070b10",
                                        borderWidth: 1.5,
                                        borderColor: () => m().legend.accent,
                                        shrink: 0,
                                      },
                                      Image({
                                        src: () => m().legend.portrait,
                                        width: "100%",
                                        height: "100%",
                                        fit: "cover",
                                      }),
                                    ),
                                    Column({ gap: 3, grow: 1 }, [
                                      Row({ gap: 6, align: "center" }, [
                                        Text(
                                          () =>
                                            m().actorId > 0
                                              ? actorCallsign(m().actorId, state.localActorId)
                                              : label("LOCAL", "本机干员"),
                                          {
                                            fontSize: 12,
                                            fontWeight: "bold",
                                            tabularNumbers: true,
                                            color: textPrimary,
                                            textWrap: "none",
                                          },
                                        ),
                                        Box(
                                          {
                                            paddingX: 5,
                                            paddingY: 1,
                                            background: "#0d131ce0",
                                            borderWidth: 1,
                                            borderColor: statusColor,
                                          },
                                          Text(statusText, {
                                            fontSize: 8,
                                            fontWeight: "bold",
                                            color: statusColor,
                                            textWrap: "none",
                                          }),
                                        ),
                                      ]),
                                      Text(
                                        () =>
                                          `${label(m().legend.name, m().legend.cnName)} · ${label(m().legend.roleEn, m().legend.roleCn)}`,
                                        {
                                          fontSize: 11,
                                          fontWeight: "bold",
                                          italic: true,
                                          color: () => m().legend.accent,
                                          textWrap: "none",
                                        },
                                      ),
                                      Text(
                                        () =>
                                          `${label("K", "击杀")}:${m().kills}  ${label("DMG", "伤害")}:${m().damage}`,
                                        {
                                          fontSize: 10,
                                          tabularNumbers: true,
                                          color: textMuted,
                                          textWrap: "none",
                                        },
                                      ),
                                    ]),
                                  ]),

                                  // Evo Shield + HP + Gear Icons
                                  Column({ gap: 5, width: 170 }, [
                                    Row({ width: "100%", justify: "between", align: "center" }, [
                                      Row({ gap: 4, align: "center" }, [
                                        Box(
                                          {
                                            width: 22,
                                            height: 22,
                                            align: "center",
                                            justify: "center",
                                            background: "#0b1017cc",
                                            borderWidth: 1,
                                            borderColor: () =>
                                              m().helmetLevel > 0
                                                ? tierColor(m().helmetLevel)
                                                : "#ffffff20",
                                          },
                                          Image({
                                            src: GEAR_ICONS.helmet,
                                            width: 14,
                                            height: 14,
                                            fit: "contain",
                                            color: () =>
                                              m().helmetLevel > 0
                                                ? tierColor(m().helmetLevel)
                                                : "#5d7188",
                                          }),
                                        ),
                                        Box(
                                          {
                                            width: 22,
                                            height: 22,
                                            align: "center",
                                            justify: "center",
                                            background: "#0b1017cc",
                                            borderWidth: 1,
                                            borderColor: () =>
                                              m().evoLevel > 0
                                                ? evoTierColor(m().evoLevel)
                                                : "#ffffff20",
                                          },
                                          Image({
                                            src: GEAR_ICONS.armor,
                                            width: 14,
                                            height: 14,
                                            fit: "contain",
                                            color: () =>
                                              m().evoLevel > 0
                                                ? evoTierColor(m().evoLevel)
                                                : "#5d7188",
                                          }),
                                        ),
                                        Box(
                                          {
                                            width: 22,
                                            height: 22,
                                            align: "center",
                                            justify: "center",
                                            background: "#0b1017cc",
                                            borderWidth: 1,
                                            borderColor: () =>
                                              m().backpackLevel > 0
                                                ? tierColor(m().backpackLevel)
                                                : "#ffffff20",
                                          },
                                          Image({
                                            src: GEAR_ICONS.backpack,
                                            width: 14,
                                            height: 14,
                                            fit: "contain",
                                            color: () =>
                                              m().backpackLevel > 0
                                                ? tierColor(m().backpackLevel)
                                                : "#5d7188",
                                          }),
                                        ),
                                      ]),
                                      Text(() => `${m().evoCharge}/${m().health}`, {
                                        fontSize: 11,
                                        fontWeight: "bold",
                                        tabularNumbers: true,
                                        color: textPrimary,
                                        textWrap: "none",
                                      }),
                                    ]),
                                    Row(
                                      { gap: 2.5, align: "center" },
                                      [0, 1, 2, 3, 4].map((segIdx) => {
                                        const segMin = segIdx * 25;
                                        const unlocked = () => m().evoMax > segMin;
                                        return Box(
                                          {
                                            width: 31,
                                            height: 5,
                                            overflow: "hidden",
                                            background: () => (unlocked() ? "#182230" : "#0b1118"),
                                            opacity: () => (unlocked() ? 1 : 0.28),
                                          },
                                          Box({
                                            width: () =>
                                              unlocked()
                                                ? Math.round(
                                                    Math.max(
                                                      0,
                                                      Math.min(1, (m().evoCharge - segMin) / 25),
                                                    ) * 31,
                                                  )
                                                : 0,
                                            height: 5,
                                            background: () => evoTierColor(m().evoLevel),
                                          }),
                                        );
                                      }),
                                    ),
                                    Box(
                                      {
                                        width: 165,
                                        height: 7,
                                        overflow: "hidden",
                                        background: "#131c28",
                                      },
                                      Box({
                                        width: () =>
                                          Math.round(
                                            Math.max(0, Math.min(1, m().health / 100)) * 165,
                                          ),
                                        height: 7,
                                        background: () =>
                                          m().phase === "downed"
                                            ? ember
                                            : m().health < 35
                                              ? crimson
                                              : "#f4f7fb",
                                      }),
                                    ),
                                  ]),

                                  // Primary & Secondary Weapons
                                  Column(
                                    { gap: 6, grow: 1 },
                                    ([0, 1] as const).map((slotIdx) => {
                                      const gun = () => m().weapons[slotIdx];
                                      return Row(
                                        {
                                          width: "100%",
                                          height: 32,
                                          paddingX: 8,
                                          gap: 8,
                                          align: "center",
                                          justify: "between",
                                          background: "#0b1017cc",
                                          borderWidth: 1,
                                          borderColor: () => (gun() ? "#ffffff2c" : "#ffffff14"),
                                        },
                                        [
                                          Row({ gap: 6, align: "center" }, [
                                            Show(
                                              () => gun() !== undefined,
                                              () =>
                                                Image({
                                                  src: () => weaponIconForRole(gun()!.role),
                                                  width: 34,
                                                  height: 14,
                                                  fit: "contain",
                                                  color: "#e6f2ff",
                                                }),
                                            ),
                                            Text(
                                              () =>
                                                gun() ? gun()!.name : label("UNARMED", "空槽位"),
                                              {
                                                fontSize: 11,
                                                fontWeight: "bold",
                                                color: () => (gun() ? textPrimary : "#5d7188"),
                                                textWrap: "none",
                                              },
                                            ),
                                          ]),
                                          Show(
                                            () => gun() !== undefined,
                                            () =>
                                              Text(() => `${gun()!.loaded}/${gun()!.magazine}`, {
                                                fontSize: 10,
                                                fontWeight: "bold",
                                                tabularNumbers: true,
                                                color: textMuted,
                                                textWrap: "none",
                                              }),
                                          ),
                                        ],
                                      );
                                    }),
                                  ),
                                ],
                              ),
                            ],
                          );
                        },
                        {
                          by: (m) => `${m.actorId}:${m.slot}`,
                          animate: false,
                          fallback: () =>
                            Text(label("No squadmates active", "暂无小队成员"), {
                              fontSize: 12,
                              color: textMuted,
                            }),
                        },
                      ),
                    ),
                  ],
                );
              },
              legend: () =>
                // LEGEND tab readout
                Box(
                  {
                    grow: 1,
                    width: "100%",
                    align: "center",
                    justify: "center",
                    enter: false,
                    exit: false,
                  },
                  Box(
                    {
                      width: 540,
                      height: 248,
                      padding: 22,
                    },
                    [
                      Vector({
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: 0,
                        height: 0,
                        color: 0xe60c121b,
                        shape: { kind: "path", d: chamferFramePath(540, 248, 14) },
                        source: "inv-tab-card-bg",
                      }),
                      Vector({
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: 0,
                        height: 0,
                        color: 0x2cffffff,
                        strokeWidth: 1,
                        shape: { kind: "path", d: chamferFramePath(540, 248, 14) },
                        source: "inv-tab-card-bevel",
                      }),
                      Row({ gap: 18, align: "center", height: "100%" }, [
                        Box(
                          {
                            width: 112,
                            height: 112,
                            overflow: "hidden",
                            borderWidth: 1.5,
                            borderColor: () => currentLegend().accent,
                            shrink: 0,
                          },
                          Image({
                            src: () => currentLegend().portrait,
                            width: "100%",
                            height: "100%",
                            fit: "cover",
                          }),
                        ),
                        Column({ gap: 8, grow: 1 }, [
                          Row({ justify: "between", align: "baseline", width: "100%" }, [
                            Text(() => label(currentLegend().name, currentLegend().cnName), {
                              fontSize: 22,
                              fontWeight: "bold",
                              italic: true,
                              color: () => currentLegend().accent,
                            }),
                            Text(() => label(currentLegend().roleEn, currentLegend().roleCn), {
                              fontSize: 11,
                              fontWeight: "bold",
                              letterSpacing: 1.1,
                              color: ice,
                            }),
                          ]),
                          Column({ gap: 2 }, [
                            Text(
                              () =>
                                `${label("PASSIVE", "被动")}: ${label(currentLegend().passive.titleEn, currentLegend().passive.titleCn)}`,
                              { fontSize: 11, fontWeight: "bold", color: gold },
                            ),
                            Text(
                              () =>
                                label(
                                  currentLegend().passive.descEn,
                                  currentLegend().passive.descCn,
                                ),
                              { fontSize: 10, color: textMuted, maxLines: 2 },
                            ),
                          ]),
                          Column({ gap: 2 }, [
                            Text(
                              () =>
                                `${label("TACTICAL", "战术")}: ${label(currentLegend().tactical.titleEn, currentLegend().tactical.titleCn)}`,
                              { fontSize: 11, fontWeight: "bold", color: textPrimary },
                            ),
                            Text(
                              () =>
                                label(
                                  currentLegend().tactical.descEn,
                                  currentLegend().tactical.descCn,
                                ),
                              { fontSize: 10, color: textMuted, maxLines: 2 },
                            ),
                          ]),
                          Column({ gap: 2 }, [
                            Text(
                              () =>
                                `${label("APEX KIT", "终极定位")}: ${label(currentLegend().ultimate.titleEn, currentLegend().ultimate.titleCn)}`,
                              { fontSize: 11, fontWeight: "bold", color: lime },
                            ),
                            Text(
                              () =>
                                label(
                                  currentLegend().ultimate.descEn,
                                  currentLegend().ultimate.descCn,
                                ),
                              { fontSize: 10, color: textMuted, maxLines: 2 },
                            ),
                          ]),
                        ]),
                      ]),
                    ],
                  ),
                ),
            }),

            // Bottom Strip: Live Player Vitals Plate (left) + Separated Keycap Action Triggers (right)
            Row({ width: "100%", justify: "between", align: "end" }, [
              // Live Bottom-Left Player Plate
              Box(
                {
                  width: 244,
                  height: 62,
                  paddingX: 10,
                  paddingY: 6,
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xe60c121b,
                    shape: { kind: "path", d: chamferFramePath(244, 62, 12) },
                    source: "inv-player-bg",
                  }),
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0x28ffffff,
                    strokeWidth: 1,
                    shape: { kind: "path", d: chamferFramePath(244, 62, 12) },
                    source: "inv-player-bevel",
                  }),
                  Row({ width: "100%", height: "100%", gap: 10, align: "center" }, [
                    Box(
                      {
                        width: 42,
                        height: 42,
                        overflow: "hidden",
                        borderWidth: 1,
                        borderColor: () => currentLegend().accent,
                      },
                      Image({
                        src: () => currentLegend().portrait,
                        width: "100%",
                        height: "100%",
                        fit: "cover",
                      }),
                    ),
                    Column({ gap: 4, grow: 1 }, [
                      Row({ width: "100%", justify: "between", align: "center" }, [
                        Text(() => label(currentLegend().name, currentLegend().cnName), {
                          fontSize: 10,
                          fontWeight: "bold",
                          color: () => currentLegend().accent,
                          textWrap: "none",
                        }),
                        Text(() => `${evoCharge()}/${evoMax()} · ${state.health}`, {
                          fontSize: 10,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          color: textPrimary,
                          textWrap: "none",
                        }),
                      ]),
                      Row(
                        { gap: 2.5, align: "center" },
                        [0, 1, 2, 3, 4].map((segIdx) => {
                          const segMin = segIdx * 25;
                          const unlocked = () => evoMax() > segMin;
                          return Box(
                            {
                              width: 31,
                              height: 5,
                              overflow: "hidden",
                              background: () => (unlocked() ? "#182230" : "#0b1118"),
                              opacity: () => (unlocked() ? 1 : 0.25),
                            },
                            Box({
                              width: () =>
                                unlocked()
                                  ? Math.round(
                                      Math.max(0, Math.min(1, (evoCharge() - segMin) / 25)) * 31,
                                    )
                                  : 0,
                              height: 5,
                              background: () => evoTierColor(evoLevel()),
                            }),
                          );
                        }),
                      ),
                      Box(
                        { width: 165, height: 7, overflow: "hidden", background: "#131c28" },
                        Box({
                          width: () =>
                            Math.round(Math.max(0, Math.min(1, state.health / 100)) * 165),
                          height: 7,
                          background: () => (state.health < 35 ? crimson : "#f4f7fb"),
                        }),
                      ),
                    ]),
                  ]),
                ],
              ),

              // Compact Action Triggers (separated keycaps, NO raw brackets!)
              Row({ gap: 8, align: "center" }, [
                Row(
                  {
                    role: "button",
                    focusable: true,
                    label: () => label("Split Half", "拆分一半"),
                    paddingX: 9,
                    paddingY: 6,
                    gap: 6,
                    align: "center",
                    background: "#0d141ee0",
                    borderWidth: 1,
                    borderColor: "#ffffff28",
                    hoverStyle: { borderColor: lime },
                    onPress: splitSelected,
                  },
                  [
                    Show(
                      () => !touch(),
                      () => invKeycap("H", lime),
                    ),
                    Text(() => label("SPLIT", "拆分"), {
                      fontSize: 10,
                      fontWeight: "bold",
                      color: textPrimary,
                      textWrap: "none",
                    }),
                  ],
                ),
                Row(
                  {
                    role: "button",
                    focusable: true,
                    label: () => label("Drop", "丢弃"),
                    paddingX: 9,
                    paddingY: 6,
                    gap: 6,
                    align: "center",
                    background: "#0d141ee0",
                    borderWidth: 1,
                    borderColor: "#ffffff28",
                    hoverStyle: { borderColor: crimson },
                    onPress: () => dropSelected(false),
                  },
                  [
                    Show(
                      () => !touch(),
                      () => invKeycap("X", crimson),
                    ),
                    Text(() => label("DROP", "丢弃"), {
                      fontSize: 10,
                      fontWeight: "bold",
                      color: textPrimary,
                      textWrap: "none",
                    }),
                  ],
                ),
                Row(
                  {
                    role: "button",
                    focusable: true,
                    label: () => label("Holster", "收枪"),
                    paddingX: 9,
                    paddingY: 6,
                    gap: 6,
                    align: "center",
                    background: "#0d141ee0",
                    borderWidth: 1,
                    borderColor: "#ffffff28",
                    hoverStyle: { borderColor: ice },
                    onPress: () => commands.drawWeapon?.("holstered"),
                  },
                  [
                    Show(
                      () => !touch(),
                      () => invKeycap("3", ice),
                    ),
                    Text(() => label("HOLSTER", "收枪"), {
                      fontSize: 10,
                      fontWeight: "bold",
                      color: textPrimary,
                      textWrap: "none",
                    }),
                  ],
                ),
                Row(
                  {
                    role: "button",
                    focusable: true,
                    autoFocus: true,
                    label: () => label("Close Inventory", "关闭背包"),
                    paddingX: 9,
                    paddingY: 6,
                    gap: 6,
                    align: "center",
                    background: "#0d141ee0",
                    borderWidth: 1,
                    borderColor: "#ffffff28",
                    hoverStyle: { borderColor: lime },
                    focusStyle: { borderColor: "#ffffff58" },
                    onPress: () => panels.close(),
                  },
                  [
                    Show(
                      () => !touch(),
                      () => invKeycap(() => (pad() ? padButton(prompts, 1) : "TAB"), textPrimary),
                    ),
                    Text(() => label("BACK", "关闭"), {
                      fontSize: 10,
                      fontWeight: "bold",
                      color: textPrimary,
                      textWrap: "none",
                    }),
                  ],
                ),
              ]),
            ]),
          ],
        ),
        Box({
          position: "absolute",
          top: () => topRightClearance(ui.viewport(), 8, 8).top,
          right: () => topRightClearance(ui.viewport(), 8, 8).right,
          width: 0,
          height: 0,
          hit: "ignoreAll",
        }),
      ],
    );
  });
}
